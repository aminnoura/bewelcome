/**
 * The forums, as rox runs them (backend/src/Model/ForumModel.php, Controller/ForumWritingController.php,
 * Security/ForumVoter.php):
 *
 * - Reading follows src/auth/forumAccess.ts.
 * - Posting takes an active account, no "not allowed to post" flag, and for a group forum a
 *   current membership (the agora is everybody's).
 * - A new thread's first post is also its last; a reply becomes the last post and counts as a reply.
 * - Notifications are queued in forum_post_notification for the group's members who want them and
 *   the thread's subscribers; the forum-notifications job (src/jobs) sends them.
 * - Authors edit their posts until the post is locked (OwnerCanStillEdit: the forum-lock-edit job
 *   locks posts 30 minutes old that got a reply); moderators always. Writing a post in another
 *   language adds a translation.
 * - New and changed posts go to rox's search index (src/search/manticore.ts).
 */
import type { Db } from "../db.ts";
import type { Viewer } from "../auth/viewer.ts";
import { AGORA_GROUP, GROUP_APPROVED, isForumModerator, postScope, threadScope } from "../auth/forumAccess.ts";
import { badInput, forbidden } from "../context.ts";
import { requireActive, textToHtml } from "./messaging.ts";
import { randomInt } from "node:crypto";
import { deliverLater } from "../mail/notifications.ts";
import { indexForumPost } from "../search/manticore.ts";

export type ForumVisibility = "MembersOnly" | "GroupOnly";

async function isGroupMember(db: Db, viewer: Viewer, groupId: number): Promise<boolean> {
  if (groupId === AGORA_GROUP) return true;
  return (await db.group_membership.count({ where: { group_id: groupId, member_id: viewer.id, status: "In" } })) > 0;
}

async function requirePoster(db: Db, viewer: Viewer): Promise<void> {
  requireActive(viewer, "write in the forums");
  await requireNotBlocked(db, viewer);
}

/** rox's ForumVoter::isNotAllowedToPost: the NotAllowedToPostInForum flag. */
async function requireNotBlocked(db: Db, viewer: Viewer): Promise<void> {
  const flag = await db.flags.findFirst({ where: { Name: "NotAllowedToPostInForum" }, select: { id: true } });
  if (!flag) return;
  const current = await db.flagsmembers.findFirst({
    where: { IdMember: viewer.id, IdFlag: flag.id },
    orderBy: [{ created: "desc" }, { id: "desc" }],
  });
  if (current && current.Level !== 0) throw forbidden("You aren't allowed to write in the forums.");
}

/** rox: members-only groups post group-only; others choose; the agora has no choice. */
function visibilityFor(group: { id: number; members_only: number }, wanted?: ForumVisibility | null): ForumVisibility {
  if (group.id === AGORA_GROUP) return "MembersOnly";
  if (group.members_only) return "GroupOnly";
  return wanted ?? "MembersOnly";
}

/** The thread, if the viewer may read it. */
export async function readableThread(db: Db, viewer: Viewer, threadId: number) {
  return db.forum_thread.findFirst({ where: { AND: [{ id: threadId }, threadScope(viewer)] } });
}

/** A thread's posts the viewer may read, oldest first. */
export function threadPosts(db: Db, viewer: Viewer, threadId: number, take: number, skip: number) {
  return db.forum_post.findMany({
    where: { AND: [{ threadid: threadId }, postScope(viewer)] },
    orderBy: [{ create_time: "asc" }, { id: "asc" }],
    take,
    skip,
  });
}

export function countThreadPosts(db: Db, viewer: Viewer, threadId: number) {
  return db.forum_post.count({ where: { AND: [{ threadid: threadId }, postScope(viewer)] } });
}

/** Threads of a group's forum (or the agora), latest activity first; sticky threads first. */
export function listThreads(db: Db, viewer: Viewer, args: { groupId?: number | null; take: number; skip: number }) {
  return db.forum_thread.findMany({
    where: { AND: [args.groupId == null ? {} : { IdGroup: args.groupId }, threadScope(viewer)] },
    orderBy: [{ stickyvalue: "desc" }, { last_postid: "desc" }],
    take: args.take,
    skip: args.skip,
  });
}

async function language(db: Db, locale?: string | null): Promise<string> {
  const code = (locale ?? "en").trim().toLowerCase();
  if (code !== "en" && (await db.language.findUnique({ where: { ShortCode: code } }))) return code;
  return "en";
}

