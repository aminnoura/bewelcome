/**
 * The gallery, the activity digests, the agora's welcome notice and the browser push clean-up,
 * against the seeded rox database. Skipped unless TEST_DATABASE=1. What it creates is removed again.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const enabled = process.env.TEST_DATABASE === "1";

describe.skipIf(!enabled)("gallery, digests and clean-up", async () => {
  const { prisma } = await import("../src/db.ts");
  const { createApp } = await import("../src/app.ts");
  const { config } = await import("../src/config.ts");
  const { MemoryMailer, setMailer } = await import("../src/mail/transport.ts");
  const { settleMail } = await import("../src/mail/notifications.ts");
  const { galleryImage, verifyGalleryRequest } = await import("../src/member/gallery.ts");
  const { agoraNotificationsOff, agoraOffUrl, verifyAgoraOffRequest } = await import("../src/member/agora.ts");
  const { browserPushRetention, sendActivityDigests, sendForumNotifications } = await import("../src/jobs/jobs.ts");
  const sharp = (await import("sharp")).default;
  const { mkdtemp, readdir, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");

  const dataDir = await mkdtemp(`${tmpdir()}/bw-gallery-`);
  (config as { dataDir: string }).dataDir = dataDir;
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
    const body = (await (
      await yoga.fetch("http://test/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: `mutation { login(username:"${username}", password:"password") { token viewer { id } } }` }),
      })
    ).json()) as Result;
    return { token: body.data.login.token as string, id: body.data.login.viewer.id as number };
  }
  async function upload(token: string, bytes: Uint8Array, extra: Record<string, unknown> = {}) {
    const form = new FormData();
    form.set(
      "operations",
      JSON.stringify({
        query: "mutation($f:File!,$a:Int,$t:String) { uploadGalleryPicture(file:$f, albumId:$a, title:$t) { id title width height mimetype original } }",
        variables: { f: null, ...extra },
      }),
    );
    form.set("map", JSON.stringify({ 0: ["variables.f"] }));
    form.set("0", new Blob([bytes]), "holiday.png");
    const res = await yoga.fetch("http://test/graphql", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form });
    return (await res.json()) as Result;
  }

  let owner: { token: string; id: number }; // member-9
  let other: { token: string; id: number }; // member-6
  const started = new Date(Date.now() - 1000);
  const cleanups: (() => Promise<unknown>)[] = [];

  beforeAll(async () => {
    [owner, other] = await Promise.all([login("member-9"), login("member-6")]);
  });

  afterAll(async () => {
    for (const c of cleanups.reverse()) await c();
    await rm(dataDir, { recursive: true, force: true });
    await prisma.$disconnect();
  });

  it("keeps a member's pictures and albums, and serves them in rox's sizes behind signed links", async () => {
    cleanups.push(async () => {
      const items = await prisma.gallery_items.findMany({ where: { user_id_foreign: owner.id, created: { gte: started } }, select: { id: true } });
      await prisma.gallery_items_to_gallery.deleteMany({ where: { item_id_foreign: { in: items.map((i) => i.id) } } });
      await prisma.gallery_items.deleteMany({ where: { id: { in: items.map((i) => i.id) } } });
      await prisma.gallery.deleteMany({ where: { user_id_foreign: owner.id, title: { startsWith: "Test album" } } });
    });
    expect(code(await upload(owner.token, new TextEncoder().encode("no picture")))).toBe("BAD_USER_INPUT");
    const webp = await sharp({ create: { width: 10, height: 10, channels: 3, background: "#000" } }).webp().toBuffer();
    expect(code(await upload(owner.token, webp))).toBe("BAD_USER_INPUT"); // rox: JPEG, PNG, GIF

    const album = ok(await gql(owner.token, 'mutation { createGalleryAlbum(title:"Test album <b>1</b>") { id title } }')).createGalleryAlbum;
    expect(album.title).toBe("Test album 1");
    expect(code(await upload(other.token, webp, { a: album.id }))).toBe("BAD_USER_INPUT");

    const png = await sharp({ create: { width: 900, height: 600, channels: 3, background: "#3366cc" } }).png().toBuffer();
    const picture = ok(await upload(owner.token, png, { a: album.id, t: "Lake" })).uploadGalleryPicture;
    expect(picture).toMatchObject({ title: "Lake", width: 900, height: 600, mimetype: "image/png", original: "holiday.png" });
    const row = await prisma.gallery_items.findUniqueOrThrow({ where: { id: picture.id } });
    expect(row.file).toMatch(/^[0-9a-f]{40}\.png$/);
    expect(await readdir(`${dataDir}/gallery/member${owner.id}`)).toEqual([row.file]);
    expect(await prisma.gallery_items_to_gallery.count({ where: { gallery_id_foreign: album.id, item_id_foreign: picture.id } })).toBe(1);

    // Others see it, with links; the file name stays inside
    const LIST = "query($o:Int!) { galleryItemsList(where:{ userIdForeign:{ equals:$o } }) { id title thumb: url(size:THUMBNAIL) small: url(size:SMALL) } }";
    const seen = ok(await gql(other.token, LIST, { o: owner.id })).galleryItemsList;
    const mine = seen.find((p: { id: number }) => p.id === picture.id);
    expect(mine.title).toBe("Lake");
    expect(code(await gql(other.token, "{ galleryItemsList { file } }"))).toBe("GRAPHQL_VALIDATION_FAILED");

    const thumbUrl = new URL(mine.thumb);
    expect(verifyGalleryRequest(thumbUrl)).toEqual({ id: picture.id, size: "thumbnail" });
    const forged = new URL(mine.thumb);
    forged.pathname = `/gallery/${picture.id}/original`;
    expect(verifyGalleryRequest(forged)).toBeNull();
    const thumb = await galleryImage(prisma, picture.id, "thumbnail");
    expect(await sharp(thumb!.bytes).metadata()).toMatchObject({ width: 100, height: 100, format: "png" });
    const small = await galleryImage(prisma, picture.id, "small");
    expect(await sharp(small!.bytes).metadata()).toMatchObject({ width: 240, height: 160 });
    expect((await galleryImage(prisma, picture.id, "original"))!.bytes.equals(png)).toBe(true);
    // a picture already small enough is served as it is
    expect((await galleryImage(prisma, picture.id, "large"))!.bytes.equals(png)).toBe(true);
    expect((await readdir(`${dataDir}/gallery/member${owner.id}`)).sort()).toEqual([row.file, `thumb${row.file}`, `thumb1${row.file}`].sort());

    // Changes: only the owner
    const UPDATE = "mutation($id:Int!,$a:Int) { updateGalleryPicture(id:$id, title:\"Lake at dusk\", albumId:$a) { title } }";
    expect(code(await gql(other.token, UPDATE, { id: picture.id, a: null }))).toBe("BAD_USER_INPUT");
    expect(ok(await gql(owner.token, UPDATE, { id: picture.id, a: null })).updateGalleryPicture.title).toBe("Lake at dusk");
    expect(await prisma.gallery_items_to_gallery.count({ where: { item_id_foreign: picture.id } })).toBe(0);
    ok(await gql(owner.token, "mutation($i:[Int!]!,$a:Int) { moveGalleryPictures(ids:$i, albumId:$a) }", { i: [picture.id], a: album.id }));
    expect(ok(await gql(owner.token, 'mutation($id:Int!) { renameGalleryAlbum(id:$id, title:"Test album 2") { title } }', { id: album.id })).renameGalleryAlbum.title).toBe(
      "Test album 2",
    );
    // Deleting the album keeps its pictures
    expect(ok(await gql(owner.token, "mutation($id:Int!) { deleteGalleryAlbum(id:$id) }", { id: album.id })).deleteGalleryAlbum).toBe(true);
    expect(await prisma.gallery_items.count({ where: { id: picture.id } })).toBe(1);

    const DELETE = "mutation($i:[Int!]!) { deleteGalleryPictures(ids:$i) }";
    expect(code(await gql(other.token, DELETE, { i: [picture.id] }))).toBe("BAD_USER_INPUT");
    expect(ok(await gql(owner.token, DELETE, { i: [picture.id] })).deleteGalleryPictures).toBe(1);
    expect(await readdir(`${dataDir}/gallery/member${owner.id}`)).toEqual([]);
    expect(await galleryImage(prisma, picture.id, "small")).toBeNull();
  });

  it("mails members who want a weekly digest about the new activities near them", async () => {
    const address = await prisma.address.findFirstOrThrow({ where: { member_id: other.id, active: 1, location: { not: null } } });
    const pref = await prisma.preferences.findFirstOrThrow({ where: { codeName: "ActivitiesNotifications" } });
    const before = await prisma.memberspreferences.findMany({ where: { IdMember: other.id, IdPreference: pref.id } });
    const now = new Date();
    if (before.length) await prisma.memberspreferences.updateMany({ where: { id: { in: before.map((b) => b.id) } }, data: { Value: "Weekly" } });
    else await prisma.memberspreferences.create({ data: { IdMember: other.id, IdPreference: pref.id, Value: "Weekly", created: now, updated: now } });
    const activity = await prisma.activity.create({
      data: {
        title: "Test picnic",
        description: "<p>Bring food</p>",
        address: "The park",
        starts: new Date(Date.now() + 10 * 86_400_000),
        ends: new Date(Date.now() + 10 * 86_400_000 + 3 * 3_600_000),
        status: 0,
        online: 0,
        created: now,
        creator_id: owner.id,
        location_id: address.location!,
      },
    });
    cleanups.push(async () => {
      await prisma.member_activity_notification_sent.deleteMany({ where: { created: { gte: started } } });
      await prisma.activity.delete({ where: { id: activity.id } });
      if (before.length) for (const b of before) await prisma.memberspreferences.update({ where: { id: b.id }, data: { Value: b.Value } });
      else await prisma.memberspreferences.deleteMany({ where: { IdMember: other.id, IdPreference: pref.id } });
    });
    await mails();

    expect(await sendActivityDigests(prisma, "weekly")).toBeGreaterThanOrEqual(1);
    const digest = (await mails()).filter((m) => m.to.name === "member-6");
    expect(digest).toHaveLength(1);
    expect(digest[0]).toMatchObject({ template: "activity.notification.digest", from: { address: config.mail.noReplyAddress } });
    expect(digest[0]!.html).toContain("Test picnic");
    expect(digest[0]!.html).toContain(`/activities/${activity.id}`);
    expect(await prisma.member_activity_notification_sent.count({ where: { member_id: other.id, activity_id: activity.id } })).toBe(1);
    // the creator isn't told about their own activity, and nobody twice
    expect(await prisma.member_activity_notification_sent.count({ where: { member_id: owner.id, activity_id: activity.id } })).toBe(0);
    await sendActivityDigests(prisma, "weekly");
    expect((await mails()).filter((m) => m.to.name === "member-6")).toEqual([]);
  });

  it("tells new members in their first agora mail how to stop them, once", async () => {
    // member-6 in the BeWelcome group, not told yet
    const now = new Date();
    const membership = await prisma.group_membership.create({
      data: { group_id: 0, member_id: other.id, status: "In", notifications_enabled: 1, welcome_notice_sent: 0, created: now, updated: now },
    });
    const threads: number[] = [];
    cleanups.push(async () => {
      const posts = (await prisma.forum_post.findMany({ where: { threadid: { in: threads } }, select: { id: true } })).map((p) => p.id);
      await prisma.forum_post_notification.deleteMany({ where: { post_id: { in: posts } } });
      await prisma.members_threads_subscribed.deleteMany({ where: { IdThread: { in: threads } } });
      await prisma.forum_post_translation.deleteMany({ where: { object_id: { in: posts } } });
      await prisma.forum_thread_translation.deleteMany({ where: { object_id: { in: threads } } });
      await prisma.forum_post.updateMany({ where: { id: { in: posts } }, data: { threadid: null } });
      await prisma.forum_thread.deleteMany({ where: { id: { in: threads } } });
      await prisma.forum_post.deleteMany({ where: { id: { in: posts } } });
      await prisma.group_membership.delete({ where: { id: membership.id } });
    });
    const NEW = 'mutation($t:String!) { startForumThread(title:$t, text:"Hello all") { id } }';
    for (const title of ["Agora test one", "Agora test two"]) threads.push(ok(await gql(owner.token, NEW, { t: title })).startForumThread.id);
    const posts = (await prisma.forum_post.findMany({ where: { threadid: { in: threads } }, select: { id: true } })).map((p) => p.id);
    expect(await prisma.forum_post_notification.count({ where: { post_id: { in: posts }, receiver_id: other.id, subscription_table: "membersgroups" } })).toBe(2);
    await prisma.forum_post_notification.updateMany({ where: { post_id: { in: posts } }, data: { created: new Date(Date.now() - 10 * 60_000) } });
    await mails();

    await sendForumNotifications(prisma);
    const toMember = (await mails()).filter((m) => m.to.name === "member-6");
    expect(toMember).toHaveLength(2);
    const withNotice = toMember.filter((m) => m.html.includes("/agora/notifications/off/"));
    expect(withNotice).toHaveLength(1);
    expect((await prisma.group_membership.findUniqueOrThrow({ where: { id: membership.id } })).welcome_notice_sent).toBe(1);

    // the link (served here without rox's secret) switches the agora's mails off
    const link = new URL(/href="([^"]*\/agora\/notifications\/off\/[^"]*)"/.exec(withNotice[0]!.html)![1]!.replace(/&amp;/g, "&"));
    expect(link.origin).toBe(new URL(config.publicUrl).origin);
    expect(verifyAgoraOffRequest(link)).toBe(other.id);
    const tampered = new URL(link);
    tampered.pathname = `/agora/notifications/off/${owner.id}`;
    expect(verifyAgoraOffRequest(tampered)).toBeNull();
    expect(await agoraNotificationsOff(prisma, other.id)).toBe(true);
    expect((await prisma.group_membership.findUniqueOrThrow({ where: { id: membership.id } })).notifications_enabled).toBe(0);

    // with rox's secret, the link goes to rox's own page, signed as rox signs it
    (config as { roxAppSecret: string }).roxAppSecret = "rox-secret";
    try {
      expect(agoraOffUrl(other.id)).toMatch(
        new RegExp(`^${config.mail.siteUrl.replace(/[.]/g, "\\.")}/forums/agora/notifications/off/${other.id}\\?_expiration=\\d+&_hash=[\\w-]{43}$`),
      );
    } finally {
      (config as { roxAppSecret: string }).roxAppSecret = "";
    }
  });

  it("removes old browser push records and subscriptions not seen for a year", async () => {
    const day = 86_400_000;
    const sub = (endpoint: string, lastSeen: Date | null) =>
      prisma.browser_push_subscription.create({
        data: {
          member_id: other.id,
          endpoint,
          endpoint_hash: endpoint.slice(-64).padStart(64, "0"),
          public_key: "k",
          auth_token: "a",
          content_encoding: "aes128gcm",
          created: new Date(),
          updated: new Date(),
          last_seen: lastSeen,
        } as never,
      });
    const fresh = await sub(`https://fcm.googleapis.com/fcm/send/test-fresh-${Date.now()}`, new Date());
    const stale = await sub(`https://fcm.googleapis.com/fcm/send/test-stale-${Date.now()}`, new Date(Date.now() - 400 * day));
    const note = (created: Date) =>
      prisma.browser_push_notification.create({
        data: { member_id: other.id, type: "message", sender_username: "member-9", url: "/conversation/1", status: "Sent", attempts: 1, created, updated: created },
      });
    const old = await note(new Date(Date.now() - 8 * day));
    const recent = await note(new Date());
    await prisma.browser_push_notification_delivery.create({
      data: { notification_id: recent.id, subscription_id: stale.id, status: "Sent", attempts: 1, created: new Date(), updated: new Date() },
    });
    cleanups.push(async () => {
      await prisma.browser_push_notification.deleteMany({ where: { member_id: other.id } });
      await prisma.browser_push_subscription.deleteMany({ where: { member_id: other.id } });
    });

    expect(await browserPushRetention(prisma)).toEqual({ notifications: 1, subscriptions: 1 });
    expect(await prisma.browser_push_notification.findMany({ where: { member_id: other.id }, select: { id: true } })).toEqual([{ id: recent.id }]);
    expect((await prisma.browser_push_subscription.findMany({ where: { member_id: other.id }, select: { id: true } })).map((s) => s.id)).toEqual([fresh.id]);
    expect(old.id).toBeLessThan(recent.id);
  });
});
