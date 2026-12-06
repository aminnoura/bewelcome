/**
 * The member actions against the seeded rox development database. Skipped unless
 * TEST_DATABASE=1. Every row they create is removed again, and changed rows restored.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const enabled = process.env.TEST_DATABASE === "1";

describe.skipIf(!enabled)("member actions", async () => {
  const { prisma } = await import("../src/db.ts");
  const { createApp } = await import("../src/app.ts");
  const { MemoryMailer, setMailer } = await import("../src/mail/transport.ts");
  const { settleMail } = await import("../src/mail/notifications.ts");
  const yoga = createApp(prisma);
  const outbox = new MemoryMailer();
  setMailer(outbox);
  /** The mails sent since the last call, once they're all out. */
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

  let guest: { token: string; id: number }; // member-3
  let host: { token: string; id: number }; // member-6
  let stranger: { token: string; id: number }; // member-9
  const createdMessages: number[] = [];
  const createdSubjects = new Set<number>();
  const createdRequests = new Set<number>();

  beforeAll(async () => {
    [guest, host, stranger] = await Promise.all([login("member-3"), login("member-6"), login("member-9")]);
    await mails();
  });

  afterAll(async () => {
    const messages = await prisma.message.findMany({ where: { id: { in: createdMessages } } });
    for (const m of messages) {
      if (m.subject_id) createdSubjects.add(m.subject_id);
      if (m.request_id) createdRequests.add(m.request_id);
    }
    for (const id of [...createdMessages].sort((a, b) => b - a)) await prisma.message.deleteMany({ where: { id } });
    await prisma.request.deleteMany({ where: { id: { in: [...createdRequests] } } });
    await prisma.subject.deleteMany({ where: { id: { in: [...createdSubjects] } } });
    await prisma.$disconnect();
  });

  const track = (message: { id: number }) => {
    createdMessages.push(message.id);
    return message.id;
  };

  it("sends a message, shows it in the receiver's inbox, marks it read and takes a reply", async () => {
    const sent = ok(
      await gql(guest.token, 'mutation($to:Int!){ sendMessage(toMemberId:$to, subject:"Hello", body:"Hi <b>there</b>\\nsecond line") { id message status folder senderId receiverId } }', {
        to: host.id,
      }),
    ).sendMessage;
    const firstId = track(sent);
    expect(sent).toMatchObject({ status: "Sent", folder: "Normal", senderId: guest.id, receiverId: host.id });
    expect(sent.message).toBe("<p>Hi &lt;b&gt;there&lt;/b&gt;<br>second line</p>");
    const [notice, ...more] = await mails();
    expect(more).toEqual([]);
    expect(notice).toMatchObject({
      template: "message",
      from: { address: "message@bewelcome.org", name: "member-3 [BeWelcome]" },
      to: { name: "member-6" },
      subject: "Hello",
    });
    expect(notice!.html).toContain("New message from member-3");
    expect(notice!.html).toContain("<p>Hi &lt;b&gt;there&lt;/b&gt;<br>second line</p>");
    expect(notice!.html).toContain(`/conversation/${firstId}/reply`);
    expect(notice!.text).toContain("New message from member-3");

    const inbox = ok(await gql(host.token, "{ myUnreadMessageCount myConversations(unreadOnly: true) { id unreadCount otherMember { username } lastMessage { id } } }"));
    // The conversation keeps the id of its first message
    const conv = inbox.myConversations.find((c: { id: number }) => c.id === firstId);
    expect(conv).toMatchObject({ unreadCount: 1, otherMember: { username: "member-3" } });
    expect(inbox.myUnreadMessageCount).toBeGreaterThan(0);

    expect(ok(await gql(host.token, "mutation($id:Int!){ markConversationRead(messageId:$id) }", { id: firstId })).markConversationRead).toBe(1);

    const reply = ok(await gql(host.token, 'mutation($id:Int!){ replyToConversation(messageId:$id, body:"Welcome!") { id parentId initiatorId receiverId } }', { id: firstId })).replyToConversation;
    track(reply);
    expect(reply).toMatchObject({ parentId: firstId, initiatorId: guest.id, receiverId: guest.id });
    expect((await mails()).map((m) => [m.template, m.to.name, m.subject])).toEqual([["message", "member-3", "Re: Hello"]]);

    const thread = ok(await gql(guest.token, "query($id:Int!){ conversation(messageId:$id) { id messageCount unreadCount lastMessage { id } messages { id } } }", { id: reply.id })).conversation;
    expect(thread.id).toBe(firstId);
    expect(thread.lastMessage.id).toBe(reply.id);
    expect(thread.messageCount).toBe(2);
    expect(thread.unreadCount).toBe(1);
    expect(thread.messages.map((m: { id: number }) => m.id)).toEqual([firstId, reply.id]);

    const intruder = await gql(stranger.token, 'mutation($id:Int!){ replyToConversation(messageId:$id, body:"me too") { id } }', { id: firstId });
    expect(code(intruder)).toBe("BAD_USER_INPUT");
  });

  it("refuses empty messages and writing to yourself", async () => {
    expect(code(await gql(guest.token, 'mutation($to:Int!){ sendMessage(toMemberId:$to, subject:"x", body:"   ") { id } }', { to: host.id }))).toBe("BAD_USER_INPUT");
    expect(code(await gql(guest.token, 'mutation($to:Int!){ sendMessage(toMemberId:$to, subject:"x", body:"hi") { id } }', { to: guest.id }))).toBe("BAD_USER_INPUT");
  });

  it("runs a hosting request: host accepts, guest cancels, then it's closed", async () => {
    const arrival = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const departure = new Date(Date.now() + 9 * 86_400_000).toISOString();
    const request = ok(
      await gql(
        guest.token,
        'mutation($host:Int!,$a:DateTime!,$d:DateTime){ sendHostingRequest(hostId:$host, arrival:$a, departure:$d, numberOfTravellers:2, flexible:true, subject:"Couch?", body:"Could I stay?") { id request { id status numberOfTravellers flexible } } }',
        { host: host.id, a: arrival, d: departure },
      ),
    ).sendHostingRequest;
    const requestMessageId = track(request);
    expect(request.request).toMatchObject({ status: 0, numberOfTravellers: 2, flexible: 1 });
    const [requestMail] = await mails();
    expect(requestMail).toMatchObject({ template: "request", to: { name: "member-6" }, subject: "Couch?" });
    expect(requestMail!.html).toContain("member-3 would like to stay with you");
    expect(requestMail!.html).toContain("2 nights");
    expect(requestMail!.html).toContain("2 people");
    expect(requestMail!.html).toContain("Could I stay?");

    const conv = ok(await gql(host.token, "query($id:Int!){ conversation(messageId:$id) { isHostingRequest iAskedForHosting hostingRequest { status } } }", { id: requestMessageId })).conversation;
    expect(conv).toEqual({ isHostingRequest: true, iAskedForHosting: false, hostingRequest: { status: 0 } });

    // Only the host answers; only the guest cancels.
    expect(code(await gql(guest.token, "mutation($id:Int!){ respondToHostingRequest(messageId:$id, action: ACCEPT) { id } }", { id: requestMessageId }))).toBe("FORBIDDEN");
    expect(code(await gql(host.token, "mutation($id:Int!){ respondToHostingRequest(messageId:$id, action: CANCEL) { id } }", { id: requestMessageId }))).toBe("FORBIDDEN");

    const accepted = ok(await gql(host.token, 'mutation($id:Int!){ respondToHostingRequest(messageId:$id, action: ACCEPT, body:"Sure!") { id request { status } } }', { id: requestMessageId })).respondToHostingRequest;
    track(accepted);
    expect(accepted.request.status).toBe(8);

    // A plain reply stays on the request (rox copies the parent's request).
    const plain = ok(await gql(guest.token, 'mutation($id:Int!){ replyToConversation(messageId:$id, body:"Thanks") { id requestId } }', { id: requestMessageId })).replyToConversation;
    track(plain);
    expect(plain.requestId).toBe(request.request.id);
    expect((await mails()).map((m) => [m.template, m.to.name, m.subject])).toEqual([
      ["reply_from_host", "member-3", "Re: Couch? (accepted)"],
      ["message", "member-6", "Re: Couch?"],
    ]);

    const cancelled = ok(await gql(guest.token, "mutation($id:Int!){ respondToHostingRequest(messageId:$id, action: CANCEL) { id request { status } } }", { id: requestMessageId })).respondToHostingRequest;
    track(cancelled);
    expect(cancelled.request.status).toBe(1);
    expect((await mails()).map((m) => [m.template, m.to.name, m.subject])).toEqual([
      ["reply_from_guest", "member-6", "Re: Couch? (cancelled)"],
    ]);

    expect(code(await gql(host.token, "mutation($id:Int!){ respondToHostingRequest(messageId:$id, action: ACCEPT) { id } }", { id: requestMessageId }))).toBe("BAD_USER_INPUT");
  });

  it("holds back new conversations with blocked words, without a notification", async () => {
    const sent = ok(
      await gql(guest.token, 'mutation($to:Int!){ sendMessage(toMemberId:$to, subject:"Hi", body:"write me at ｓｕｐｐｏｒｔ\u200b desk") { id status folder message } }', {
        to: host.id,
      }),
    ).sendMessage;
    track(sent);
    expect(sent).toMatchObject({ status: "ToCheck", folder: "Spam" });
    expect(sent.message).toContain("<p>Potential spam. Please report if necessary.</p>");
    expect((await prisma.message.findUniqueOrThrow({ where: { id: sent.id } })).spam_info).toBe("SpamBlkWord");
    expect(await mails()).toEqual([]);
    // The receiver doesn't see it
    const inbox = ok(await gql(host.token, "{ myConversations(take: 100) { id } }"));
    expect(inbox.myConversations.map((c: { id: number }) => c.id)).not.toContain(sent.id);
  });

  it("refuses requests to members who don't host and with past dates", async () => {
    const past = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const future = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const q = 'mutation($host:Int!,$a:DateTime!){ sendHostingRequest(hostId:$host, arrival:$a, numberOfTravellers:1, subject:"s", body:"b") { id } }';
    // member-3 has Accommodation "no" in the seed data
    expect(code(await gql(host.token, q, { host: guest.id, a: future }))).toBe("FORBIDDEN");
    expect(code(await gql(guest.token, q, { host: host.id, a: past }))).toBe("BAD_USER_INPUT");
  });

  it("answers and leaves an activity", async () => {
    const activity = await prisma.activity.findFirst({ where: { status: 0, ends: { gt: new Date() } } });
    if (!activity) return;
    const before = await prisma.activity_attendee.findFirst({ where: { activity_id: activity.id, attendee_id: stranger.id } });
    try {
      ok(await gql(stranger.token, 'mutation($id:Int!){ answerActivity(activityId:$id, answer: MAYBE, comment:"maybe") { id } }', { id: activity.id }));
      const row = await prisma.activity_attendee.findFirst({ where: { activity_id: activity.id, attendee_id: stranger.id } });
      expect(row).toMatchObject({ status: 2, comment: "maybe" });
      if (!before?.organizer) {
        expect(ok(await gql(stranger.token, "mutation($id:Int!){ leaveActivity(activityId:$id) }", { id: activity.id })).leaveActivity).toBe(true);
        expect(await prisma.activity_attendee.findFirst({ where: { activity_id: activity.id, attendee_id: stranger.id } })).toBeNull();
      }
    } finally {
      await prisma.activity_attendee.deleteMany({ where: { activity_id: activity.id, attendee_id: stranger.id } });
      if (before) await prisma.activity_attendee.create({ data: { ...before } });
    }
  });

  it("joins a public group straight away and applies to the others", async () => {
    const before = await prisma.group_membership.findMany({ where: { member_id: stranger.id } });
    const publicGroup = await prisma.group.findFirst({ where: { type: "Public", NOT: { group_membership: { some: { member_id: stranger.id } } } } });
    const closedGroup = await prisma.group.findFirst({ where: { type: "NeedAcceptance", NOT: { group_membership: { some: { member_id: stranger.id } } } } });
    try {
      if (publicGroup) {
        const m = ok(await gql(stranger.token, "mutation($id:Int!){ joinGroup(groupId:$id) { status } }", { id: publicGroup.id })).joinGroup;
        expect(m.status).toBe("In");
        expect(ok(await gql(stranger.token, "mutation($id:Int!){ leaveGroup(groupId:$id) }", { id: publicGroup.id })).leaveGroup).toBe(true);
      }
      if (closedGroup) {
        const m = ok(await gql(stranger.token, 'mutation($id:Int!){ joinGroup(groupId:$id, reason:"I like it") { status comment } }', { id: closedGroup.id })).joinGroup;
        expect(m).toEqual({ status: "WantToBeIn", comment: "I like it" });
        const admins = await prisma.privilegescopes.count({
          where: { IdType: String(closedGroup.id), privileges: { controller: "GroupsController" }, roles: { name: "GroupOwner" } },
        });
        const sent = await mails();
        expect(sent.length).toBeLessThanOrEqual(admins);
        for (const mail of sent) {
          expect(mail).toMatchObject({ template: "group/wantin", from: { address: "group@bewelcome.org", name: "BeWelcome - member-9" } });
          expect(mail.subject).toBe(`[${closedGroup.name}]: member-9 wants to join`);
          expect(mail.html).toContain("I like it");
        }
      }
    } finally {
      await prisma.group_membership.deleteMany({ where: { member_id: stranger.id, id: { notIn: before.map((b) => b.id) } } });
    }
  });

  it("hides a group that isn't approved, and lets nobody join it", async () => {
    const group = await prisma.group.findFirst({
      where: { type: "Public", approved: 1, id: { not: 0 }, NOT: { group_membership: { some: { member_id: stranger.id } } } },
    });
    if (!group) return;
    // rox's IN_DISCUSSION: waiting for the group admin team
    await prisma.group.update({ where: { id: group.id }, data: { approved: 3 } });
    try {
      expect(ok(await gql(stranger.token, "query($id:Int!){ group(id:$id) { id } }", { id: group.id })).group).toBeNull();
      const list = ok(await gql(stranger.token, "{ groupList(take: 100) { id } }")).groupList.map((g: { id: number }) => g.id);
      expect(list).not.toContain(group.id);
      expect(code(await gql(stranger.token, "mutation($id:Int!){ joinGroup(groupId:$id) { status } }", { id: group.id }))).toBe("BAD_USER_INPUT");
      expect(await prisma.group_membership.count({ where: { group_id: group.id, member_id: stranger.id } })).toBe(0);
    } finally {
      await prisma.group.update({ where: { id: group.id }, data: { approved: group.approved } });
      await prisma.group_membership.deleteMany({ where: { group_id: group.id, member_id: stranger.id } });
    }
  });

  it("updates the viewer's own hosting settings", async () => {
    const before = await prisma.member.findUniqueOrThrow({ where: { id: stranger.id } });
    try {
      const m = ok(await gql(stranger.token, "mutation { updateMyHosting(accommodation: NO, maxGuests: 4) { accommodation maxGuests } }")).updateMyHosting;
      expect(m).toEqual({ accommodation: "no", maxGuests: 4 });
      expect(code(await gql(stranger.token, "mutation { updateMyHosting(maxGuests: -1) { id } }"))).toBe("BAD_USER_INPUT");
    } finally {
      await prisma.member.update({
        where: { id: stranger.id },
        data: { Accommodation: before.Accommodation, MaxGuests: before.MaxGuests, updated: before.updated },
      });
    }
  });
});