function cleanText(text: string): string {
  const t = text.trim();
  if (!t) throw badInput("Write something first.");
  if (t.length > 100_000) throw badInput("Posts can be at most 100000 characters.");
  return textToHtml(t);
}

/** rox's unsubscribe key: 20 URL-safe characters. */
function unsubscribeKey(): string {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-";
  let key = "";
  for (let i = 0; i < 20; i++) key += alphabet[randomInt(alphabet.length)];
  return key;
}

type Tx = Parameters<Parameters<Db["$transaction"]>[0]>[0];

async function subscribe(tx: Tx, viewer: Viewer, threadId: number): Promise<void> {
  const existing = await tx.members_threads_subscribed.findFirst({ where: { IdSubscriber: viewer.id, IdThread: threadId } });
  if (existing) {
    await tx.members_threads_subscribed.update({ where: { id: existing.id }, data: { notificationsEnabled: 1 } });
  } else {
    await tx.members_threads_subscribed.create({
      data: {
        IdSubscriber: viewer.id,
        IdThread: threadId,
        ActionToWatch: "replies",
        UnSubscribeKey: unsubscribeKey(),
        notificationsEnabled: 1,
        created: new Date(),
      },
    });
  }
}

/**
 * rox's queueNotifications: one scheduled notification per member, for the group's members who
 * want them and the thread's subscribers (the author too). Group-only posts reach group members only.
 * A member who paused the thread (a subscription with its mails off) gets none, through the group either.
 */
async function queueNotifications(
  tx: Tx,
  post: { id: number; PostVisibility: string },
  thread: { id: number; IdGroup: number; ThreadVisibility: string },
  type: "newthread" | "reply" | "useredit",
): Promise<void> {
  const group = await tx.group.findUnique({ where: { id: thread.IdGroup }, select: { members_only: true } });
  const groupOnly =
    thread.IdGroup !== AGORA_GROUP &&
    (!!group?.members_only || post.PostVisibility === "GroupOnly" || thread.ThreadVisibility === "GroupOnly");
  const members = await tx.group_membership.findMany({
    where: { group_id: thread.IdGroup, status: "In" },
    select: { member_id: true, notifications_enabled: true },
  });
  const memberIds = new Set(members.map((m) => m.member_id));
  const now = new Date();
  const notified = new Set(
    (await tx.forum_post_notification.findMany({ where: { post_id: post.id, status: "ToSend" }, select: { receiver_id: true } })).map(
      (n) => n.receiver_id,
    ),
  );
  const subscriptions = await tx.members_threads_subscribed.findMany({ where: { IdThread: thread.id } });
  const paused = new Set(subscriptions.filter((s) => !s.notificationsEnabled).map((s) => s.IdSubscriber));
  const rows: { receiver_id: number; subscription_table: string; subscription_id: number }[] = [];
  for (const m of members) {
    if (!m.notifications_enabled || notified.has(m.member_id) || paused.has(m.member_id)) continue;
    rows.push({ receiver_id: m.member_id, subscription_table: "membersgroups", subscription_id: 0 });
    notified.add(m.member_id);
  }
  for (const s of subscriptions) {
    if (notified.has(s.IdSubscriber) || !s.notificationsEnabled) continue;
    if (groupOnly && !memberIds.has(s.IdSubscriber)) continue;
    rows.push({ receiver_id: s.IdSubscriber, subscription_table: "members_threads_subscribed", subscription_id: s.id });
    notified.add(s.IdSubscriber);
  }
  if (rows.length) {
    await tx.forum_post_notification.createMany({
      data: rows.map((r) => ({ ...r, post_id: post.id, status: "ToSend", type, created: now })),
    });
  }
}

