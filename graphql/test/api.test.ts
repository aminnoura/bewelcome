/**
 * End-to-end tests against the seeded rox development database (backend/ docker compose,
 * test users with password "password"). Skipped unless TEST_DATABASE=1.
 * Every row they create is deleted again.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const enabled = process.env.TEST_DATABASE === "1";

describe.skipIf(!enabled)("GraphQL API on the rox database", async () => {
  const { prisma } = await import("../src/db.ts");
  const { createApp } = await import("../src/app.ts");
  const yoga = createApp(prisma);

  async function gql(query: string, variables: Record<string, unknown> = {}, token?: string) {
    const res = await yoga.fetch("http://test/graphql", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    return (await res.json()) as { data?: any; errors?: { message: string; extensions?: { code?: string } }[] };
  }

  async function login(username: string) {
    const r = await gql("mutation($u:String!){ login(username:$u, password:\"password\"){ token viewer { id isAdmin } } }", {
      u: username,
    });
    if (!r.data) throw new Error(JSON.stringify(r.errors));
    return r.data.login as { token: string; viewer: { id: number; isAdmin: boolean } };
  }

  let member: { token: string; viewer: { id: number } };
  let admin: { token: string };
  beforeAll(async () => {
    member = await login("member-3");
    admin = await login("bwadmin");
  });
  afterAll(() => prisma.$disconnect());

  it("requires a token", async () => {
    const r = await gql("{ memberList { id } }");
    expect(r.errors?.[0]?.extensions?.code).toBe("UNAUTHENTICATED");
  });

  it("rejects a wrong password", async () => {
    const r = await gql('mutation { login(username:"member-6", password:"wrong") { token } }');
    expect(r.errors?.[0]?.extensions?.code).toBe("INVALID_CREDENTIALS");
  });

  it("shows members their own email but not other members'", async () => {
    const r = await gql("{ me { member { email } } memberList(take: 50) { id email } }", {}, member.token);
    expect(r.data.me.member.email).toMatch(/@/);
    const others = r.data.memberList.filter((m: { id: number }) => m.id !== member.viewer.id);
    expect(others.length).toBeGreaterThan(0);
    expect(others.every((m: { email: string | null }) => m.email === null)).toBe(true);
  });

  it("only returns the member's own messages, at the root and through relations", async () => {
    const own = await prisma.message.count({
      where: { OR: [{ sender_id: member.viewer.id }, { receiver_id: member.viewer.id }] },
    });
    const r = await gql("{ messageCount messageList(take: 100) { senderId receiverId } }", {}, member.token);
    expect(r.data.messageCount).toBe(own);
    for (const m of r.data.messageList) expect([m.senderId, m.receiverId]).toContain(member.viewer.id);

    const stranger = await prisma.message.findFirst({
      where: { NOT: { OR: [{ sender_id: member.viewer.id }, { receiver_id: member.viewer.id }] } },
    });
    if (stranger) {
      const via = await gql(
        "query($id:Int!){ member(id:$id) { messageListBySender(take: 100) { receiverId senderId } } }",
        { id: stranger.sender_id },
        member.token,
      );
      for (const m of via.data.member?.messageListBySender ?? []) expect([m.senderId, m.receiverId]).toContain(member.viewer.id);
    }
  });

  it("keeps admin tables and private filters to admins", async () => {
    expect((await gql("{ logsList { id } }", {}, member.token)).errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
    expect((await gql('{ memberList(where:{email:{contains:"@"}}) { id } }', {}, member.token)).errors?.[0]?.extensions?.code).toBe(
      "FORBIDDEN",
    );
    expect((await gql("{ logsCount }", {}, admin.token)).data.logsCount).toBeTypeOf("number");
  });

  it("keeps the write mutations to admins", async () => {
    const r = await gql('mutation { createFaq(data:{ qandA:"x", active:"Active", sortOrder:1, created:"2026-01-01T00:00:00Z" }) { id } }', {}, member.token);
    expect(r.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
  });

  it("lets admins create, update and delete rows", async () => {
    const created = await gql(
      'mutation { createFaq(data:{ qandA:"api-test", active:"Active", sortOrder:1, created:"2026-01-01T00:00:00Z" }) { id } }',
      {},
      admin.token,
    );
    const id = created.data.createFaq.id as number;
    try {
      const updated = await gql("mutation($id:Int!){ updateFaq(id:$id, data:{ sortOrder: 2 }) { sortOrder } }", { id }, admin.token);
      expect(updated.data.updateFaq.sortOrder).toBe(2);
    } finally {
      const deleted = await gql("mutation($id:Int!){ deleteFaq(id:$id) { id } }", { id }, admin.token);
      expect(deleted.data.deleteFaq.id).toBe(id);
    }
    expect(await prisma.faq.findUnique({ where: { id } })).toBeNull();
  });

  it("reports constraint violations as bad input", async () => {
    const r = await gql(
      'mutation { createActivityAttendee(data:{ organizer:0, status:0, comment:"", activityId: 999999999, attendeeId: 1 }) { id } }',
      {},
      admin.token,
    );
    expect(r.errors?.[0]?.extensions?.code).toBe("BAD_USER_INPUT");
  });

  it("caps page sizes", async () => {
    const r = await gql("{ memberList(take: 1000) { id } }", {}, member.token);
    expect(r.errors?.[0]?.extensions?.code).toBe("BAD_USER_INPUT");
  });
});
