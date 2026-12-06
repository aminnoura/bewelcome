/**
 * Keeps rox's search indexes up to date for posts and messages written here, as rox does
 * (backend/src/Service/ForumSearchIndex.php, MessageSearchIndex.php): the forum's forum_rt and the
 * messages' message_rt, through Manticore's HTTP JSON API (MANTICORE_URL).
 *
 * Search is optional: without MANTICORE_URL nothing is indexed, and failures are logged, never
 * thrown (the forum and messages work without it).
 */
import type { Db } from "../db.ts";
import { config } from "../config.ts";

const FORUM = "forum_rt";
const MESSAGES = "message_rt";

async function call(path: string, body: unknown): Promise<any> {
  const res = await fetch(`${config.manticoreUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  const json = (await res.json().catch(() => null)) as any;
  if (!res.ok || json?.error) throw new Error(typeof json?.error === "string" ? json.error : JSON.stringify(json?.error ?? res.status));
  return json;
}

/** Adds the post's document, or replaces it (looked up by post_id, as rox does). */
export async function indexForumPost(db: Db, postId: number): Promise<void> {
  if (!config.manticoreUrl) return;
  try {
    const post = await db.forum_post.findUnique({ where: { id: postId }, include: { forum_thread_forum_post_threadidToforum_thread: true } });
    const thread = post?.forum_thread_forum_post_threadidToforum_thread;
    if (!post || !thread) return;
    const doc = {
      post_id: post.id,
      post_deleted: post.PostDeleted,
      post_visibility: post.PostVisibility,
      thread_id: thread.id,
      thread_deleted: thread.ThreadDeleted,
      thread_visibility: thread.ThreadVisibility,
      content: post.message,
      group: thread.IdGroup,
      author: post.IdWriter ?? 0,
      locale: post.ShortCode,
    };
    const found = await call("/search", { table: FORUM, query: { equals: { post_id: post.id } }, limit: 1 });
    const id = found?.hits?.hits?.[0]?._id;
    if (id != null) await call("/replace", { table: FORUM, id: Number(id), doc });
    else await call("/insert", { table: FORUM, doc });
  } catch (err) {
    console.warn(`[search] forum post #${postId} could not be indexed:`, (err as Error).message);
  }
}

/** The message's document under its own id: subject and text, the conversation and the two members. */
export async function indexMessage(db: Db, messageId: number): Promise<void> {
  if (!config.manticoreUrl) return;
  try {
    const message = await db.message.findUnique({ where: { id: messageId } });
    if (!message) return;
    const subject = message.subject_id == null ? null : await db.subject.findUnique({ where: { id: message.subject_id } });
    await call("/replace", {
      table: MESSAGES,
      id: message.id,
      doc: {
        subject_id: message.subject_id ?? 0,
        sender: message.sender_id,
        receiver: message.receiver_id,
        content: `${subject?.subject ?? ""}\n${message.message ?? ""}`.trim(),
      },
    });
  } catch (err) {
    console.warn(`[search] message #${messageId} could not be indexed:`, (err as Error).message);
  }
}