export async function startThread(
  db: Db,
  viewer: Viewer,
  args: { groupId?: number | null; title: string; text: string; locale?: string | null; visibility?: ForumVisibility | null; subscribe?: boolean | null },
) {
  await requirePoster(db, viewer);
  const groupId = args.groupId ?? AGORA_GROUP;
  const group = await db.group.findUnique({ where: { id: groupId }, select: { id: true, members_only: true, approved: true } });
  if (!group || (group.approved !== GROUP_APPROVED && !viewer.rights.includes("Group") && !viewer.isAdmin)) throw badInput("No such group.");
  if (!isForumModerator(viewer) && !(await isGroupMember(db, viewer, groupId))) {
    throw forbidden("Join the group to write in its forum.");
  }
  const title = args.title.replace(/<[^>]*>/g, "").trim();
  if (!title) throw badInput("Give the thread a title.");
  if (title.length > 255) throw badInput("Titles can be at most 255 characters.");
  const message = cleanText(args.text);
  const locale = await language(db, args.locale);
  const visibility = visibilityFor(group, args.visibility);
  const now = new Date();

  return db.$transaction(async (tx) => {
    const post = await tx.forum_post.create({
      data: {
        PostVisibility: visibility,
        create_time: now,
        message,
        IdContent: 0,
        OwnerCanStillEdit: "Yes",
        edit_count: 0,
        PostDeleted: "NotDeleted",
        IdWriter: viewer.id,
        ShortCode: locale,
      },
    });
    const thread = await tx.forum_thread.create({
      data: {
        IdTitle: 0,
        title,
        replies: 0,
        views: 0,
        stickyvalue: 0,
        ThreadVisibility: visibility,
        WhoCanReply: "MembersOnly",
        ThreadDeleted: "NotDeleted",
        first_postid: post.id,
        last_postid: post.id,
        ShortCode: locale,
        IdGroup: groupId,
      },
    });
    await tx.forum_post.update({ where: { id: post.id }, data: { threadid: thread.id } });
    await tx.forum_post_translation.create({
      data: { object_id: post.id, locale, field: "message", content: message, translator_id: viewer.id, created_at: now, updated_at: now },
    });
    await tx.forum_thread_translation.create({
      data: { object_id: thread.id, locale, field: "title", content: title, translator_id: viewer.id, created_at: now, updated_at: now },
    });
    if (args.subscribe ?? true) await subscribe(tx, viewer, thread.id);
    await queueNotifications(tx, post, thread, "newthread");
    return { thread, postId: post.id };
  }).then(({ thread, postId }) => {
    deliverLater(`index post ${postId}`, () => indexForumPost(db, postId));
    return thread;
  });
}

export async function replyToThread(
  db: Db,
  viewer: Viewer,
  args: { threadId: number; text: string; locale?: string | null; visibility?: ForumVisibility | null; subscribe?: boolean | null },
) {
  await requirePoster(db, viewer);
  const thread = await readableThread(db, viewer, args.threadId);
  if (!thread) throw badInput("No such thread.");
  if (!isForumModerator(viewer) && !(await isGroupMember(db, viewer, thread.IdGroup))) {
    throw forbidden("Join the group to reply in its forum.");
  }
  const group = await db.group.findUnique({ where: { id: thread.IdGroup }, select: { id: true, members_only: true } });
  const message = cleanText(args.text);
  const locale = await language(db, args.locale);
  // rox: the reply keeps the thread's visibility unless the member picks another allowed one
  const visibility = visibilityFor(group ?? { id: AGORA_GROUP, members_only: 0 }, args.visibility ?? (thread.ThreadVisibility as ForumVisibility));
  const now = new Date();

  return db.$transaction(async (tx) => {
    const post = await tx.forum_post.create({
      data: {
        PostVisibility: visibility,
        create_time: now,
        message,
        IdContent: 0,
        OwnerCanStillEdit: "Yes",
        edit_count: 0,
        PostDeleted: "NotDeleted",
        IdWriter: viewer.id,
        ShortCode: locale,
        threadid: thread.id,
      },
    });
    await tx.forum_post_translation.create({
      data: { object_id: post.id, locale, field: "message", content: message, translator_id: viewer.id, created_at: now, updated_at: now },
    });
    await tx.forum_thread.update({ where: { id: thread.id }, data: { last_postid: post.id, replies: { increment: 1 } } });
    // rox: replying with "subscribe" unticked ends the subscription
    if (args.subscribe ?? true) await subscribe(tx, viewer, thread.id);
    else await tx.members_threads_subscribed.deleteMany({ where: { IdSubscriber: viewer.id, IdThread: thread.id } });
    await queueNotifications(tx, post, thread, "reply");
    return post;
  }).then((post) => {
    deliverLater(`index post ${post.id}`, () => indexForumPost(db, post.id));
    return post;
  });
}

/**
 * rox's savePost: the post's text in a language (its own language: an edit; another: a
 * translation), and for a thread's first post its title in that language. A change counts as an
 * edit (edit time, editor, count) and goes to the search index; an edit of the post's own language
 * notifies its receivers ("useredit"), a translation doesn't.
 */
