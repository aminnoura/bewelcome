/**
 * Messages, conversations and hosting requests, written the way rox writes them
 * (backend/src/Controller/{Message,Request,Conversation}Controller.php, Model/BaseRequestModel.php):
 *
 * - A conversation is every message sharing a subject row (rox's inbox groups by subject_id).
 * - A new conversation gets its own subject row; replies point at the latest message
 *   (parent_id) and keep the conversation's initiator.
 * - A hosting request is a message with a `request` row. Answers are messages on the same
 *   request row, whose status moves: open 0, cancelled 1, declined 2, tentative 4, accepted 8.
 * - The receiver sees a message in the Normal folder, unless they deleted it.
 * - New conversations go through rox's blocked-word check (ConversationModel::formatConversation):
 *   a hit holds the message back for the checkers, and no notification is sent.
 * - The other member gets rox's notification email (src/mail/notifications.ts).
 */
import type { Db } from "../db.ts";
import { indexMessage } from "../search/manticore.ts";
import type { Viewer } from "../auth/viewer.ts";
import { VISIBLE_MEMBER_STATUSES, isActiveMember } from "../auth/memberStatus.ts";
import { badInput, forbidden } from "../context.ts";
import { config } from "../config.ts";
import { deliverLater, messageNotification, requestNotification, type RequestTemplate } from "../mail/notifications.ts";

export const REQUEST_STATUS = { OPEN: 0, CANCELLED: 1, DECLINED: 2, TENTATIVE: 4, ACCEPTED: 8 } as const;
export type HostingRequestAction = "ACCEPT" | "TENTATIVE" | "DECLINE" | "CANCEL";
const ACTION_STATUS: Record<HostingRequestAction, number> = {
  ACCEPT: REQUEST_STATUS.ACCEPTED,
  TENTATIVE: REQUEST_STATUS.TENTATIVE,
  DECLINE: REQUEST_STATUS.DECLINED,
  CANCEL: REQUEST_STATUS.CANCELLED,
};

const MAX_BODY = 20_000;
const MAX_SUBJECT = 255;

export function requireActive(viewer: Viewer, what: string): void {
  if (!isActiveMember(viewer.status)) throw forbidden(`Only active members can ${what}.`);
}

