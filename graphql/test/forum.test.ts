/**
 * The forums against the seeded rox database. Skipped unless TEST_DATABASE=1. Threads and posts
 * it creates are removed again.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const enabled = process.env.TEST_DATABASE === "1";

describe.skipIf(!enabled)("forum", async () => {
  const { prisma } = await import("../src/db.ts");
  const { createApp } = await import("../src/app.ts");
  const { MemoryMailer, setMailer } = await import("../src/mail/transport.ts");
  const { settleMail } = await import("../src/mail/notifications.ts");
  const { sendForumNotifications, lockForumEdits } = await import("../src/jobs/jobs.ts");
  const { pushLog } = await import("../src/push/push.ts");
  const yoga = createApp(prisma);
  const outbox = new MemoryMailer();
  setMailer(outbox);
  async function mails() {
    await settleMail();
    return outbox.sent.splice(0);
  }

  type Result = { data?: any; errors?: { message: string; extensions?: { code?: string } }[] };
  async function gql(token: string, query: string, variables: Record<string, unknown> = {}): Promise<Result> {
    const res = await yoga.fetch("http://test/graphql", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ query, variables }),
    });
    return (await res.json()) as Result;
  }
  const ok = (r: Result) => {
    if (r.errors) throw new Error(JSON.stringify(r.errors));
    return r.data;
  };
  const code = (r: Result) => r.errors?.[0]?.extensions?.code;
  async function login(username: string) {
    const res = await yoga.fetch("http://test/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: `mutation { login(username:"${username}", password:"password") { token viewer { id } } }` }),
    });
    const body = (await res.json()) as Result;
    return { token: body.data.login.token as string, id: body.data.login.viewer.id as number };
  }

  let author: { token: string; id: number }; // member-9
  let replier: { token: string; id: number }; // member-6
  const threads: number[] = [];
  const hiddenPosts: number[] = [];

  beforeAll(async () => {
    [author, replier] = await Promise.all([login("member-9"), login("member-6")]);
  });

  afterAll(async () => {
    const posts = await prisma.forum_post.findMany({ where: { threadid: { in: threads } }, select: { id: true } });
    const postIds = posts.map((p) => p.id);
    await prisma.forum_post_notification.deleteMany({ where: { post_id: { in: postIds } } });
    await prisma.members_threads_subscribed.deleteMany({ where: { IdThread: { in: threads } } });
    await prisma.forum_post_translation.deleteMany({ where: { object_id: { in: postIds } } });
    await prisma.forum_thread_translation.deleteMany({ where: { object_id: { in: threads } } });
    await prisma.forum_post.updateMany({ where: { id: { in: postIds } }, data: { threadid: null } });
    await prisma.forum_thread.deleteMany({ where: { id: { in: threads } } });
    await prisma.forum_post.deleteMany({ where: { id: { in: postIds } } });
    if (hiddenPosts.length) await prisma.forum_post.updateMany({ where: { id: { in: hiddenPosts } }, data: { PostDeleted: "NotDeleted" } });
    await prisma.$disconnect();
  });

  it("starts an agora thread, takes a reply, and queues the notifications", async () => {
    const thread = ok(
      await gql(author.token, 'mutation { startForumThread(title:"<b>Hello</b> agora", text:"First post\\nline two") { id title replies threadVisibility idGroup firstPostidId lastPostidId } }'),
    ).startForumThread;
    threads.push(thread.id);
    expect(thread).toMatchObject({ title: "Hello agora", replies: 0, threadVisibility: "MembersOnly", idGroup: 0 });
    expect(thread.firstPostidId).toBe(thread.lastPostidId);
    const first = await prisma.forum_post.findUniqueOrThrow({ where: { id: thread.firstPostidId } });
    expect(first).toMatchObject({ threadid: thread.id, IdWriter: author.id, message: "<p>First post<br>line two</p>", PostDeleted: "NotDeleted" });
    expect(await prisma.forum_post_translation.count({ where: { object_id: first.id, field: "message" } })).toBe(1);
    expect(await prisma.members_threads_subscribed.count({ where: { IdThread: thread.id, IdSubscriber: author.id } })).toBe(1);

    const reply = ok(
      await gql(replier.token, 'mutation($t:Int!) { replyToForumThread(threadId:$t, text:"Welcome!", subscribe:false) { id threadidId } }', { t: thread.id }),
    ).replyToForumThread;
    const after = await prisma.forum_thread.findUniqueOrThrow({ where: { id: thread.id } });
    expect(after).toMatchObject({ last_postid: reply.id, replies: 1 });
    // The author follows the thread: their notification is queued for rox's mail job
    const queued = await prisma.forum_post_notification.findMany({ where: { post_id: reply.id } });
    expect(queued).toContainEqual(
      expect.objectContaining({ receiver_id: author.id, status: "ToSend", type: "reply", subscription_table: "members_threads_subscribed" }),
    );
    expect(await prisma.members_threads_subscribed.count({ where: { IdThread: thread.id, IdSubscriber: replier.id } })).toBe(0);

    const read = ok(await gql(replier.token, "query($t:Int!) { forumPostList(where:{ threadidId:{ equals:$t } }) { id message writer { username } } }", { t: thread.id }));
    expect(read.forumPostList.map((p: { id: number }) => p.id)).toEqual([first.id, reply.id]);
  });

  it("keeps deleted and group-only posts and members-only forums away from others", async () => {
    const membersOnly = await prisma.group.findFirst({
      where: { members_only: 1, NOT: { group_membership: { some: { member_id: author.id, status: "In" } } } },
    });
    if (membersOnly) {
      expect(code(await gql(author.token, 'mutation($g:Int!) { startForumThread(groupId:$g, title:"x", text:"y") { id } }', { g: membersOnly.id }))).toBe(
        "FORBIDDEN",
      );
      const list = ok(await gql(author.token, "query($g:Int!) { forumThreadList(where:{ idGroup:{ equals:$g } }) { id } }", { g: membersOnly.id }));
      expect(list.forumThreadList).toEqual([]);
    }

    // A deleted post disappears for members
    const thread = threads[0]!;
    const reply = await prisma.forum_post.findFirstOrThrow({ where: { threadid: thread, NOT: { IdWriter: author.id } } });
    await prisma.forum_post.update({ where: { id: reply.id }, data: { PostDeleted: "Deleted" } });
    const posts = ok(await gql(author.token, "query($t:Int!) { forumPostList(where:{ threadidId:{ equals:$t } }) { id } }", { t: thread }));
    expect(posts.forumPostList.map((p: { id: number }) => p.id)).not.toContain(reply.id);
    expect(ok(await gql(author.token, "query($id:Int!) { forumPost(id:$id) { id } }", { id: reply.id })).forumPost).toBeNull();
  });

  it("refuses empty posts and unknown threads", async () => {
    expect(code(await gql(author.token, 'mutation { startForumThread(title:"  ", text:"y") { id } }'))).toBe("BAD_USER_INPUT");
    expect(code(await gql(author.token, 'mutation($t:Int!) { replyToForumThread(threadId:$t, text:"   ") { id } }', { t: threads[0] }))).toBe("BAD_USER_INPUT");
    expect(code(await gql(author.token, 'mutation { replyToForumThread(threadId:999999, text:"hi") { id } }'))).toBe("BAD_USER_INPUT");
  });

  const EDIT = "mutation($p:Int!,$t:String!,$l:String,$ti:String) { editForumPost(postId:$p, text:$t, locale:$l, title:$ti) { id message editCount lastEditorid } }";

  it("lets the author edit and translate their post, and notifies the followers", async () => {
    const thread = await prisma.forum_thread.findUniqueOrThrow({ where: { id: threads[0]! } });
    const postId = thread.first_postid!;
    expect(code(await gql(replier.token, EDIT, { p: postId, t: "Not mine" }))).toBe("FORBIDDEN");
    // the replier follows the thread from now on
    ok(await gql(replier.token, "mutation($t:Int!) { setForumThreadSubscription(threadId:$t, subscribed:true) }", { t: thread.id }));
    expect(code(await gql(author.token, EDIT, { p: postId, t: "  " }))).toBe("BAD_USER_INPUT");

    const edited = ok(await gql(author.token, EDIT, { p: postId, t: "First post, edited", ti: "Hello agora, edited" })).editForumPost;
    expect(edited).toMatchObject({ message: "<p>First post, edited</p>", editCount: 1, lastEditorid: author.id });
    const after = await prisma.forum_thread.findUniqueOrThrow({ where: { id: thread.id } });
    if (after.ShortCode === (await prisma.forum_post.findUniqueOrThrow({ where: { id: postId } })).ShortCode) expect(after.title).toBe("Hello agora, edited");
    expect(await prisma.forum_post_notification.count({ where: { post_id: postId, type: "useredit", status: "ToSend", receiver_id: replier.id } })).toBe(1);

    // The same text again changes nothing
    expect(ok(await gql(author.token, EDIT, { p: postId, t: "First post, edited" })).editForumPost.editCount).toBe(1);

    // A translation: kept apart, the post's own text stays, and nobody gets a mail about it (rox)
    // (without the edit's queued mails, so a new one wouldn't be folded into them)
    await prisma.forum_post_notification.deleteMany({ where: { post_id: postId, status: "ToSend" } });
    const queued = await prisma.forum_post_notification.count({ where: { post_id: postId } });
    const translated = ok(await gql(author.token, EDIT, { p: postId, t: "Premier message", l: "fr" })).editForumPost;
    expect(translated).toMatchObject({ message: "<p>First post, edited</p>", editCount: 2 });
    expect(await prisma.forum_post_translation.findFirst({ where: { object_id: postId, locale: "fr", field: "message" } })).toMatchObject({
      content: "<p>Premier message</p>",
    });
    expect(await prisma.forum_post_notification.count({ where: { post_id: postId } })).toBe(queued);
  });

  it("mails the queued notifications with threading headers, and pushes to followers", async () => {
    const threadId = threads[0]!;
    // the replier, who follows the thread now, replies again
    ok(await gql(replier.token, 'mutation($t:Int!) { replyToForumThread(threadId:$t, text:"Me again") { id } }', { t: threadId }));
    const posts = (await prisma.forum_post.findMany({ where: { threadid: threadId }, select: { id: true } })).map((p) => p.id);
    // older than the 5 minutes the job waits
    await prisma.forum_post_notification.updateMany({ where: { post_id: { in: posts } }, data: { created: new Date(Date.now() - 10 * 60_000) } });
    await mails();
    pushLog.splice(0);

    const result = await sendForumNotifications(prisma);
    const sent = (await mails()).filter((m) => m.template === "notifications");
    expect(result.sent).toBeGreaterThanOrEqual(2);
    const toAuthor = sent.filter((m) => m.to.name === "member-9");
    expect(toAuthor.length).toBeGreaterThanOrEqual(2);
    for (const m of toAuthor) {
      expect(m.from.address).toBe("forum@bewelcome.org");
      expect(m.headers?.["Message-ID"]).toMatch(/^<forum-notification-\d+@bewelcome\.org>$/);
    }
    expect(toAuthor.map((m) => m.subject)).toContain("Re: Hello agora, edited");
    expect(toAuthor.map((m) => m.subject)).toContainEqual(expect.stringMatching(/Hello agora, edited$/));
    // later mails of the thread refer to the earlier ones
    const last = toAuthor[toAuthor.length - 1]!;
    expect(last.headers?.["In-Reply-To"]).toBe(toAuthor[toAuthor.length - 2]!.headers?.["Message-ID"]);
    expect(last.headers?.["References"]).toContain(toAuthor[0]!.headers?.["Message-ID"]);

    const rows = await prisma.forum_post_notification.findMany({ where: { post_id: { in: posts } } });
    expect(rows.every((r) => r.status === "Sent" && r.message_id?.startsWith("forum-notification-"))).toBe(true);
    // followers hear about others' posts, never their own
    const pushes = pushLog.filter((p) => p.message.type === "forum");
    expect(pushes.every((p) => p.memberId === author.id || p.memberId === replier.id)).toBe(true);
    // nothing left to send
    expect((await sendForumNotifications(prisma)).sent).toBe(0);
  });

  it("locks old posts that got a reply against their author's edits", async () => {
    const thread = await prisma.forum_thread.findUniqueOrThrow({ where: { id: threads[0]! } });
    const postId = thread.first_postid!;
    await prisma.forum_post.update({ where: { id: postId }, data: { create_time: new Date(Date.now() - 60 * 60_000) } });
    // others' posts the job would lock too are put back afterwards
    const open = (await prisma.forum_post.findMany({ where: { OwnerCanStillEdit: "Yes", NOT: { threadid: { in: threads } } }, select: { id: true } })).map((p) => p.id);
    try {
      expect(await lockForumEdits(prisma)).toBeGreaterThanOrEqual(1);
    } finally {
      await prisma.forum_post.updateMany({ where: { id: { in: open } }, data: { OwnerCanStillEdit: "Yes" } });
    }
    expect((await prisma.forum_post.findUniqueOrThrow({ where: { id: postId } })).OwnerCanStillEdit).toBe("No");
    // the thread's last post stays open
    expect((await prisma.forum_post.findUniqueOrThrow({ where: { id: thread.last_postid! } })).OwnerCanStillEdit).toBe("Yes");
    expect(code(await gql(author.token, EDIT, { p: postId, t: "Too late" }))).toBe("FORBIDDEN");
  });

  it("sends nothing to a member who paused the thread, through its group either", async () => {
    const threadId = threads[0]!;
    const other = await prisma.member.findFirstOrThrow({
      where: { Status: "Active", id: { notIn: [author.id, replier.id] }, group_membership: { none: { group_id: 0 } } },
      select: { id: true },
    });
    // both are members of the agora's group with its mails on; the replier paused the thread (rox's mail link)
    const now = new Date();
    const memberships = await Promise.all(
      [replier.id, other.id].map((member_id) =>
        prisma.group_membership.create({
          data: { group_id: 0, member_id, status: "In", notifications_enabled: 1, welcome_notice_sent: 1, created: now, updated: now },
        }),
      ),
    );
    try {
      await prisma.members_threads_subscribed.updateMany({ where: { IdThread: threadId, IdSubscriber: replier.id }, data: { notificationsEnabled: 0 } });
      const reply = ok(await gql(author.token, 'mutation($t:Int!) { replyToForumThread(threadId:$t, text:"Anyone?") { id } }', { t: threadId }))
        .replyToForumThread;
      const queued = await prisma.forum_post_notification.findMany({ where: { post_id: reply.id } });
      expect(queued.map((n) => n.receiver_id)).not.toContain(replier.id);
      expect(queued).toContainEqual(expect.objectContaining({ receiver_id: other.id, subscription_table: "membersgroups" }));
    } finally {
      await prisma.group_membership.deleteMany({ where: { id: { in: memberships.map((m) => m.id) } } });
    }
  });
});
