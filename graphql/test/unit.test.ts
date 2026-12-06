import { describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import { parse, specifiedRules, validate, buildSchema as buildSdl } from "graphql";
import { passwordFingerprint, verifyPassword } from "../src/auth/passwords.ts";
import { loginRefusal } from "../src/auth/memberStatus.ts";
import { LoginThrottle } from "../src/auth/rateLimit.ts";
import { issueToken } from "../src/auth/tokens.ts";
import { viewerFromAuthorization } from "../src/auth/viewer.ts";
import { camel, pascal, stripFk } from "../src/schema/naming.ts";
import { depthLimit } from "../src/schema/depthLimit.ts";
import { createSchema } from "../src/app.ts";
import type { Db } from "../src/db.ts";

describe("passwords stored by rox", () => {
  it("verifies PHP bcrypt ($2y$) hashes", async () => {
    const hash = bcrypt.hashSync("password", 4).replace(/^\$2b\$/, "$2y$");
    expect(await verifyPassword(hash, "password")).toBe(true);
    expect(await verifyPassword(hash, "nope")).toBe(false);
  });

  it("verifies argon2id hashes", async () => {
    const hash = "$argon2id$v=19$m=19456,t=2,p=1$+DpVRxD4sSCTca8T1v8Asg$c3eUM52Un3YrTtDxBySIo3lV0oiKpWrHLpIeRPx+3ZA";
    expect(await verifyPassword(hash, "password")).toBe(true);
    expect(await verifyPassword(hash, "nope")).toBe(false);
  });

  it("verifies the legacy MySQL PASSWORD() hashes", async () => {
    const hash = "*2470C0C06DEE42FD1618BB99005ADCA2EC9D1E19"; // PASSWORD('password')
    expect(await verifyPassword(hash, "password")).toBe(true);
    expect(await verifyPassword(hash, "Password")).toBe(false);
  });

  it("refuses empty hashes and passwords", async () => {
    expect(await verifyPassword(null, "password")).toBe(false);
    expect(await verifyPassword("", "password")).toBe(false);
    expect(await verifyPassword("$2y$04$abc", "")).toBe(false);
  });
});

describe("member status (UserChecker)", () => {
  it.each([
    ["Active", null],
    ["OutOfRemind", null],
    ["MailToConfirm", null],
    ["Banned", "BANNED"],
    ["SuspendedBeta", "SUSPENDED"],
    ["AskToLeave", "EXPIRED"],
    ["Rejected", "DENIED"],
    ["TakenOut", "DENIED"],
  ])("%s -> %s", (status, refusal) => {
    expect(loginRefusal(status)).toBe(refusal);
  });
});

describe("bearer tokens", () => {
  const stubDb = (hash: string, status = "Active") =>
    ({
      member: {
        findUnique: async () => ({ id: 7, Username: "someone", Status: status, PassWord: hash, rightsvolunteers: [] }),
      },
    }) as unknown as Db;

  it("accepts a valid token", async () => {
    const { token } = await issueToken({ memberId: 7, pwf: passwordFingerprint("hash-a") });
    const viewer = await viewerFromAuthorization(stubDb("hash-a"), `Bearer ${token}`);
    expect(viewer).toMatchObject({ id: 7, username: "someone", isAdmin: false });
  });

  it("stops working once the password changes", async () => {
    const { token } = await issueToken({ memberId: 7, pwf: passwordFingerprint("hash-a") });
    expect(await viewerFromAuthorization(stubDb("hash-b"), `Bearer ${token}`)).toBeNull();
  });

  it("stops working once the member is banned", async () => {
    const { token } = await issueToken({ memberId: 7, pwf: passwordFingerprint("hash-a") });
    expect(await viewerFromAuthorization(stubDb("hash-a", "Banned"), `Bearer ${token}`)).toBeNull();
  });

  it("ignores malformed headers and tampered tokens", async () => {
    const { token } = await issueToken({ memberId: 7, pwf: passwordFingerprint("hash-a") });
    expect(await viewerFromAuthorization(stubDb("hash-a"), token)).toBeNull();
    expect(await viewerFromAuthorization(stubDb("hash-a"), `Bearer ${token}x`)).toBeNull();
    expect(await viewerFromAuthorization(stubDb("hash-a"), null)).toBeNull();
  });
});

describe("login throttle", () => {
  it("allows `limit` attempts per window", () => {
    const t = new LoginThrottle(2, 1000);
    expect([t.attempt("k", 0), t.attempt("k", 1), t.attempt("k", 2)]).toEqual([true, true, false]);
    expect(t.attempt("k", 1001)).toBe(true);
  });
});

describe("naming", () => {
  it("converts database names", () => {
    expect(pascal("forum_post")).toBe("ForumPost");
    expect(camel("IdMember")).toBe("idMember");
    expect(camel("Username")).toBe("username");
    expect(stripFk("receiver_id")).toBe("receiver");
    expect(stripFk("IdMember")).toBe("Member");
    expect(stripFk("user_id_foreign")).toBe("user");
    expect(stripFk("location")).toBeNull();
  });
});

describe("depth limit", () => {
  const schema = buildSdl("type Query { a: A } type A { a: A, x: Int }");
  const errors = (q: string) => validate(schema, parse(q), [...specifiedRules, depthLimit(3)]);

  it("allows shallow queries and rejects deep ones, through fragments too", () => {
    expect(errors("{ a { a { x } } }")).toHaveLength(0);
    expect(errors("{ a { a { a { x } } } }")).toHaveLength(1);
    expect(errors("{ a { ...F } } fragment F on A { a { a { x } } }")).toHaveLength(1);
  });
});

describe("generated schema", () => {
  const { schema, names } = createSchema();

  it("covers every table except the hidden ones", () => {
    expect(names.size).toBe(99);
    for (const hidden of ["sessions", "rememberme_token", "passwordreset", "browser_push_subscription"]) {
      expect(names.has(hidden)).toBe(false);
    }
  });

  it("never exposes secrets", () => {
    const member = schema.getType("Member") as import("graphql").GraphQLObjectType;
    const fields = Object.keys(member.getFields());
    expect(fields).not.toContain("passWord");
    expect(fields).not.toContain("registrationKey");
    expect(fields).toContain("email");
  });

  it("names relations after their foreign keys", () => {
    const message = schema.getType("Message") as import("graphql").GraphQLObjectType;
    expect(Object.keys(message.getFields())).toEqual(expect.arrayContaining(["sender", "receiver", "parent", "messageListByParent"]));
  });
});

describe("mail translations", async () => {
  const { formatMessage } = await import("../src/mail/translate.ts");

  it("fills arguments, the legacy %name% form and plurals like rox's ICU messages", () => {
    expect(formatMessage("New message from {username}", { username: "ana" })).toBe("New message from ana");
    expect(formatMessage("%username% would like to stay with you.", { username: "ana" })).toBe("ana would like to stay with you.");
    const nights = "{count, plural, one {# night} other {# nights}}";
    expect(formatMessage(nights, { count: 1 })).toBe("1 night");
    expect(formatMessage(nights, { count: 3 })).toBe("3 nights");
    expect(formatMessage("{n, plural, =0 {none} other {# left}} of {total}", { n: 0, total: 5 })).toBe("none of 5");
    expect(formatMessage("{g, select, female {her} male {his} other {their}} trip", { g: "female" })).toBe("her trip");
    expect(formatMessage("It''s '{literal}' {x}", { x: "ok" })).toBe("It's {literal} ok");
    expect(formatMessage("Missing {who}", {})).toBe("Missing {who}");
  });
});

describe("spam check", async () => {
  const { spamCheck } = await import("../src/member/messaging.ts");

  it("holds back blocked words, also hidden behind invisible or full-width characters", () => {
    expect(spamCheck("<p>See you soon</p>")).toMatchObject({ folder: "Normal", status: "Sent", spam_info: "NotSpam" });
    for (const text of ["<p>mail me: a@b.c</p>", "<p>ｓｕｐｐｏｒｔ</p>", "<p>sys​tem</p>", "<p>name (at) host</p>", "<p>Please VERIFY</p>"]) {
      const checked = spamCheck(text);
      expect(checked).toMatchObject({ folder: "Spam", status: "ToCheck", spam_info: "SpamBlkWord" });
      expect(checked.message.endsWith("<p>Potential spam. Please report if necessary.</p>")).toBe(true);
    }
  });
});

describe("mail layout", async () => {
  const L = await import("../src/mail/layout.ts");

  it("escapes text and builds a readable plain-text part", () => {
    const html = L.page({
      locale: "en",
      preheader: "pre",
      content: [L.title("A <b> & c"), L.buttons({ label: "Reply", url: "https://x/conversation/1/reply" })].join(""),
      footer: { free: "Free", settings: { label: "Email settings", url: "https://x/s" }, home: "https://x/" },
    });
    expect(html).toContain("A &lt;b&gt; &amp; c");
    const text = L.htmlToText(html);
    expect(text).toContain("A <b> & c");
    expect(text).toContain("Reply (https://x/conversation/1/reply)");
    expect(text).not.toContain("pre");
  });
});

describe("push", async () => {
  const { isSupportedEndpoint, isExpoToken } = await import("../src/push/push.ts");
  it("pushes only to the browser vendors' services, as rox does", () => {
    expect(isSupportedEndpoint("https://fcm.googleapis.com/fcm/send/abc")).toBe(true);
    expect(isSupportedEndpoint("https://wns2-by3p.notify.windows.com/w/?token=x")).toBe(true);
    expect(isSupportedEndpoint("http://fcm.googleapis.com/fcm/send/abc")).toBe(false);
    expect(isSupportedEndpoint("https://fcm.googleapis.com:8443/x")).toBe(false);
    expect(isSupportedEndpoint("https://evil.example/fcm.googleapis.com")).toBe(false);
    expect(isSupportedEndpoint("not a url")).toBe(false);
  });
  it("knows Expo push tokens", () => {
    expect(isExpoToken("ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]")).toBe(true);
    expect(isExpoToken("ExpoPushToken[abc-123_x]")).toBe(true);
    expect(isExpoToken("ExponentPushToken[]")).toBe(false);
    expect(isExpoToken("fcm-token")).toBe(false);
  });
});

describe("signed links", async () => {
  const { symfonySign, signQuery, checkQuery } = await import("../src/auth/signedLinks.ts");
  it("signs like Symfony's UriSigner (vectors from rox's PHP)", () => {
    const at = new Date(1893456000 * 1000);
    expect(symfonySign("https://www.bewelcome.org/forums/agora/notifications/off/42", "test-secret~x y", at)).toBe(
      "https://www.bewelcome.org/forums/agora/notifications/off/42?_expiration=1893456000&_hash=NStKvsY1_pDn25HDKaNRI8YckIdbpluW_2GEOUtEbQw",
    );
    expect(symfonySign("http://localhost/a/b?z=1&b=two words", "test-secret~x y", at)).toBe(
      "http://localhost/a/b?_expiration=1893456000&_hash=-Ge06seslWWQJAe1ww4pRGAWUi-ad_2iVk2sjgo5fbU&b=two+words&z=1",
    );
  });
  it("checks its own links", () => {
    const url = new URL(`http://x/p?${signQuery("thing:1")}`);
    expect(checkQuery("thing:1", url)).toBe(true);
    expect(checkQuery("thing:2", url)).toBe(false);
    url.searchParams.set("e", String(Number(url.searchParams.get("e")) + 1));
    expect(checkQuery("thing:1", url)).toBe(false);
  });
});

describe("nearby helpers", async () => {
  const { roundCoord, validPoint, clampRadius, distanceKm, boundingBox, startsWithPattern } = await import("../src/nearby/presence.ts");
  const { validRoomName, clampTake } = await import("../src/nearby/rooms.ts");
  const { Subscription, pipe, hub } = await import("../src/nearby/events.ts");

  it("rounds positions to ~100 m and checks they are on Earth", () => {
    expect(roundCoord(52.520008)).toBe(52.52);
    expect(roundCoord(-0.12345)).toBe(-0.123);
    expect(validPoint(90, 180)).toBe(true);
    expect(validPoint(90.1, 0)).toBe(false);
    expect(validPoint(Number.NaN, 0)).toBe(false);
  });

  it("clamps the radius to 0.5–25 km", () => {
    expect(clampRadius(undefined)).toBe(5);
    expect(clampRadius(0)).toBe(0.5);
    expect(clampRadius(1000)).toBe(25);
    expect(clampRadius(Number.POSITIVE_INFINITY)).toBe(5);
  });

  it("boxes every point within the radius", () => {
    for (const center of [{ lat: 0, lng: 0 }, { lat: 60, lng: 10 }, { lat: -33.9, lng: 151.2 }]) {
      const box = boundingBox(center, 10);
      for (let deg = 0; deg < 360; deg += 15) {
        // a point 9.9 km away in each direction
        const rad = (deg * Math.PI) / 180;
        const p = {
          lat: center.lat + (9.9 / 110.574) * Math.cos(rad),
          lng: center.lng + (9.9 / (111.32 * Math.cos((center.lat * Math.PI) / 180))) * Math.sin(rad),
        };
        expect(distanceKm(center, p)).toBeLessThan(10.1);
        expect(p.lat).toBeGreaterThanOrEqual(box.minLat);
        expect(p.lat).toBeLessThanOrEqual(box.maxLat);
        expect(p.lng).toBeGreaterThanOrEqual(box.minLng);
        expect(p.lng).toBeLessThanOrEqual(box.maxLng);
      }
    }
  });

  it("takes LIKE wildcards in a search literally", () => {
    expect(startsWithPattern("a_b%c\\")).toBe("a\\_b\\%c\\\\%");
  });

  it("takes trimmed room names of 2 to 80 characters", () => {
    expect(validRoomName("  Coffee   by the river ")).toBe("Coffee by the river");
    expect(() => validRoomName(" x ")).toThrow();
    expect(() => validRoomName("x".repeat(81))).toThrow();
    expect(validRoomName("x".repeat(80))).toHaveLength(80);
  });

  it("clamps a message page to 1–50", () => {
    expect(clampTake(undefined)).toBe(30);
    expect(clampTake(0)).toBe(1);
    expect(clampTake(-5)).toBe(1);
    expect(clampTake(500)).toBe(50);
  });

  it("queues events from the moment a subscription is made, and frees it on return()", async () => {
    const sub = new Subscription<number>("unit");
    hub.emit("unit", 1);
    const out = pipe(sub, (n) => (n % 2 ? { value: n * 10 } : { skip: true as const }));
    hub.emit("unit", 2);
    hub.emit("unit", 3);
    expect(await out.next()).toEqual({ value: 10, done: false });
    expect(await out.next()).toEqual({ value: 30, done: false });
    // waiting for an event that never comes: return() still ends it
    const waiting = out.next();
    await out.return!();
    expect(await waiting).toEqual({ value: undefined, done: true });
    expect(hub.listenerCount("unit")).toBe(0);
  });

  it("ends a stream after its last event", async () => {
    const out = pipe(new Subscription<string>("unit2"), (s) => ({ value: s, last: s === "bye" }));
    hub.emit("unit2", "hi");
    hub.emit("unit2", "bye");
    hub.emit("unit2", "after");
    expect((await out.next()).value).toBe("hi");
    expect((await out.next()).value).toBe("bye");
    expect((await out.next()).done).toBe(true);
    expect(hub.listenerCount("unit2")).toBe(0);
  });
});
