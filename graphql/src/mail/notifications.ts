/**
 * The notification emails rox sends after a member action, with the same senders, subjects and
 * texts (backend/src/Service/Mailer.php, MessageSender.php, Controller/RequestController.php,
 * Model/GroupModel.php; templates in backend/templates/emails/).
 *
 * Mails go out after the database write and never fail the mutation: errors are logged.
 */
import type { Db } from "../db.ts";
import { config } from "../config.ts";
import { mailer, type Address, type OutgoingMail } from "./transport.ts";
import { translator, type Translate } from "./translate.ts";
import * as L from "./layout.ts";
import { pushToMember } from "../push/push.ts";

const pending = new Set<Promise<void>>();

/** Runs `task` in the background; failures are logged, not thrown. */
export function deliverLater(what: string, task: () => Promise<void>): void {
  const p: Promise<void> = task()
    .catch((err: unknown) => console.error(`[mail] ${what} failed:`, err))
    .finally(() => pending.delete(p));
  pending.add(p);
}

/** Waits for every queued mail (tests, shutdown). */
export async function settleMail(): Promise<void> {
  while (pending.size > 0) await Promise.all([...pending]);
}

const site = (path: string) => `${config.mail.siteUrl}${path}`;
const urls = {
  home: () => site("/"),
  conversation: (id: number) => site(`/conversation/${id}`),
  reply: (id: number) => site(`/conversation/${id}/reply`),
  report: (id: number) => site(`/conversation/${id}/report`),
  profile: (username: string) => site(`/members/${encodeURIComponent(username)}`),
  preferences: (username: string) => site(`/members/${encodeURIComponent(username)}/preferences`),
  groupMemberAdmin: (groupId: number) => site(`/group/${groupId}/memberadministration`),
  confirmEmail: (username: string, key: string) =>
    site(`/members/${encodeURIComponent(username)}/confirm/${encodeURIComponent(key)}`),
  /** PASSWORD_RESET_URL can send members to an app instead of the rox page. */
  resetPassword: (username: string, token: string) =>
    (config.mail.passwordResetUrl ?? site("/resetpassword/{username}/{token}"))
      .replace("{username}", encodeURIComponent(username))
      .replace("{token}", token),
};

const memberSelect = { id: true, Username: true, Email: true, Locale: true, Status: true, created: true } as const;
type MailMember = { id: number; Username: string; Email: string; Locale: string; Status: string; created: Date };

const COMMON_CODES = ["email.footer.free", "email.footer.settings", "profile.member.for"];

/** "Member for 3 years", the line under the sender's name. */
function memberFor(t: Translate, locale: string, created: Date): string {
  const days = Math.max(0, Math.floor((Date.now() - created.getTime()) / 86_400_000));
  const [n, unit] =
    days >= 365 ? [Math.floor(days / 365), "year"] : days >= 30 ? [Math.floor(days / 30), "month"] : [Math.max(days, 1), "day"];
  let duration: string;
  try {
    duration = new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(n);
  } catch {
    duration = `${n} ${unit}${n === 1 ? "" : "s"}`;
  }
  return t("profile.member.for", { duration }, "Member for {duration}");
}

function compose(args: {
  template: string;
  from: Address;
  to: MailMember;
  t: Translate;
  subject: string;
  preheader: string;
  content: string;
  footerExtra?: string;
  headers?: Record<string, string>;
}): OutgoingMail {
  const locale = args.to.Locale || "en";
  const html = L.page({
    locale,
    preheader: args.preheader,
    content: args.content,
    footer: {
      free: args.t("email.footer.free", {}, "BeWelcome is free, non-profit and run by volunteers."),
      settings: { label: args.t("email.footer.settings", {}, "Email settings"), url: urls.preferences(args.to.Username) },
      home: urls.home(),
      extra: args.footerExtra,
    },
  });
  return {
    template: args.template,
    from: args.from,
    to: { address: args.to.Email, name: args.to.Username },
    subject: args.subject,
    html,
    text: L.htmlToText(html),
    ...(args.headers ? { headers: args.headers } : {}),
  };
}

/** rox: message@ with "<username> [BeWelcome]" for messages and requests. */
const messageFrom = (sender: MailMember): Address => ({ address: config.mail.messageAddress, name: `${sender.Username} [BeWelcome]` });
/** rox: "BeWelcome - <username>" for every other notification. */
const groupFrom = (sender: MailMember): Address => ({ address: config.mail.groupAddress, name: `BeWelcome - ${sender.Username}` });

async function send(mail: OutgoingMail): Promise<void> {
  if (!mail.to.address.includes("@")) return;
  await mailer().send(mail);
}

const formatDate = (d: Date, locale: string, opts: Intl.DateTimeFormatOptions) => {
  try {
    return new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...opts }).format(d);
  } catch {
    return new Intl.DateTimeFormat("en", { timeZone: "UTC", ...opts }).format(d);
  }
};

const stripTags = (html: string) =>
  L.htmlToText(html.replace(/<\/p>/g, " ").replace(/<br>/g, " ")).replace(/\s+/g, " ").trim();

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