/** Plain text -> the small HTML rox stores and renders (escaped; paragraphs and line breaks). */
export function textToHtml(text: string): string {
  const escape = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  return text
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/\n{2,}/)
    .map((p) => `<p>${escape(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

function cleanBody(body: string, required: boolean): string {
  const text = body.trim();
  if (required && !text) throw badInput("Write a message first.");
  if (text.length > MAX_BODY) throw badInput(`Messages can be at most ${MAX_BODY} characters.`);
  return text ? textToHtml(text) : "";
}

function cleanSubject(subject: string): string {
  const s = subject.trim();
  if (!s) throw badInput("Give the message a subject.");
  if (s.length > MAX_SUBJECT) throw badInput(`Subjects can be at most ${MAX_SUBJECT} characters.`);
  return s;
}

/** delete_request is NULL or a set like "senderdeleted,receiverpurged". */
const notFlagged = (...flags: string[]) =>
  flags.map((flag) => ({ OR: [{ delete_request: null }, { NOT: { delete_request: { contains: flag } } }] }));

/** Messages that are in the viewer's mailbox (sent and not deleted, or received in Normal and not deleted). */
export function mailboxWhere(memberId: number) {
  return {
    OR: [
      { sender_id: memberId, AND: notFlagged("senderdeleted", "senderpurged") },
      { receiver_id: memberId, folder: "Normal", AND: notFlagged("receiverdeleted", "receiverpurged") },
    ],
  };
}

/** All messages of the conversation `messageId` belongs to, oldest first. */
export async function conversationMessages(db: Db, viewer: Viewer, messageId: number) {
  const message = await db.message.findFirst({ where: { id: messageId, ...mailboxWhere(viewer.id) } });
  if (!message) throw badInput("No such conversation in your mailbox.");
  if (message.subject_id == null) return [message];
  return db.message.findMany({
    where: { subject_id: message.subject_id, ...mailboxWhere(viewer.id) },
    orderBy: [{ created: "asc" }, { id: "asc" }],
  });
}

export interface ConversationSummary {
  /** The conversation's first message: a stable id for it. */
  firstMessageId: number;
  lastMessageId: number;
  messageCount: number;
  unreadCount: number;
  requestId: number | null;
  initiatorId: number;
}

/** The viewer's conversations, most recent first (like rox's inbox: one row per subject). */
export async function listConversations(
  db: Db,
  viewer: Viewer,
  { take, skip, unreadOnly }: { take: number; skip: number; unreadOnly: boolean },
): Promise<ConversationSummary[]> {
  const me = viewer.id;
  const rows = await db.$queryRaw<
    { firstId: number; lastId: number; total: bigint; unread: bigint | number | null; requestId: number | null; initiatorId: number }[]
  >`
    SELECT MIN(m.id) AS firstId,
           MAX(m.id) AS lastId,
           COUNT(*) AS total,
           SUM(m.receiver_id = ${me} AND m.first_read IS NULL) AS unread,
           MAX(m.request_id) AS requestId,
           MAX(m.initiator_id) AS initiatorId
    FROM message m
    WHERE (
        m.sender_id = ${me}
        AND COALESCE(m.delete_request, '') NOT LIKE '%senderdeleted%'
        AND COALESCE(m.delete_request, '') NOT LIKE '%senderpurged%'
      ) OR (
        m.receiver_id = ${me} AND m.folder = 'Normal'
        AND COALESCE(m.delete_request, '') NOT LIKE '%receiverdeleted%'
        AND COALESCE(m.delete_request, '') NOT LIKE '%receiverpurged%'
      )
    GROUP BY COALESCE(CONCAT('s', m.subject_id), CONCAT('m', m.id))
    HAVING ${unreadOnly ? 1 : 0} = 0 OR unread > 0
    ORDER BY lastId DESC
    LIMIT ${take} OFFSET ${skip}
  `;
  return rows.map((r) => ({
    firstMessageId: Number(r.firstId),
    lastMessageId: Number(r.lastId),
    messageCount: Number(r.total),
    unreadCount: Number(r.unread ?? 0),
    requestId: r.requestId == null ? null : Number(r.requestId),
    initiatorId: Number(r.initiatorId),
  }));
}

async function receiverFor(db: Db, viewer: Viewer, memberId: number) {
  if (memberId === viewer.id) throw badInput("You can't write to yourself.");
  const receiver = await db.member.findFirst({
    where: { id: memberId, Status: { in: [...VISIBLE_MEMBER_STATUSES] } },
    select: { id: true, Accommodation: true },
  });
  if (!receiver) throw badInput("No such member.");
  return receiver;
}

/** rox: members without a positive comment may only start a few conversations/requests per hour and day. */
async function checkSendLimit(db: Db, viewer: Viewer, requests: boolean): Promise<void> {
  const positive = await db.comment.count({ where: { to_member_id: viewer.id, quality: "positive" } });
  if (positive > 0) return;
  const limits = requests ? config.newMemberLimits.requests : config.newMemberLimits.messages;
  const since = (ms: number) =>
    db.message.count({
      where: {
        sender_id: viewer.id,
        status: { in: ["ToSend", "Sent"] },
        created: { gt: new Date(Date.now() - ms) },
        ...(requests ? { request_id: { not: null } } : { request_id: null, parent_id: null }),
      },
    });
  if ((await since(3_600_000)) >= limits.perHour || (await since(86_400_000)) >= limits.perDay) {
    throw forbidden(
      requests
        ? "You've sent as many hosting requests as new members can for now. Try again later."
        : "You've started as many conversations as new members can for now. Try again later.",
    );
  }
}

const now = () => new Date();
const newMessage = {
  status: "Sent",
  folder: "Normal",
  spam_info: "NotSpam",
} as const;

/** rox's BlockWords::PATTERN: e-mail addresses and words spammers use. */
export const BLOCK_WORDS = /@|\.at\.|-at-|\(at\)|verif|\.shop|system|support/i;
const INVISIBLE = /[\u200B-\u200D\uFEFF]/g;

/**
 * rox's formatConversation, for the first message of a conversation: without the invisible
 * characters, compatibility forms folded (ｓｕｐｐｏｒｔ is support). A blocked word puts the message
 * in the Spam folder for the checkers.
 */
export function spamCheck(html: string) {
  const message = html.replace(INVISIBLE, "");
  if (!BLOCK_WORDS.test(message.normalize("NFKC"))) return { ...newMessage, message };
  return {
    status: "ToCheck",
    folder: "Spam",
    spam_info: "SpamBlkWord",
    message: `${message}<p>Potential spam. Please report if necessary.</p>`,
  } as const;
}

export async function sendMessage(db: Db, viewer: Viewer, args: { toMemberId: number; subject: string; body: string }) {
  requireActive(viewer, "write messages");
  const receiver = await receiverFor(db, viewer, args.toMemberId);
  const subject = cleanSubject(args.subject);
  const body = cleanBody(args.body, true);
  await checkSendLimit(db, viewer, false);
  const message = await db.$transaction(async (tx) => {
    const s = await tx.subject.create({ data: { subject } });
    return tx.message.create({
      data: {
        ...spamCheck(body),
        created: now(),
        sender_id: viewer.id,
        receiver_id: receiver.id,
        initiator_id: viewer.id,
        subject_id: s.id,
      },
    });
  });
  deliverLater(`message ${message.id}`, () => messageNotification(db, message.id));
  deliverLater(`index message ${message.id}`, () => indexMessage(db, message.id));
  return message;
}

export async function replyToConversation(db: Db, viewer: Viewer, args: { messageId: number; body: string }) {
  requireActive(viewer, "write messages");
  const thread = await conversationMessages(db, viewer, args.messageId);
  const last = thread[thread.length - 1]!;
  const otherId = last.sender_id === viewer.id ? last.receiver_id : last.sender_id;
  await receiverFor(db, viewer, otherId);
  const body = cleanBody(args.body, true);
  const message = await db.message.create({
    data: {
      ...newMessage,
      created: now(),
      message: body,
      sender_id: viewer.id,
      receiver_id: otherId,
      initiator_id: last.initiator_id,
      subject_id: last.subject_id,
      parent_id: last.id,
      // rox's MessageSender keeps the parent's request: a plain reply in a request conversation.
      request_id: last.request_id,
    },
  });
  deliverLater(`message ${message.id}`, () => messageNotification(db, message.id));
  deliverLater(`index message ${message.id}`, () => indexMessage(db, message.id));
  return message;
}

function startOfTodayUtc(): Date {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export async function sendHostingRequest(
  db: Db,
  viewer: Viewer,
  args: {
    hostId: number;
    arrival: Date;
    departure?: Date | null;
    numberOfTravellers: number;
    flexible?: boolean | null;
    subject: string;
    body: string;
  },
) {
  requireActive(viewer, "send hosting requests");
  const host = await receiverFor(db, viewer, args.hostId);
  if (host.Accommodation === "no") throw forbidden("This member doesn't host at the moment.");
  if (args.arrival < startOfTodayUtc()) throw badInput("The arrival date has passed.");
  if (args.departure && args.departure < args.arrival) throw badInput("Departure must be after arrival.");
  if (!Number.isInteger(args.numberOfTravellers) || args.numberOfTravellers < 1 || args.numberOfTravellers > 20) {
    throw badInput("The number of travellers must be between 1 and 20.");
  }
  const subject = cleanSubject(args.subject);
  const body = cleanBody(args.body, true);
  await checkSendLimit(db, viewer, true);

  const message = await db.$transaction(async (tx) => {
    const s = await tx.subject.create({ data: { subject } });
    const request = await tx.request.create({
      data: {
        arrival: args.arrival,
        departure: args.departure ?? null,
        flexible: args.flexible ? 1 : 0,
        number_of_travellers: args.numberOfTravellers,
        status: REQUEST_STATUS.OPEN,
        created: now(),
      },
    });
    return tx.message.create({
      data: {
        ...spamCheck(body),
        created: now(),
        sender_id: viewer.id,
        receiver_id: host.id,
        initiator_id: viewer.id,
        subject_id: s.id,
        request_id: request.id,
      },
    });
  });
  deliverLater(`request ${message.id}`, () => requestNotification(db, message.id, "request"));
  deliverLater(`index message ${message.id}`, () => indexMessage(db, message.id));
  return message;
}

/**
 * The host (or the invited member) accepts, answers maybe or declines; the member who
 * asked (or invited) cancels. Closed and expired requests can't be answered any more.
 */
export async function respondToHostingRequest(
  db: Db,
  viewer: Viewer,
  args: { messageId: number; action: HostingRequestAction; body?: string | null },
) {
  requireActive(viewer, "answer hosting requests");
  const thread = await conversationMessages(db, viewer, args.messageId);
  const withRequest = [...thread].reverse().find((m) => m.request_id != null);
  if (!withRequest?.request_id) throw badInput("This conversation isn't a hosting request.");
  const request = await db.request.findUnique({ where: { id: withRequest.request_id } });
  if (!request) throw badInput("This conversation isn't a hosting request.");

  if (request.status === REQUEST_STATUS.CANCELLED || request.status === REQUEST_STATUS.DECLINED) {
    throw badInput("This request is closed. You can still write a message.");
  }
  if (request.arrival < startOfTodayUtc()) throw badInput("This request has expired. You can still write a message.");

  const asker = withRequest.initiator_id === viewer.id;
  if (asker !== (args.action === "CANCEL")) {
    throw forbidden(asker ? "You can only cancel your own request." : "Only the member who asked can cancel the request.");
  }

  const last = thread[thread.length - 1]!;
  const otherId = last.sender_id === viewer.id ? last.receiver_id : last.sender_id;
  // rox: no answer to a member who left or was banned, as no reply
  await receiverFor(db, viewer, otherId);
  const body = cleanBody(args.body ?? "", false);

  const message = await db.$transaction(async (tx) => {
    await tx.request.update({ where: { id: request.id }, data: { status: ACTION_STATUS[args.action], updated: now() } });
    return tx.message.create({
      data: {
        ...newMessage,
        created: now(),
        message: body,
        sender_id: viewer.id,
        receiver_id: otherId,
        initiator_id: last.initiator_id,
        subject_id: last.subject_id,
        parent_id: last.id,
        request_id: request.id,
      },
    });
  });
  // rox: the guest's answers are reply_from_guest; the host's are reply_from_host, or the short
  // decline_from_host when they decline without writing anything.
  const template: RequestTemplate = asker
    ? "reply_from_guest"
    : args.action === "DECLINE" && !body
      ? "decline_from_host"
      : "reply_from_host";
  deliverLater(`request ${message.id}`, () => requestNotification(db, message.id, template));
  deliverLater(`index message ${message.id}`, () => indexMessage(db, message.id));
  return message;
}

/** Marks the viewer's unread messages in the conversation as read; returns how many. */
export async function markConversationRead(db: Db, viewer: Viewer, messageId: number): Promise<number> {
  const thread = await conversationMessages(db, viewer, messageId);
  const ids = thread.filter((m) => m.receiver_id === viewer.id && m.first_read == null).map((m) => m.id);
  if (ids.length === 0) return 0;
  const { count } = await db.message.updateMany({ where: { id: { in: ids } }, data: { first_read: now() } });
  return count;
}