export async function editPost(
  db: Db,
  viewer: Viewer,
  args: { postId: number; text: string; locale?: string | null; title?: string | null },
) {
  const post = await db.forum_post.findFirst({ where: { AND: [{ id: args.postId }, postScope(viewer)] } });
  if (!post || post.threadid == null) throw badInput("No such post.");
  // rox's ForumVoter: writes need no "not allowed to post" flag; then moderators, or the author while editing is open
  await requireNotBlocked(db, viewer);
  if (!isForumModerator(viewer) && (post.IdWriter !== viewer.id || post.OwnerCanStillEdit !== "Yes")) {
    throw forbidden("This post can't be changed any more.");
  }
  const thread = await db.forum_thread.findUniqueOrThrow({ where: { id: post.threadid } });
  const message = cleanText(args.text);
  const locale = args.locale ? await language(db, args.locale) : post.ShortCode;
  let title: string | null = null;
  if (args.title != null && thread.first_postid === post.id) {
    title = args.title.replace(/<[^>]*>/g, "").trim();
    if (!title) throw badInput("Give the thread a title.");
    if (title.length > 255) throw badInput("Titles can be at most 255 characters.");
  }
  const now = new Date();

  const changed = await db.$transaction(async (tx) => {
    let changed = false;
    const existing = await tx.forum_post_translation.findFirst({ where: { object_id: post.id, locale, field: "message" } });
    if (!existing) {
      await tx.forum_post_translation.create({
        data: { object_id: post.id, locale, field: "message", content: message, translator_id: viewer.id, created_at: now, updated_at: now },
      });
      changed = true;
    } else if (existing.content !== message) {
      await tx.forum_post_translation.update({ where: { id: existing.id }, data: { content: message, translator_id: viewer.id, updated_at: now } });
      changed = true;
    }
    if (locale === post.ShortCode && post.message !== message) {
      await tx.forum_post.update({ where: { id: post.id }, data: { message } });
      changed = true;
    }
    if (title != null) {
      const t = await tx.forum_thread_translation.findFirst({ where: { object_id: thread.id, locale, field: "title" } });
      if (!t) {
        await tx.forum_thread_translation.create({
          data: { object_id: thread.id, locale, field: "title", content: title, translator_id: viewer.id, created_at: now, updated_at: now },
        });
      } else if (t.content !== title) {
        await tx.forum_thread_translation.update({ where: { id: t.id }, data: { content: title, translator_id: viewer.id, updated_at: now } });
      }
      if (thread.ShortCode === locale && thread.title !== title) {
        await tx.forum_thread.update({ where: { id: thread.id }, data: { title } });
      }
    }
    if (changed) {
      await tx.forum_post.update({
        where: { id: post.id },
        data: { last_edittime: now, last_editorid: viewer.id, edit_count: { increment: 1 } },
      });
      // rox: none for deleted or moderator-only posts and threads
      const visible =
        post.PostDeleted === "NotDeleted" &&
        thread.ThreadDeleted === "NotDeleted" &&
        post.PostVisibility !== "ModeratorOnly" &&
        thread.ThreadVisibility !== "ModeratorOnly" &&
        post.IdWriter != null;
      if (visible && locale === post.ShortCode) await queueNotifications(tx, post, thread, "useredit");
    }
    return changed;
  });
  if (changed) deliverLater(`index post ${post.id}`, () => indexForumPost(db, post.id));
  return db.forum_post.findUniqueOrThrow({ where: { id: post.id } });
}

/** Follow or stop following a thread (rox: the forum subscriptions). */
export async function setThreadSubscription(db: Db, viewer: Viewer, threadId: number, subscribed: boolean): Promise<boolean> {
  const thread = await readableThread(db, viewer, threadId);
  if (!thread) throw badInput("No such thread.");
  if (subscribed) await db.$transaction((tx) => subscribe(tx, viewer, threadId));
  else await db.members_threads_subscribed.deleteMany({ where: { IdSubscriber: viewer.id, IdThread: threadId } });
  return subscribed;
}

/** rox's markRead: notes the visit for a subscribed thread. */
export async function markThreadRead(db: Db, viewer: Viewer, threadId: number): Promise<void> {
  await db.members_threads_subscribed.updateMany({ where: { IdSubscriber: viewer.id, IdThread: threadId }, data: { last_read: new Date() } });
}