async function loadMessage(db: Db, messageId: number) {
  const message = await db.message.findUnique({ where: { id: messageId } });
  if (!message) return null;
  const [sender, receiver, subject] = await Promise.all([
    db.member.findUnique({ where: { id: message.sender_id }, select: memberSelect }),
    db.member.findUnique({ where: { id: message.receiver_id }, select: memberSelect }),
    message.subject_id == null ? null : db.subject.findUnique({ where: { id: message.subject_id } }),
  ]);
  if (!sender || !receiver) return null;
  return { message, sender, receiver, subjectText: subject?.subject ?? "" };
}

const reSubject = (s: string) => (s.startsWith("Re:") ? s : `Re: ${s}`);

/** A new message or a reply, to its receiver (emails/message.html.twig). Spam-blocked messages send nothing. */
export async function messageNotification(db: Db, messageId: number): Promise<void> {
  const loaded = await loadMessage(db, messageId);
  if (!loaded) return;
  const { message, sender, receiver, subjectText } = loaded;
  if ((message.spam_info ?? "").includes("SpamBlkWord")) return;

  const locale = receiver.Locale || "en";
  const t = await translator(db, locale, [
    ...COMMON_CODES,
    "browser.notification.message.title",
    "forum_label_text",
    "reply",
    "message.profile",
    "message.report",
  ]);
  const heading = t("browser.notification.message.title", { username: sender.Username }, "New message from {username}");
  const time = formatDate(message.created, locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
  const content = [
    L.eyebrow(t("forum_label_text", {}, "Message")),
    L.title(heading),
    L.person(sender.Username, memberFor(t, locale, sender.created)),
    subjectText ? L.heading(subjectText) : "",
    L.bubble(message.message, time),
    L.buttons(
      { label: t("reply", {}, "Reply"), url: urls.reply(message.id) },
      { label: t("message.profile", { username: sender.Username }, "View profile of {username}"), url: urls.profile(sender.Username) },
    ),
    L.smallLinks([{ label: t("message.report", {}, "Report to BeWelcome"), url: urls.report(message.id) }]),
  ].join("\n");

  await send(
    compose({
      template: "message",
      from: messageFrom(sender),
      to: receiver,
      t,
      subject: message.parent_id == null ? subjectText : reSubject(subjectText),
      preheader: `${heading}: ${truncate(stripTags(message.message), 70)}`,
      content,
    }),
  );
  // rox's MessageSender: the push goes with the mail
  await pushToMember(db, receiver.id, { type: "message", senderUsername: sender.Username, url: `/conversation/${message.id}` });
}

export type RequestTemplate = "request" | "reply_from_guest" | "reply_from_host" | "decline_from_host";

const REQUEST_TITLES: Record<RequestTemplate, [string, string]> = {
  request: ["email.request.stay", "%username% would like to stay with you."],
  reply_from_guest: ["email.request.reply.guest", "%username% has updated the request to stay with you."],
  reply_from_host: ["email.request.reply.host", "%username% has replied to your hosting request."],
  decline_from_host: ["email.request.reply.host.declined", "%username% has declined to host you."],
};

const STATUS_CARD: Record<number, { key: string; fallback: string; tone: L.StayCard["tone"]; suffix?: [string, string] }> = {
  0: { key: "request.status.open", fallback: "Pending", tone: "pending" },
  1: { key: "request.status.cancelled", fallback: "Cancelled", tone: "danger", suffix: ["email.suffix.cancelled", " (cancelled)"] },
  2: { key: "request.status.declined", fallback: "Declined", tone: "danger", suffix: ["email.suffix.declined", " (declined)"] },
  4: { key: "request.status.tentatively", fallback: "Maybe", tone: "maybe", suffix: ["email.suffix.maybe", " (maybe)"] },
  8: { key: "request.status.accepted", fallback: "Accepted", tone: "success", suffix: ["email.suffix.accepted", " (accepted)"] },
};

/**
 * A hosting request or an answer to it (emails/stay.template.html.twig and the four templates
 * built on it). The first request is the subject as written; answers get "Re: " and the status.
 */
export async function requestNotification(
  db: Db,
  messageId: number,
  template: RequestTemplate,
  changed = false,
): Promise<void> {
  const loaded = await loadMessage(db, messageId);
  const requestId = loaded?.message.request_id;
  if (!loaded || requestId == null) return;
  const { message, sender, receiver, subjectText } = loaded;
  if (template === "request" && (message.spam_info ?? "").includes("SpamBlkWord")) return;
  const request = await db.request.findUnique({ where: { id: requestId } });
  if (!request) return;

  const locale = receiver.Locale || "en";
  const status = STATUS_CARD[request.status] ?? STATUS_CARD[0]!;
  const [titleKey, titleFallback] = REQUEST_TITLES[template];
  const t = await translator(db, locale, [
    ...COMMON_CODES,
    titleKey,
    status.key,
    ...(status.suffix ? [status.suffix[0]] : []),
    "request.card.title",
    "request.card.arrival",
    "request.card.departure",
    "request.card.persons",
    "request.card.flexible",
    "request.card.not.flexible",
    "contact.trip.nights",
    "request.details.changed",
    "reply",
    "contact.sent.conversation",
    "message.profile",
    "message.report",
  ]);

  let subject = subjectText;
  if (template !== "request") {
    subject = reSubject(subjectText);
    if (status.suffix) {
      const suffix = t(status.suffix[0], {}, status.suffix[1]).trim();
      if (!subject.endsWith(suffix)) subject = `${subject} ${suffix}`;
    }
  }

  const kind = t("request.card.title", {}, "Hosting request");
  const day = (label: string, d: Date) => ({
    label,
    day: formatDate(d, locale, { weekday: "short" }),
    date: formatDate(d, locale, { day: "numeric", month: "short" }),
    year: String(d.getUTCFullYear()),
  });
  const nights = request.departure
    ? Math.round((Date.UTC(request.departure.getUTCFullYear(), request.departure.getUTCMonth(), request.departure.getUTCDate()) -
        Date.UTC(request.arrival.getUTCFullYear(), request.arrival.getUTCMonth(), request.arrival.getUTCDate())) / 86_400_000)
    : null;
  const card: L.StayCard = {
    kind,
    status: t(status.key, {}, status.fallback),
    tone: status.tone,
    arrival: day(t("request.card.arrival", {}, "Arrival"), request.arrival),
    departure: request.departure ? day(t("request.card.departure", {}, "Departure"), request.departure) : null,
    nights: nights == null ? null : t("contact.trip.nights", { count: nights }, "{count, plural, one {# night} other {# nights}}"),
    facts: [
      t("request.card.persons", { count: request.number_of_travellers }, "{count, plural, one {# person} other {# people}}"),
      request.flexible ? t("request.card.flexible", {}, "Flexible dates") : t("request.card.not.flexible", {}, "Not flexible"),
    ],
  };

  const declined = template === "decline_from_host";
  const profile = { label: t("message.profile", { username: sender.Username }, "View profile of {username}"), url: urls.profile(sender.Username) };
  const title = t(titleKey, { username: sender.Username }, titleFallback).replace(/\.+$/, "");
  const time = formatDate(message.created, locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
  const content = [
    L.eyebrow(kind),
    L.title(title),
    L.person(sender.Username, memberFor(t, locale, sender.created)),
    changed ? L.notice(t("request.details.changed", {}, "Request details have been changed."), "warn") : "",
    L.stay(card),
    !declined && message.message ? L.bubble(message.message, time) : "",
    declined
      ? L.buttons({ label: t("contact.sent.conversation", {}, "See the conversation"), url: urls.conversation(message.id) }, profile)
      : L.buttons({ label: t("reply", {}, "Reply"), url: urls.reply(message.id) }, profile),
    declined ? "" : L.smallLinks([{ label: t("message.report", {}, "Report to BeWelcome"), url: urls.report(message.id) }]),
  ].join("\n");

  const preheader = [
    `${kind}: ${card.arrival.date}${card.departure ? ` – ${card.departure.date}` : ""}`,
    card.nights,
    card.facts[0],
  ]
    .filter(Boolean)
    .join(" · ");

  await send(compose({ template, from: messageFrom(sender), to: receiver, t, subject, preheader, content }));
  // rox's RequestController: every request mail comes with a push
  await pushToMember(db, receiver.id, { type: "request", senderUsername: sender.Username, url: `/conversation/${message.id}` });
}

/** Statuses whose members get group mail (rox: MemberStatusType::ACTIVE_WITH_MESSAGES). */
const ACTIVE_WITH_MESSAGES = ["Active", "OutOfRemind", "Pending"];

/** The group's admins: GroupOwner scopes on the group for GroupsController (rox: Group::getAdministrators). */
export async function groupAdministrators(db: Db, groupId: number): Promise<MailMember[]> {
  const scopes = await db.privilegescopes.findMany({
    where: { IdType: String(groupId), privileges: { controller: "GroupsController" }, roles: { name: "GroupOwner" } },
    select: { member: { select: memberSelect } },
  });
  return scopes.map((s) => s.member).filter((m) => ACTIVE_WITH_MESSAGES.includes(m.Status));
}

/** A member applied to a NeedAcceptance group: one mail to each admin (emails/group/wantin.html.twig). */
export async function groupApplicationNotification(db: Db, groupId: number, memberId: number, reason: string): Promise<void> {
  const [group, member, admins] = await Promise.all([
    db.group.findUnique({ where: { id: groupId }, select: { id: true, name: true } }),
    db.member.findUnique({ where: { id: memberId }, select: memberSelect }),
    groupAdministrators(db, groupId),
  ]);
  if (!group || !member) return;
  const groupName = group.name ?? "";
  for (const admin of admins) {
    const locale = admin.Locale || "en";
    const t = await translator(db, locale, [
      ...COMMON_CODES,
      "group",
      "group.wantin",
      "group.wants.in",
      "group.join.reason",
      "groupsadministratemembers",
      "message.profile",
    ]);
    const heading = t("group.wants.in", { username: member.Username, group: groupName }, "{username} wants to join the {group} group.");
    const content = [
      L.eyebrow(`${t("group", {}, "Group")} · ${groupName}`),
      L.title(heading),
      L.person(member.Username, memberFor(t, locale, member.created)),
      reason ? L.muted(t("group.join.reason", {}, "Reason:")) : "",
      reason ? L.box(L.escapeHtml(reason).replace(/\r?\n/g, "<br>")) : "",
      L.buttons(
        { label: t("groupsadministratemembers", {}, "Administer members"), url: urls.groupMemberAdmin(group.id) },
        { label: t("message.profile", { username: member.Username }, "View profile of {username}"), url: urls.profile(member.Username) },
      ),
    ].join("\n");
    await send(
      compose({
        template: "group/wantin",
        from: groupFrom(member),
        to: admin,
        t,
        subject: t("group.wantin", { username: member.Username, group: groupName }, "[{group}]: {username} wants to join"),
        preheader: heading,
        content,
      }),
    );
  }
}

/** The address confirmation after the sign-up, or again on request (emails/signup and resent). */
export async function signupMail(db: Db, memberId: number, resent: boolean): Promise<void> {
  const member = await db.member.findUnique({ where: { id: memberId }, select: { ...memberSelect, RegistrationKey: true } });
  if (!member?.RegistrationKey) return;
  const locale = member.Locale || "en";
  const t = await translator(db, locale, [
    ...COMMON_CODES,
    "email.account",
    "signup.confirm.email",
    "signup.thank.you",
    "signup.resent.sorry",
    "signup.resent.reason",
    "signup.confirm.link",
    "signup.confirm.email.address",
    "signup.confirm.key",
  ]);
  const heading = t("signup.confirm.email", {}, "Please confirm your email address");
  const link = t("signup.confirm.link", { email_address: member.Email }, "Please use the following link to confirm your email address ({email_address}):");
  const intro = resent
    ? `${t("signup.resent.sorry", {}, "")} ${t("signup.resent.reason", {}, "")}`.trim()
    : t("signup.thank.you", {}, "Thank you for signing up on BeWelcome.");
  const content = [
    L.eyebrow(t("email.account", {}, "Your account")),
    L.title(heading),
    intro ? L.paragraph(intro) : "",
    L.paragraph(link),
    L.buttons({
      label: t("signup.confirm.email.address", {}, "Confirm email address"),
      url: urls.confirmEmail(member.Username, member.RegistrationKey),
    }),
    L.muted(t("signup.confirm.key", {}, "If the link does not work, enter this registration key on the confirmation page:")),
    L.code(member.RegistrationKey),
  ].join("\n");
  await send(
    compose({
      template: resent ? "resent" : "signup",
      from: { address: config.mail.signupAddress, name: "BeWelcome" },
      to: member,
      t,
      subject: heading,
      preheader: link,
      content,
    }),
  );
}

/** The link to choose a new password (emails/reset.password). */
export async function passwordResetMail(db: Db, memberId: number, token: string): Promise<void> {
  const member = await db.member.findUnique({ where: { id: memberId }, select: memberSelect });
  if (!member) return;
  const t = await translator(db, member.Locale || "en", [
    ...COMMON_CODES,
    "email.account",
    "reset.password.subject",
    "email.password.request",
    "email.password.reset",
    "email.password.request.ignore",
  ]);
  const subject = t("reset.password.subject", {}, "Reset your password for BeWelcome");
  const request = t("email.password.request", {}, "Someone requested to reset your password.");
  const ignore = t("email.password.request.ignore", { link_start: "", link_end: "" }, "Otherwise just ignore this email.");
  const content = [
    L.eyebrow(t("email.account", {}, "Your account")),
    L.title(subject),
    L.paragraph(request),
    L.buttons({ label: t("email.password.reset", {}, "Reset Password"), url: urls.resetPassword(member.Username, token) }),
    L.muted(ignore),
  ].join("\n");
  await send(
    compose({
      template: "reset.password",
      from: { address: config.mail.passwordAddress, name: "BeWelcome" },
      to: member,
      t,
      subject,
      preheader: request,
      content,
    }),
  );
}

/** A new or changed comment, to the member it is about (emails/comment.notification.{new,update}). */
export async function commentNotification(db: Db, commentId: number, updated: boolean): Promise<void> {
  const comment = await db.comment.findUnique({ where: { id: commentId } });
  if (!comment?.from_member_id || !comment.to_member_id) return;
  const [sender, receiver] = await Promise.all([
    db.member.findUnique({ where: { id: comment.from_member_id }, select: memberSelect }),
    db.member.findUnique({ where: { id: comment.to_member_id }, select: memberSelect }),
  ]);
  if (!sender || !receiver) return;
  const locale = receiver.Locale || "en";
  const titleKey = updated ? "comment.notification.update.subject" : "comment.notification.new.subject";
  const quality = ["positive", "neutral", "negative"].includes(comment.quality.toLowerCase()) ? comment.quality.toLowerCase() : "neutral";
  const t = await translator(db, locale, [
    ...COMMON_CODES,
    titleKey,
    "comments",
    `comment.quality.${quality}`,
    "commentaddcomment",
    "feedbackname_comment_issue",
  ]);
  const heading = t(titleKey, { username: sender.Username }, updated ? "Profile comment updated" : "New profile comment");
  const pills: Record<string, string> = { positive: "#dcfce7;color:#15803d", neutral: "#f1f5f9;color:#334155", negative: "#fee2e2;color:#b91c1c" };
  const qualityLabel = t(`comment.quality.${quality}`, {}, quality[0]!.toUpperCase() + quality.slice(1));
  const content = [
    L.eyebrow(t("comments", {}, "Comments")),
    L.title(heading),
    L.person(sender.Username, memberFor(t, locale, sender.created)),
    `<p style="margin:0 0 10px;"><span style="display:inline-block;padding:3px 10px;border-radius:999px;background:${pills[quality]};font-family:Helvetica, Arial, sans-serif;font-size:13px;line-height:18px;font-weight:bold;">${L.escapeHtml(qualityLabel)}</span></p>`,
    L.box(L.escapeHtml(comment.comment).replace(/\r?\n/g, "<br>")),
    L.buttons(
      { label: t("commentaddcomment", {}, "Add a comment"), url: site(`/members/${encodeURIComponent(sender.Username)}/comment/add`) },
      { label: t("comments", {}, "Comments"), url: site(`/members/${encodeURIComponent(receiver.Username)}/comments/all`) },
    ),
    L.smallLinks([
      {
        label: t("feedbackname_comment_issue", {}, "Report profile comment"),
        url: site(`/members/${encodeURIComponent(receiver.Username)}/comment/${encodeURIComponent(sender.Username)}/report`),
      },
    ]),
  ].join("\n");
  await send(
    compose({
      template: updated ? "comment.notification.update" : "comment.notification.new",
      // rox: noreply@ with "BeWelcome - <username>"
      from: { address: config.mail.noReplyAddress, name: `BeWelcome - ${sender.Username}` },
      to: receiver,
      t,
      subject: heading,
      preheader: `${heading}: ${truncate(comment.comment.replace(/\s+/g, " "), 70)}`,
      content,
    }),
  );
}

/**
 * A trip leg near them, to the hosts who want to know right away (emails/trip.notification.new).
 * Each host gets one mail per leg; member_leg_notification_sent remembers it, as in rox.
 */
export async function tripLegNotification(db: Db, legId: number): Promise<void> {
  const { hostsToNotify } = await import("../member/trips.ts");
  const hostIds = await hostsToNotify(db, legId);
  if (hostIds.length === 0) return;
  const leg = await db.leg.findUnique({ where: { id: legId }, include: { trip: true, location: { select: { name: true } } } });
  if (!leg) return;
  const sender = await db.member.findUnique({ where: { id: leg.trip.creator_id }, select: memberSelect });
  if (!sender) return;
  const hosts = await db.member.findMany({ where: { id: { in: hostIds } }, select: memberSelect });
  for (const host of hosts) {
    const locale = host.Locale || "en";
    const t = await translator(db, locale, [
      ...COMMON_CODES,
      "trip.notification.new.email",
      "trip.notification.new.subject",
      "mydata.trips.headline",
      "contact.trip.see",
      "message.profile",
      "trip.notification.preference.link",
      "request.card.arrival",
      "request.card.departure",
      "request.card.persons",
      "contact.trip.nights",
      "trip.option.looking.for.host",
      "trip.option.meet.locals",
    ]);
    const day = (label: string, d: Date) => ({
      label,
      day: formatDate(d, locale, { weekday: "short" }),
      date: formatDate(d, locale, { day: "numeric", month: "short" }),
      year: String(d.getUTCFullYear()),
    });
    const nights = Math.round((leg.departure.getTime() - leg.arrival.getTime()) / 86_400_000);
    const options = (leg.options ?? "").split(",");
    const status = options.includes("LookingForHosts")
      ? t("trip.option.looking.for.host", {}, "Looking for a host")
      : t("trip.option.meet.locals", {}, "Meet locals");
    const heading = t("trip.notification.new.email", { username: sender.Username }, "{username} added a trip in your area.").replace(/\.+$/, "");
    const content = [
      L.eyebrow(t("mydata.trips.headline", {}, "Trips")),
      L.title(heading),
      L.person(sender.Username, memberFor(t, locale, sender.created)),
      L.stay({
        kind: leg.location.name ?? "",
        status,
        tone: "pending",
        arrival: day(t("request.card.arrival", {}, "Arrival"), leg.arrival),
        departure: day(t("request.card.departure", {}, "Departure"), leg.departure),
        nights: t("contact.trip.nights", { count: nights }, "{count, plural, one {# night} other {# nights}}"),
        facts: [
          t("request.card.persons", { count: leg.trip.count_of_travellers }, "{count, plural, one {# person} other {# people}}"),
          ...(leg.trip.summary ? [leg.trip.summary] : []),
        ],
      }),
      L.buttons(
        { label: t("contact.trip.see", {}, "See the whole trip"), url: site(`/trip/${leg.trip.id}`) },
        { label: t("message.profile", { username: sender.Username }, "View profile of {username}"), url: urls.profile(sender.Username) },
      ),
      L.smallLinks([{ label: t("trip.notification.preference.link", {}, "Change your trip notification preference"), url: urls.preferences(host.Username) }]),
    ].join("\n");
    await send(
      compose({
        template: "trip.notification.new",
        from: { address: config.mail.noReplyAddress, name: `BeWelcome - ${sender.Username}` },
        to: host,
        t,
        subject: t("trip.notification.new.subject", { username: sender.Username }, "{username} added a trip in your area."),
        preheader: heading,
        content,
      }),
    );
    await db.member_leg_notification_sent.create({ data: { member_id: host.id, leg_id: leg.id, created: new Date() } });
  }
}

// ---------------------------------------------------------------- forum, digests, account

const forumUrls = {
  thread: (thread: { id: number; IdGroup: number }) =>
    thread.IdGroup === 0 ? site(`/forums/s${thread.id}`) : site(`/group/${thread.IdGroup}/forum/s${thread.id}`),
  reply: (thread: { id: number; IdGroup: number }) =>
    thread.IdGroup === 0 ? site(`/forums/s${thread.id}/reply`) : site(`/group/${thread.IdGroup}/forum/s${thread.id}/reply`),
};

/**
 * One queued forum notification (emails/notifications.html.twig, sent by rox's send:notifications):
 * the thread as title, the group or forum above it, the writer and the post, and how to stop these
 * mails. Mails of a thread to a member are threaded with Message-ID / References. Returns the
 * Message-ID, or null when there was nothing to send.
 */
export async function forumNotificationMail(
  db: Db,
  notification: { id: number; type: string; post_id: number; receiver_id: number; subscription_id: number; subscription_table: string },
  previousMessageIds: string[],
  /** The first agora mail of a new member: says why it came, with this link to stop them. */
  agoraOffUrl: string | null = null,
): Promise<string | null> {
  const post = await db.forum_post.findUnique({ where: { id: notification.post_id } });
  if (!post?.threadid || post.IdWriter == null) return null;
  const [thread, writer, receiver] = await Promise.all([
    db.forum_thread.findUnique({ where: { id: post.threadid }, include: { group: { select: { name: true } } } }),
    db.member.findUnique({ where: { id: post.IdWriter }, select: memberSelect }),
    db.member.findUnique({ where: { id: notification.receiver_id }, select: memberSelect }),
  ]);
  if (!thread || !writer || !receiver) return null;
  const locale = receiver.Locale || "en";
  const t = await translator(db, locale, [
    ...COMMON_CODES,
    "group",
    "forumtitle",
    "reply",
    "forummailboteditedpost",
    "forumunsubscribegroup",
    "mailbotdisablethread",
    "mailbotdisablegroup",
    "mailbotunsubscribegroup",
    "mailbotunsubscribethread",
    "forum.agora.welcome.notice",
    "forum.agora.welcome.unsubscribe",
  ]);
  const inGroup = thread.IdGroup !== 0;
  const threadTitle = stripTags(thread.title);
  // rox's getSubject: "Re: " for replies, the edit prefix for edits, the group in brackets
  const prefix =
    notification.type === "reply" ? "Re: " : ["useredit", "moderatoraction", "deletepost", "deletethread"].includes(notification.type)
      ? t("forummailboteditedpost", {}, "Edited post: ")
      : "";
  const subject = stripTags(`${prefix}${thread.title}${inGroup && thread.group ? ` [${thread.group.name}]` : ""}`);
  const time = formatDate(post.create_time, locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
  const content = [
    L.eyebrow(inGroup && thread.group ? `${t("group", {}, "Group")} · ${thread.group.name}` : t("forumtitle", {}, "Forum")),
    `<h1 style="margin:0 0 16px;font-family:Helvetica, Arial, sans-serif;font-size:26px;line-height:32px;font-weight:bold;color:#0f172a;"><a href="${L.escapeHtml(forumUrls.thread(thread))}" style="color:#0f172a;font-weight:bold;text-decoration:none;">${L.escapeHtml(threadTitle)}</a></h1>`,
    L.person(writer.Username, time),
    L.box(post.message),
    L.buttons({ label: t("reply", {}, "Reply"), url: forumUrls.reply(thread) }),
  ].join("\n");
  const stop =
    notification.subscription_id === 0 && inGroup
      ? [
          L.footerLink({ label: t("mailbotdisablegroup", {}, "Pause notifications from this group"), url: site(`/forums/subscriptions/disable/group/${thread.IdGroup}`) }),
          L.footerLink({ label: t("mailbotunsubscribegroup", {}, "Leave the group's notifications"), url: site(`/forums/subscriptions/unsubscribe/group/${thread.IdGroup}`) }),
        ]
      : [
          L.footerLink({
            label: t("mailbotunsubscribethread", {}, "Unsubscribe from this thread"),
            url: site(`/forums/subscriptions/unsubscribe/thread/${thread.id}/${notification.subscription_id}`),
          }),
        ];
  const footerExtra = [
    ...(agoraOffUrl
      ? [
          L.footerLine(
            `${L.escapeHtml(t("forum.agora.welcome.notice", {}, "New members get the posts of the BeWelcome forum by mail."))} ${L.footerLink({
              label: t("forum.agora.welcome.unsubscribe", {}, "Stop these mails with one click."),
              url: agoraOffUrl,
            })}`,
          ),
        ]
      : []),
    L.footerLine(L.escapeHtml(t("forumunsubscribegroup", {}, "You get this mail because you follow this thread or group."))),
    L.footerLine(
      [
        L.footerLink({ label: t("mailbotdisablethread", {}, "Pause notifications for this thread"), url: site(`/forums/subscriptions/disable/thread/${thread.id}`) }),
        ...stop,
      ].join(" &nbsp;&middot;&nbsp; "),
    ),
  ].join("\n");
  const from = inGroup ? config.mail.groupAddress : config.mail.forumAddress;
  const messageId = `forum-notification-${notification.id}${from.slice(from.lastIndexOf("@"))}`;
  const headers: Record<string, string> = { "Message-ID": `<${messageId}>` };
  if (previousMessageIds.length) {
    headers["In-Reply-To"] = `<${previousMessageIds[previousMessageIds.length - 1]}>`;
    headers["References"] = previousMessageIds.map((id) => `<${id}>`).join(" ");
  }
  await send(
    compose({
      template: "notifications",
      from: { address: from, name: `BeWelcome - ${writer.Username}` },
      to: receiver,
      t,
      subject,
      preheader: `${threadTitle}: ${truncate(stripTags(post.message), 70)}`,
      content,
      footerExtra,
      headers,
    }),
  );
  return messageId;
}

/**
 * The new activities near a member of a day, week or month in one mail
 * (emails/activity.notification.digest): per activity a box with its title, when, where and who
 * organises it, and links to it and the organiser.
 */
export async function activityDigestMail(db: Db, memberId: number, activityIds: number[], frequency: "daily" | "weekly" | "monthly"): Promise<boolean> {
  const member = await db.member.findUnique({ where: { id: memberId }, select: memberSelect });
  if (!member || activityIds.length === 0) return false;
  const activities = await db.activity.findMany({
    where: { id: { in: activityIds } },
    include: { location: { select: { name: true } }, member: { select: { Username: true } } },
    orderBy: [{ created: "asc" }, { id: "asc" }],
  });
  if (activities.length === 0) return false;
  const locale = member.Locale || "en";
  const subjectKey = `activity.notification.digest.subject.${frequency}`;
  const t = await translator(db, locale, [...COMMON_CODES, subjectKey, "activities", "activity.notification.see", "message.profile", "activity.notification.preference.link"]);
  const fallbacks = {
    daily: "{count, plural, one {A new activity near you today.} other {# new activities near you today.}}",
    weekly: "{count, plural, one {A new activity near you this week.} other {# new activities near you this week.}}",
    monthly: "{count, plural, one {A new activity near you this month.} other {# new activities near you this month.}}",
  };
  const subject = t(subjectKey, { count: activities.length }, fallbacks[frequency]);
  const when = (a: { starts: Date; ends: Date }) => {
    const full = { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false } as const;
    const sameDay = a.starts.toISOString().slice(0, 10) === a.ends.toISOString().slice(0, 10);
    return `${formatDate(a.starts, locale, full)} – ${formatDate(a.ends, locale, sameDay ? { hour: "2-digit", minute: "2-digit", hour12: false } : full)}`;
  };
  const line = (icon: string, text: string, first = false) =>
    `<div style="margin-top:${first ? 6 : 2}px;font-size:14px;line-height:20px;color:#334155;">${icon} ${L.escapeHtml(text)}</div>`;
  const parts = [L.eyebrow(t("activities", {}, "Activities")), L.title(subject.replace(/\.+$/, ""))];
  for (const a of activities) {
    const where = [a.location.name ?? "", a.address ?? ""].filter(Boolean).join(", ");
    parts.push(
      L.box(
        `<div style="font-size:18px;line-height:26px;font-weight:bold;color:#0f172a;">${L.escapeHtml(stripTags(a.title))}</div>` +
          line("&#128197;", when(a), true) +
          line("&#128205;", where) +
          line("&#128100;", a.member.Username),
      ),
      `<div style="margin:-12px 0 28px;">${L.smallLinks([
        { label: t("activity.notification.see", {}, "See the activity"), url: site(`/activities/${a.id}`) },
        { label: t("message.profile", { username: a.member.Username }, "View profile of {username}"), url: urls.profile(a.member.Username) },
      ])}</div>`,
    );
  }
  await send(
    compose({
      template: "activity.notification.digest",
      from: { address: config.mail.noReplyAddress, name: "BeWelcome" },
      to: member,
      t,
      subject,
      preheader: subject,
      content: parts.join("\n"),
      footerExtra: L.footerLine(
        L.footerLink({ label: t("activity.notification.preference.link", {}, "Change your activity notification preference"), url: urls.preferences(member.Username) }),
      ),
    }),
  );
  return true;
}

/**
 * The trips near a host of a day, week or month in one mail (emails/trip.notification.digest):
 * per leg who travels, the stay card, and links to the trip and the traveller.
 */
export async function tripDigestMail(db: Db, hostId: number, legIds: number[], frequency: "daily" | "weekly" | "monthly"): Promise<boolean> {
  const host = await db.member.findUnique({ where: { id: hostId }, select: memberSelect });
  if (!host || legIds.length === 0) return false;
  const legs = await db.leg.findMany({
    where: { id: { in: legIds } },
    include: { trip: true, location: { select: { name: true } } },
    orderBy: [{ arrival: "asc" }, { id: "asc" }],
  });
  const travellers = await db.member.findMany({ where: { id: { in: [...new Set(legs.map((l) => l.trip.creator_id))] } }, select: memberSelect });
  const locale = host.Locale || "en";
  const subjectKey = `trip.notification.digest.subject.${frequency}`;
  const t = await translator(db, locale, [
    ...COMMON_CODES,
    subjectKey,
    "mydata.trips.headline",
    "contact.trip.see",
    "message.profile",
    "trip.notification.preference.link",
    "request.card.arrival",
    "request.card.departure",
    "request.card.persons",
    "contact.trip.nights",
    "trip.option.looking.for.host",
    "trip.option.meet.locals",
  ]);
  const fallbacks = {
    daily: "{count, plural, one {A new trip near you today.} other {# new trips near you today.}}",
    weekly: "{count, plural, one {A new trip near you this week.} other {# new trips near you this week.}}",
    monthly: "{count, plural, one {A new trip near you this month.} other {# new trips near you this month.}}",
  };
  const subject = t(subjectKey, { count: legs.length }, fallbacks[frequency]);
  const day = (label: string, d: Date) => ({
    label,
    day: formatDate(d, locale, { weekday: "short" }),
    date: formatDate(d, locale, { day: "numeric", month: "short" }),
    year: String(d.getUTCFullYear()),
  });
  const parts = [L.eyebrow(t("mydata.trips.headline", {}, "Trips")), L.title(subject.replace(/\.+$/, ""))];
  for (const leg of legs) {
    const traveller = travellers.find((m) => m.id === leg.trip.creator_id);
    if (!traveller) continue;
    const nights = Math.round((leg.departure.getTime() - leg.arrival.getTime()) / 86_400_000);
    parts.push(
      L.person(traveller.Username, memberFor(t, locale, traveller.created)),
      L.stay({
        kind: leg.location.name ?? "",
        status: (leg.options ?? "").includes("LookingForHosts")
          ? t("trip.option.looking.for.host", {}, "Looking for a host")
          : t("trip.option.meet.locals", {}, "Meet locals"),
        tone: "pending",
        arrival: day(t("request.card.arrival", {}, "Arrival"), leg.arrival),
        departure: day(t("request.card.departure", {}, "Departure"), leg.departure),
        nights: t("contact.trip.nights", { count: nights }, "{count, plural, one {# night} other {# nights}}"),
        facts: [
          t("request.card.persons", { count: leg.trip.count_of_travellers }, "{count, plural, one {# person} other {# people}}"),
          ...(leg.trip.summary ? [leg.trip.summary] : []),
        ],
      }),
      `<div style="margin:-8px 0 28px;">${L.smallLinks([
        { label: t("contact.trip.see", {}, "See the whole trip"), url: site(`/trip/${leg.trip.id}`) },
        { label: t("message.profile", { username: traveller.Username }, "View profile of {username}"), url: urls.profile(traveller.Username) },
      ])}</div>`,
    );
  }
  await send(
    compose({
      template: "trip.notification.digest",
      from: { address: config.mail.noReplyAddress, name: "BeWelcome" },
      to: host,
      t,
      subject,
      preheader: subject,
      content: parts.join("\n"),
      footerExtra: L.footerLine(
        L.footerLink({ label: t("trip.notification.preference.link", {}, "Change your trip notification preference"), url: urls.preferences(host.Username) }),
      ),
    }),
  );
  return true;
}

/** A new email address waits for confirmation (emails/newemail): the link and the key, to the new address. */
export async function emailChangeMail(db: Db, memberId: number, newEmail: string, key: string): Promise<void> {
  const member = await db.member.findUnique({ where: { id: memberId }, select: memberSelect });
  if (!member) return;
  const locale = member.Locale || "en";
  const t = await translator(db, locale, [
    ...COMMON_CODES,
    "email.account",
    "email.change.confirm.email.address",
    "email.change",
    "email.change.confirm.link",
    "email.change.confirm.key",
    "signup.confirm.email",
  ]);
  const confirmLink = t("email.change.confirm.link", { email_address: newEmail }, "Please confirm {email_address} as your new email address.");
  const label = t("email.change.confirm.email.address", {}, "Confirm email address");
  const content = [
    L.eyebrow(t("email.account", {}, "Account")),
    L.title(label),
    L.paragraph(t("email.change", {}, "You changed the email address of your BeWelcome account.")),
    L.paragraph(confirmLink),
    L.buttons({ label, url: site(`/members/${encodeURIComponent(member.Username)}/change/email/${encodeURIComponent(key)}`) }),
    L.muted(t("email.change.confirm.key", {}, "Or enter this key on the confirmation page:")),
    L.code(key),
  ].join("\n");
  await send(
    compose({
      template: "newemail",
      from: { address: config.mail.signupAddress, name: "BeWelcome" },
      // to the new address: the mail proves the member can read it
      to: { ...member, Email: newEmail },
      t,
      subject: t("signup.confirm.email", {}, "Confirm your email address"),
      preheader: confirmLink,
      content,
    }),
  );
}

/** What a member wrote when deleting their account, to the account team (emails/profile.delete.feedback). */
export async function accountDeletionFeedbackMail(db: Db, memberId: number, feedback: string): Promise<void> {
  const member = await db.member.findUnique({ where: { id: memberId }, select: memberSelect });
  if (!member) return;
  const t = await translator(db, "en", ["profile.delete.feedback"]);
  const html = `Member ${L.escapeHtml(member.Username)} has sent some feedback on deleting their account.<br>\n    <br>\n${L.escapeHtml(feedback).replace(/\r?\n/g, "<br>")}`;
  await send({
    template: "profile.delete.feedback",
    from: { address: config.mail.noReplyAddress, name: `BeWelcome - ${member.Username}` },
    to: { address: config.mail.accountFeedbackAddress, name: "BeWelcome" },
    subject: t("profile.delete.feedback", {}, "Feedback on deleting a profile"),
    html,
    text: L.htmlToText(html),
  });
}
