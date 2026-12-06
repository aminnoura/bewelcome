/**
 * Nearby people and chat rooms against the seeded rox database, subscriptions included (read as
 * SSE from yoga.fetch). Skipped unless TEST_DATABASE=1. Positions are around 10°N 10°E, where no
 * seeded data lives; every row the tests make is removed again.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const enabled = process.env.TEST_DATABASE === "1";

describe.skipIf(!enabled)("nearby rooms", async () => {
  const { prisma } = await import("../src/db.ts");
  const { createApp } = await import("../src/app.ts");
  const { hub, roomTopic, memberTopic, NEARBY_TOPIC } = await import("../src/nearby/events.ts");
  const { cleanupNearby } = await import("../src/nearby/rooms.ts");
  const yoga = createApp(prisma);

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
    const body = (await (
      await yoga.fetch("http://test/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: `mutation { login(username:"${username}", password:"password") { token viewer { id } } }` }),
      })
    ).json()) as Result;
    return { token: body.data.login.token as string, id: body.data.login.viewer.id as number };
  }

  // ---- SSE: the events of one subscription, until it completes or is closed
  interface Stream {
    events: Result[];
    readonly completed: boolean;
    waitFor(pred: (events: Result[]) => boolean, ms?: number): Promise<void>;
    waitCompleted(ms?: number): Promise<void>;
    close(): Promise<void>;
  }
  const open: Stream[] = [];
  function sse(token: string, query: string): Stream {
    const events: Result[] = [];
    let completed = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const ready = (async () => {
      const res = await yoga.fetch("http://test/graphql", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream", authorization: `Bearer ${token}` },
        body: JSON.stringify({ query }),
      });
      reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let i: number;
          while ((i = buffer.indexOf("\n\n")) >= 0) {
            const lines = buffer.slice(0, i).split("\n");
            buffer = buffer.slice(i + 2);
            const event = lines.find((l) => l.startsWith("event:"))?.slice(6).trim();
            const data = lines.filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
            if (event === "next") events.push(JSON.parse(data));
            if (event === "complete") completed = true;
          }
        }
      } catch {
        // cancelled
      } finally {
        completed = true;
      }
    })();
    const until = async (cond: () => boolean, ms: number, what: string) => {
      const end = Date.now() + ms;
      while (!cond()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(events)}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    const stream: Stream = {
      events,
      get completed() {
        return completed;
      },
      waitFor: (pred, ms = 5000) => until(() => pred(events), ms, "events"),
      waitCompleted: (ms = 5000) => until(() => completed, ms, "the end of the stream"),
      async close() {
        await until(() => reader != null || completed, 5000, "the stream to open");
        await reader?.cancel().catch(() => {});
        await ready;
      },
    };
    open.push(stream);
    return stream;
  }
  /** Lets a subscription register before the change it should see. */
  const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

  const ROOM_EVENTS = `subscription { roomEvents { type roomId requestId member { id } message { id body } } }`;
  const MY_EVENTS = `subscription { myEvents { type roomId } }`;
  const NEARBY = `subscription { nearbyChanged { at } }`;

  let a: { token: string; id: number }; // member-5
  let b: { token: string; id: number }; // member-7
  let c: { token: string; id: number }; // member-8
  let far: { token: string; id: number }; // member-10
  let ids: number[] = [];

  const at = (who: { token: string }, lat: number, lng: number, visible = true) =>
    gql(who.token, `mutation($lat:Float!,$lng:Float!,$v:Boolean!){ updateNearbyPresence(lat:$lat,lng:$lng,visible:$v) }`, { lat, lng, v: visible }).then(ok);
  const createRoom = async (who: { token: string }, name = "Coffee by the river") =>
    ok(await gql(who.token, `mutation($n:String!){ createRoom(name:$n) { room { id } } }`, { n: name })).createRoom.room.id as number;
  const request = (who: { token: string }, roomId: number) => gql(who.token, `mutation($r:Int!){ requestToJoinRoom(roomId:$r) }`, { r: roomId });
  const respond = (who: { token: string }, requestId: number, accept: boolean) =>
    gql(who.token, `mutation($q:Int!,$a:Boolean!){ respondToRoomJoinRequest(requestId:$q, accept:$a) }`, { q: requestId, a: accept });
  const leave = (who: { token: string }) => gql(who.token, `mutation { leaveRoom }`);
  const requestOf = (memberId: number, roomId: number) =>
    prisma.api_room_request.findUnique({ where: { room_id_member_id: { room_id: roomId, member_id: memberId } } });
  const people = async (who: { token: string }, search?: string) =>
    ok(await gql(who.token, `query($s:String){ nearbyPeople(search:$s) { member { id } distanceKm } }`, { s: search ?? null })).nearbyPeople as {
      member: { id: number };
      distanceKm: number;
    }[];
  const rooms = async (who: { token: string }) =>
    ok(await gql(who.token, `{ nearbyRooms { id name members { id } memberCount viewerIsMember viewerRequestStatus distanceKm } }`)).nearbyRooms as any[];

  async function wipe() {
    await prisma.api_room.deleteMany({ where: { creator_id: { in: ids } } });
    await prisma.api_room_member.deleteMany({ where: { member_id: { in: ids } } });
    await prisma.api_room_request.deleteMany({ where: { member_id: { in: ids } } });
    await prisma.api_nearby_presence.deleteMany({ where: { member_id: { in: ids } } });
  }

  beforeAll(async () => {
    [a, b, c, far] = await Promise.all([login("member-5"), login("member-7"), login("member-8"), login("member-10")]);
    ids = [a.id, b.id, c.id, far.id];
  });
  beforeEach(async () => {
    await wipe();
    // a, b and c within ~2 km of each other; far 110 km north
    await at(a, 10.0, 10.0);
    await at(b, 10.01, 10.0);
    await at(c, 10.02, 10.0);
    await at(far, 11.0, 10.0);
  });
  afterEach(async () => {
    await Promise.all(open.splice(0).map((s) => s.close()));
  });
  afterAll(wipe);

  // ---------------------------------------------------------------- people

  it("lists visible members with a fresh position nearby, nearest first", async () => {
    const seen = await people(b);
    expect(seen.map((p) => p.member.id)).toEqual(expect.arrayContaining([a.id, c.id]));
    expect(seen.map((p) => p.member.id)).not.toContain(far.id);
    expect(seen.map((p) => p.member.id)).not.toContain(b.id);
    expect(seen.find((p) => p.member.id === a.id)!.distanceKm).toBeCloseTo(1.1, 1);

    await at(c, 10.02, 10.0, false); // hidden
    await prisma.api_nearby_presence.update({ where: { member_id: a.id }, data: { updated: new Date(Date.now() - 20 * 60_000) } }); // stale
    const after = (await people(b)).map((p) => p.member.id);
    expect(after).not.toContain(a.id);
    expect(after).not.toContain(c.id);
  });

  it("filters by username prefix", async () => {
    expect((await people(b, "member-5")).map((p) => p.member.id)).toEqual([a.id]);
    expect(await people(b, "member-5%")).toEqual([]);
  });

  it("asks for a position first", async () => {
    await prisma.api_nearby_presence.delete({ where: { member_id: b.id } });
    expect(code(await gql(b.token, `{ nearbyPeople { distanceKm } }`))).toBe("BAD_USER_INPUT");
  });

  it("hides a member in a room from People and shows them under the room until they leave", async () => {
    const roomId = await createRoom(a);
    expect((await people(b)).map((p) => p.member.id)).not.toContain(a.id);
    const [room] = (await rooms(b)).filter((r) => r.id === roomId);
    expect(room.members.map((m: { id: number }) => m.id)).toEqual([a.id]);
    expect(room).toMatchObject({ memberCount: 1, viewerIsMember: false, viewerRequestStatus: "NONE" });

    ok(await leave(a));
    expect((await people(b)).map((p) => p.member.id)).toContain(a.id);
    expect((await rooms(b)).map((r) => r.id)).not.toContain(roomId);
  });

  // ---------------------------------------------------------------- presence rules

  it("needs a fresh position, visible or not, to open or ask to join a room", async () => {
    await prisma.api_nearby_presence.update({ where: { member_id: a.id }, data: { updated: new Date(Date.now() - 20 * 60_000) } });
    expect(code(await gql(a.token, `mutation { createRoom(name:"Picnic") { room { id } } }`))).toBe("BAD_USER_INPUT");

    await at(a, 10.0, 10.0, false);
    const roomId = await createRoom(a, "Picnic");

    await prisma.api_nearby_presence.update({ where: { member_id: b.id }, data: { updated: new Date(Date.now() - 20 * 60_000) } });
    expect(code(await request(b, roomId))).toBe("BAD_USER_INPUT");
    await at(b, 10.01, 10.0, false);
    expect(ok(await request(b, roomId)).requestToJoinRoom).toBe(true);
  });

  it("takes room names of 2 to 80 characters", async () => {
    expect(code(await gql(a.token, `mutation { createRoom(name:"  x  ") { room { id } } }`))).toBe("BAD_USER_INPUT");
    expect(code(await gql(a.token, `mutation($n:String!){ createRoom(name:$n) { room { id } } }`, { n: "x".repeat(81) }))).toBe("BAD_USER_INPUT");
    const r = ok(await gql(a.token, `mutation { createRoom(name:"  ok  ") { room { name } } }`));
    expect(r.createRoom.room.name).toBe("ok");
  });

  it("refuses rooms too far away and a second room", async () => {
    const roomId = await createRoom(a);
    expect(code(await request(far, roomId))).toBe("BAD_USER_INPUT");
    expect(code(await gql(a.token, `mutation { createRoom(name:"Another") { room { id } } }`))).toBe("BAD_USER_INPUT");
  });

  // ---------------------------------------------------------------- requests

  it("lets any member of the room answer, and nobody else", async () => {
    const roomId = await createRoom(a);
    ok(await request(b, roomId));
    const rb = (await requestOf(b.id, roomId))!;
    expect(code(await respond(c, rb.id, true))).toBe("FORBIDDEN");
    ok(await respond(a, rb.id, true));
    expect((await prisma.api_room_member.findUnique({ where: { member_id: b.id } }))?.room_id).toBe(roomId);

    // b, who just joined, accepts c
    ok(await request(c, roomId));
    ok(await respond(b, (await requestOf(c.id, roomId))!.id, true));
    const mine = ok(await gql(c.token, `{ myRoom { room { id members { id } } requests { id } } }`)).myRoom;
    expect(mine.room.id).toBe(roomId);
    expect(mine.room.members.map((m: { id: number }) => m.id)).toEqual([a.id, b.id, c.id]);
  });

  it("keeps a declined member from asking the same room again", async () => {
    const roomId = await createRoom(a);
    ok(await request(b, roomId));
    ok(await respond(a, (await requestOf(b.id, roomId))!.id, false));
    expect(code(await request(b, roomId))).toBe("BAD_USER_INPUT");
    expect((await rooms(b)).find((r) => r.id === roomId).viewerRequestStatus).toBe("DECLINED");

    // cancelling withdraws open requests only: the declined one stays
    expect(ok(await gql(b.token, `mutation($r:Int!){ cancelRoomJoinRequest(roomId:$r) }`, { r: roomId })).cancelRoomJoinRequest).toBe(false);
    expect((await requestOf(b.id, roomId))?.status).toBe("DECLINED");

    // another room is fine
    const other = await createRoom(c, "Other room");
    expect(ok(await request(b, other)).requestToJoinRoom).toBe(true);
    ok(await gql(b.token, `mutation($r:Int!){ cancelRoomJoinRequest(roomId:$r) }`, { r: other }));
    expect(await requestOf(b.id, other)).toBeNull();
  });

  it("withdraws the other requests of a member who joins, and tells those rooms", async () => {
    const room1 = await createRoom(a, "Room one");
    const room2 = await createRoom(c, "Room two");
    ok(await request(b, room1));
    ok(await request(b, room2));
    const stale = (await requestOf(b.id, room1))!;
    const aEvents = sse(a.token, ROOM_EVENTS);
    await settle();

    ok(await respond(c, (await requestOf(b.id, room2))!.id, true));
    await aEvents.waitFor((e) => e.some((x) => x.data?.roomEvents.type === "REQUEST_REMOVED" && x.data.roomEvents.requestId === stale.id));
    expect(await requestOf(b.id, room1)).toBeNull();
    expect(code(await respond(a, stale.id, true))).toBe("BAD_USER_INPUT");
  });

  it("refuses to accept a member who is in another room already", async () => {
    const room1 = await createRoom(a, "Room one");
    await createRoom(b, "Room two");
    // a request left behind (as a race would leave it)
    const req = await prisma.api_room_request.create({ data: { room_id: room1, member_id: b.id, status: "PENDING", created: new Date() } });
    const r = await respond(a, req.id, true);
    expect(code(r)).toBe("BAD_USER_INPUT");
    expect(r.errors![0]!.message).toMatch(/another room/);
    expect(await requestOf(b.id, room1)).toBeNull();
  });

  // ---------------------------------------------------------------- leaving, closing

  it("closes the room when the last member leaves, and tells those still asking", async () => {
    const roomId = await createRoom(a);
    ok(await request(b, roomId));
    const bEvents = sse(b.token, MY_EVENTS);
    await settle();
    ok(await leave(a));
    await bEvents.waitFor((e) => e.some((x) => x.data?.myEvents.type === "ROOM_CLOSED" && x.data.myEvents.roomId === roomId));
    expect((await prisma.api_room.findUnique({ where: { id: roomId } }))?.closed).not.toBeNull();
    expect(await prisma.api_room_request.count({ where: { room_id: roomId } })).toBe(0);
  });

  it("tells the requester about accepts and declines", async () => {
    const roomId = await createRoom(a);
    const bEvents = sse(b.token, MY_EVENTS);
    await settle();
    ok(await request(b, roomId));
    ok(await respond(a, (await requestOf(b.id, roomId))!.id, false));
    await bEvents.waitFor((e) => e.some((x) => x.data?.myEvents.type === "REQUEST_DECLINED"));

    const other = await createRoom(c, "Other");
    ok(await request(b, other));
    ok(await respond(c, (await requestOf(b.id, other))!.id, true));
    await bEvents.waitFor((e) => e.some((x) => x.data?.myEvents.type === "REQUEST_ACCEPTED" && x.data.myEvents.roomId === other));
  });

  // ---------------------------------------------------------------- roomEvents

  it("streams the room's messages and requests to its members", async () => {
    const roomId = await createRoom(a);
    const aEvents = sse(a.token, ROOM_EVENTS);
    await settle();
    ok(await request(b, roomId));
    ok(await gql(a.token, `mutation { sendRoomMessage(body:"  hello  ") { id } }`));
    await aEvents.waitFor((e) => e.some((x) => x.data?.roomEvents.type === "MESSAGE"));
    const types = aEvents.events.map((x) => x.data?.roomEvents.type);
    expect(types).toEqual(["REQUEST_CREATED", "MESSAGE"]);
    expect(aEvents.events[1]!.data.roomEvents.message.body).toBe("hello");
  });

  it("ends roomEvents when the subscriber leaves, and leaves no listener behind", async () => {
    const roomId = await createRoom(a);
    ok(await request(b, roomId));
    ok(await respond(a, (await requestOf(b.id, roomId))!.id, true));
    const aEvents = sse(a.token, ROOM_EVENTS);
    const bEvents = sse(b.token, ROOM_EVENTS);
    await settle();
    expect(hub.listenerCount(roomTopic(roomId))).toBe(2);

    ok(await leave(b));
    await bEvents.waitCompleted();
    expect(bEvents.events.map((x) => x.data?.roomEvents.type)).toEqual(["MEMBER_LEFT"]);
    await aEvents.waitFor((e) => e.some((x) => x.data?.roomEvents.type === "MEMBER_LEFT" && x.data.roomEvents.member.id === b.id));
    expect(aEvents.completed).toBe(false);

    // messages after leaving don't reach b
    ok(await gql(a.token, `mutation { sendRoomMessage(body:"still here?") { id } }`));
    await aEvents.waitFor((e) => e.some((x) => x.data?.roomEvents.type === "MESSAGE"));
    expect(bEvents.events).toHaveLength(1);
    expect(hub.listenerCount(roomTopic(roomId))).toBe(1);
  });

  it("ends roomEvents when the room closes", async () => {
    const roomId = await createRoom(a);
    const aEvents = sse(a.token, ROOM_EVENTS);
    await settle();
    hub.emit(roomTopic(roomId), { type: "CLOSED", roomId });
    await aEvents.waitCompleted();
    expect(hub.listenerCount(roomTopic(roomId))).toBe(0);
  });

  it("refuses roomEvents outside a room", async () => {
    const s = sse(b.token, ROOM_EVENTS);
    await s.waitCompleted();
    expect(s.events[0]?.errors?.[0]?.extensions?.code).toBe("BAD_USER_INPUT");
  });

  it("frees the listener when a client goes away", async () => {
    const s = sse(b.token, MY_EVENTS);
    await settle();
    expect(hub.listenerCount(memberTopic(b.id))).toBe(1);
    await s.close();
    await settle();
    expect(hub.listenerCount(memberTopic(b.id))).toBe(0);
  });

  // ---------------------------------------------------------------- roomMessages

  it("pages messages backwards in the same order as myRoom", async () => {
    await createRoom(a);
    const sent: number[] = [];
    for (let i = 1; i <= 5; i++) sent.push(ok(await gql(a.token, `mutation($b:String!){ sendRoomMessage(body:$b) { id } }`, { b: `m${i}` })).sendRoomMessage.id);

    const mine = ok(await gql(a.token, `{ myRoom { messages { id } } }`)).myRoom;
    expect(mine.messages.map((m: { id: number }) => m.id)).toEqual(sent);

    const page = (before: number | null, take: number) =>
      gql(a.token, `query($b:Int,$t:Int){ roomMessages(before:$b, take:$t) { messages { id body } hasMore } }`, { b: before, t: take }).then(ok);
    expect((await page(null, 2)).roomMessages).toEqual({ messages: [{ id: sent[3], body: "m4" }, { id: sent[4], body: "m5" }], hasMore: true });
    expect((await page(sent[3]!, 2)).roomMessages.messages.map((m: { id: number }) => m.id)).toEqual([sent[1], sent[2]]);
    expect((await page(sent[1]!, 2)).roomMessages).toEqual({ messages: [{ id: sent[0], body: "m1" }], hasMore: false });
    expect((await page(null, 0)).roomMessages.messages).toHaveLength(1);
    expect((await page(null, 500)).roomMessages.messages).toHaveLength(5);

    expect(code(await gql(b.token, `{ roomMessages { hasMore } }`))).toBe("BAD_USER_INPUT");
  });

  // ---------------------------------------------------------------- nearbyChanged

  it("signals changes near the subscriber, following them as they move", async () => {
    const cEvents = sse(c.token, NEARBY);
    await settle();
    await createRoom(a);
    await cEvents.waitFor((e) => e.length >= 1);

    // c moves 110 km away (that move itself is a change where c now is)
    await at(c, 11.0, 10.2);
    await cEvents.waitFor((e) => e.length >= 2);
    const count = cEvents.events.length;
    // a change at c's old place no longer reaches c
    await at(b, 10.01, 10.0, false);
    await settle(1800);
    expect(cEvents.events).toHaveLength(count);
    // one near c's new place does
    await at(far, 11.0, 10.0, false);
    await cEvents.waitFor((e) => e.length > count);
  });

  // ---------------------------------------------------------------- clean-up

  it("takes inactive members out and closes their rooms, with the same events as leaving", async () => {
    const roomId = await createRoom(a);
    ok(await request(b, roomId));
    ok(await respond(a, (await requestOf(b.id, roomId))!.id, true));
    ok(await request(c, roomId));

    const aEvents = sse(a.token, ROOM_EVENTS);
    const bEvents = sse(b.token, ROOM_EVENTS);
    const cEvents = sse(c.token, MY_EVENTS);
    const farAway = sse(far.token, NEARBY); // 110 km: too far to hear
    await settle();
    const nearbyListeners = hub.listenerCount(NEARBY_TOPIC);
    expect(nearbyListeners).toBeGreaterThanOrEqual(1);
    const cNearby = sse(c.token, NEARBY);
    await settle();

    // b's app went away 3 hours ago
    await prisma.api_nearby_presence.update({ where: { member_id: b.id }, data: { updated: new Date(Date.now() - 3 * 3_600_000) } });
    const first = await cleanupNearby(prisma);
    expect(first.evicted).toBe(1);
    await bEvents.waitCompleted();
    expect(bEvents.events.map((x) => x.data?.roomEvents.type)).toEqual(["MEMBER_LEFT"]);
    await aEvents.waitFor((e) => e.some((x) => x.data?.roomEvents.type === "MEMBER_LEFT" && x.data.roomEvents.member.id === b.id));
    await cNearby.waitFor((e) => e.length >= 1);

    // then a's
    await prisma.api_nearby_presence.update({ where: { member_id: a.id }, data: { updated: new Date(Date.now() - 3 * 3_600_000) } });
    const second = await cleanupNearby(prisma);
    expect(second).toMatchObject({ evicted: 1 });
    await aEvents.waitCompleted();
    await cEvents.waitFor((e) => e.some((x) => x.data?.myEvents.type === "ROOM_CLOSED" && x.data.myEvents.roomId === roomId));
    expect((await prisma.api_room.findUnique({ where: { id: roomId } }))?.closed).not.toBeNull();
    expect(await prisma.api_room_request.count({ where: { room_id: roomId } })).toBe(0);
    await settle(1500);
    expect(farAway.events).toHaveLength(0);
  });
});
