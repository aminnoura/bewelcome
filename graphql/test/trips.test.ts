/**
 * Trips against the seeded rox database. Skipped unless TEST_DATABASE=1. Trips, legs and
 * preferences it creates are removed again.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const enabled = process.env.TEST_DATABASE === "1";

describe.skipIf(!enabled)("trips", async () => {
  const { prisma } = await import("../src/db.ts");
  const { createApp } = await import("../src/app.ts");
  const { MemoryMailer, setMailer } = await import("../src/mail/transport.ts");
  const { settleMail } = await import("../src/mail/notifications.ts");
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

  let traveller: { token: string; id: number }; // member-9
  let host: { token: string; id: number }; // member-6
  let hostPlace = 0;
  let hostBefore: { MaxGuests: number; Status: string };
  const trips: number[] = [];
  const addedPrefs: number[] = [];

  const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10) + "T00:00:00Z";

  beforeAll(async () => {
    [traveller, host] = await Promise.all([login("member-9"), login("member-6")]);
    const address = await prisma.address.findFirstOrThrow({ where: { member_id: host.id, active: 1, location: { not: null } } });
    hostPlace = address.location!;
    hostBefore = await prisma.member.findUniqueOrThrow({ where: { id: host.id }, select: { MaxGuests: true, Status: true } });
    await prisma.member.update({ where: { id: host.id }, data: { MaxGuests: 5 } });
    // The host wants to hear about trips right away
    const pref = await prisma.preferences.findFirstOrThrow({ where: { codeName: "TripsNotifications" } });
    const existing = await prisma.memberspreferences.findMany({ where: { IdMember: host.id, IdPreference: pref.id } });
    await prisma.memberspreferences.updateMany({ where: { id: { in: existing.map((e) => e.id) } }, data: { IdPreference: pref.id } });
    if (existing.length === 0) {
      const created = await prisma.memberspreferences.create({
        data: { IdMember: host.id, IdPreference: pref.id, Value: "Immediately", created: new Date(), updated: new Date() },
      });
      addedPrefs.push(created.id);
    } else {
      // remember and restore their values
      for (const e of existing) {
        await prisma.memberspreferences.update({ where: { id: e.id }, data: { Value: "Immediately" } });
      }
      afterAll(async () => {
        for (const e of existing) await prisma.memberspreferences.update({ where: { id: e.id }, data: { Value: e.Value } });
      });
    }
    await mails();
  });

  afterAll(async () => {
    const legs = await prisma.leg.findMany({ where: { trip_id: { in: trips } }, select: { id: true } });
    await prisma.member_leg_notification_sent.deleteMany({ where: { leg_id: { in: legs.map((l) => l.id) } } });
    await prisma.member_leg_hidden.deleteMany({ where: { leg_id: { in: legs.map((l) => l.id) } } });
    await prisma.leg.deleteMany({ where: { trip_id: { in: trips } } });
    await prisma.trip.deleteMany({ where: { id: { in: trips } } });
    await prisma.memberspreferences.deleteMany({ where: { id: { in: addedPrefs } } });
    await prisma.member.update({ where: { id: host.id }, data: { MaxGuests: hostBefore.MaxGuests } });
    await prisma.$disconnect();
  });

  const CREATE = "mutation($t:TripInput!) { addMyTrip(trip:$t) { id summary countOfTravellers invitationRadius additionalInfo legList { id arrival options locationId } } }";

  it("creates a trip, mails the nearby host once, and shows it to others", async () => {
    const trip = ok(
      await gql(traveller.token, CREATE, {
        t: {
          summary: "Test trip",
          description: "Two stops",
          countOfTravellers: 2,
          invitationRadius: 50,
          additionalInfo: "COUPLE",
          legs: [
            { geonameId: hostPlace, arrival: inDays(20), departure: inDays(23), options: ["LOOKING_FOR_HOSTS", "MEET_LOCALS"] },
            { geonameId: hostPlace, arrival: inDays(10), departure: inDays(12), options: ["MEET_LOCALS"] },
          ],
        },
      }),
    ).addMyTrip;
    trips.push(trip.id);
    expect(trip).toMatchObject({ summary: "Test trip", countOfTravellers: 2, invitationRadius: 50, additionalInfo: "couple" });
    // Stored in arrival order, options as rox's set
    expect(trip.legList.map((l: { options: string }) => l.options).sort()).toEqual(["MeetLocals", "MeetLocals,LookingForHosts"]);

    const sent = await mails();
    expect(sent.length).toBe(2); // one per leg
    expect(sent[0]).toMatchObject({ template: "trip.notification.new", to: { name: "member-6" }, subject: "member-9 added a trip in your area." });
    expect(await prisma.member_leg_notification_sent.count({ where: { member_id: host.id, leg: { trip_id: trip.id } } })).toBe(2);

    const seen = ok(await gql(host.token, "query($id:Int!) { trip(id:$id) { id } }", { id: trip.id }));
    expect(seen.trip.id).toBe(trip.id);

    // Saving again doesn't mail about the same legs twice
    const legs = trip.legList as { id: number; arrival: string }[];
    const kept = legs.find((l) => l.arrival.startsWith(inDays(10).slice(0, 10)))!;
    const updated = ok(
      await gql(traveller.token, "mutation($id:Int!,$t:TripInput!) { updateMyTrip(tripId:$id, trip:$t) { id summary legList { id } } }", {
        id: trip.id,
        t: {
          summary: "Test trip, shorter",
          description: "One stop",
          legs: [{ id: kept.id, geonameId: hostPlace, arrival: inDays(10), departure: inDays(14), options: ["MEET_LOCALS"] }],
        },
      }),
    ).updateMyTrip;
    expect(updated.legList).toEqual([{ id: kept.id }]);
    expect(await mails()).toEqual([]);

    // Others can't change it; the host can hide the leg from their visitors list
    expect(code(await gql(host.token, "mutation($id:Int!) { removeMyTrip(tripId:$id) }", { id: trip.id }))).toBe("FORBIDDEN");
    expect(ok(await gql(host.token, "mutation($id:Int!) { hideTripLeg(legId:$id) }", { id: kept.id })).hideTripLeg).toBe(true);

    expect(ok(await gql(traveller.token, "mutation($id:Int!) { removeMyTrip(tripId:$id) }", { id: trip.id })).removeMyTrip).toBe(true);
    expect(ok(await gql(host.token, "query($id:Int!) { trip(id:$id) { id } }", { id: trip.id })).trip).toBeNull();
    expect(ok(await gql(traveller.token, "query($id:Int!) { trip(id:$id) { id } }", { id: trip.id })).trip).toBeNull();
  });

  it("keeps private trips to their creator and refuses bad legs", async () => {
    const trip = ok(
      await gql(traveller.token, CREATE, {
        t: { summary: "Secret", description: "Private", legs: [{ geonameId: hostPlace, arrival: inDays(5), departure: inDays(6), options: ["PRIVATE"] }] },
      }),
    ).addMyTrip;
    trips.push(trip.id);
    expect(await mails()).toEqual([]);
    expect(ok(await gql(host.token, "query($id:Int!) { trip(id:$id) { id } }", { id: trip.id })).trip).toBeNull();
    expect(ok(await gql(traveller.token, "query($id:Int!) { trip(id:$id) { id } }", { id: trip.id })).trip.id).toBe(trip.id);

    const leg = (a: number, d: number, options = ["MEET_LOCALS"]) => ({ geonameId: hostPlace, arrival: inDays(a), departure: inDays(d), options });
    const bad = async (legs: unknown[]) => code(await gql(traveller.token, CREATE, { t: { summary: "x", description: "y", legs } }));
    expect(await bad([])).toBe("BAD_USER_INPUT");
    expect(await bad([leg(5, 8), leg(7, 9)])).toBe("BAD_USER_INPUT"); // overlap
    expect(await bad([leg(5, 4)])).toBe("BAD_USER_INPUT");
    expect(await bad([leg(5, 6, [])])).toBe("BAD_USER_INPUT");
    expect(await bad([{ ...leg(5, 6), geonameId: -1 }])).toBe("BAD_USER_INPUT");
    // Back-to-back legs are fine (rox only refuses real overlaps)
    const fine = ok(await gql(traveller.token, CREATE, { t: { summary: "x", description: "y", legs: [leg(30, 32), leg(32, 34)] } })).addMyTrip;
    trips.push(fine.id);
    await mails();
  });

  it("sends hosts who want a weekly digest one mail about the week's new trips", async () => {
    const { sendTripDigests } = await import("../src/jobs/jobs.ts");
    const pref = await prisma.preferences.findFirstOrThrow({ where: { codeName: "TripsNotifications" } });
    const setHostPref = (Value: string) => prisma.memberspreferences.updateMany({ where: { IdMember: host.id, IdPreference: pref.id }, data: { Value } });
    await setHostPref("Weekly");
    const started = new Date(Date.now() - 1000);
    try {
      const trip = ok(
        await gql(traveller.token, CREATE, {
          t: { summary: "Digest trip", description: "One stop", legs: [{ geonameId: hostPlace, arrival: inDays(15), departure: inDays(17), options: ["MEET_LOCALS"] }] },
        }),
      ).addMyTrip;
      trips.push(trip.id);
      expect(await mails()).toEqual([]); // not right away

      expect(await sendTripDigests(prisma, "weekly")).toBeGreaterThanOrEqual(1);
      const digest = (await mails()).filter((m) => m.to.name === "member-6");
      expect(digest).toHaveLength(1);
      expect(digest[0]).toMatchObject({ template: "trip.notification.digest" });
      expect(digest[0]!.html).toContain("member-9");
      expect(await prisma.member_leg_notification_sent.count({ where: { member_id: host.id, leg: { trip_id: trip.id } } })).toBe(1);

      // told once: the next run has nothing about it for the host
      await sendTripDigests(prisma, "weekly");
      expect((await mails()).filter((m) => m.to.name === "member-6")).toEqual([]);
    } finally {
      await setHostPref("Immediately");
      // the digests about seeded trips the run sent to others
      await prisma.member_leg_notification_sent.deleteMany({ where: { created: { gte: started } } });
    }
  });
});
