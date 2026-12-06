/**
 * Sign-up, confirmation, setup and passwords against the seeded rox database. Skipped unless
 * TEST_DATABASE=1. The member it creates is removed again with everything that belongs to it.
 */
import { afterAll, describe, expect, it } from "vitest";

const enabled = process.env.TEST_DATABASE === "1";

describe.skipIf(!enabled)("account", async () => {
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
  async function gql(query: string, variables: Record<string, unknown> = {}, token?: string): Promise<Result> {
    const res = await yoga.fetch("http://test/graphql", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    return (await res.json()) as Result;
  }
  const ok = (r: Result) => {
    if (r.errors) throw new Error(JSON.stringify(r.errors));
    return r.data;
  };
  const code = (r: Result) => r.errors?.[0]?.extensions?.code;

  const username = `test-${Date.now().toString(36)}`;
  const email = `${username}@example.org`;
  let memberId = 0;
  let memberToken = ""; // the member's latest token
  const password = "third password";

  // Pictures go to a folder of their own, not rox's data folder
  const { config } = await import("../src/config.ts");
  const { mkdtemp, readdir, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dataDir = await mkdtemp(`${tmpdir()}/bw-avatars-`);
  (config as { dataDir: string }).dataDir = dataDir;

  afterAll(async () => {
    if (memberId) {
      const messages = await prisma.message.findMany({ where: { OR: [{ receiver_id: memberId }, { sender_id: memberId }] } });
      await prisma.message.deleteMany({ where: { id: { in: messages.map((m) => m.id) } } });
      await prisma.subject.deleteMany({ where: { id: { in: messages.map((m) => m.subject_id).filter((id): id is number => id != null) } } });
      await prisma.member_translation.deleteMany({ where: { object_id: memberId } });
      await prisma.group_membership.deleteMany({ where: { member_id: memberId } });
      await prisma.address.deleteMany({ where: { member_id: memberId } });
      await prisma.member_language_level.deleteMany({ where: { member_id: memberId } });
      await prisma.memberspreferences.deleteMany({ where: { IdMember: memberId } });
      await prisma.passwordreset.deleteMany({ where: { member_id: memberId } });
      await prisma.member.delete({ where: { id: memberId } });
    }
    await rm(dataDir, { recursive: true, force: true });
    await prisma.$disconnect();
  });

  const SIGNUP = `mutation($u:String!,$e:String!,$p:String!,$t:Boolean!){
    signup(username:$u, email:$e, password:$p, locale:"en", acceptTerms:$t) { token viewer { id username } } }`;

  it("refuses bad sign-ups", async () => {
    const base = { u: username, e: email, p: "long enough pw", t: true };
    expect(code(await gql(SIGNUP, { ...base, t: false }))).toBe("BAD_USER_INPUT");
    expect(code(await gql(SIGNUP, { ...base, u: "a" }))).toBe("BAD_USER_INPUT");
    expect(code(await gql(SIGNUP, { ...base, u: "ab..cd" }))).toBe("BAD_USER_INPUT");
    expect(code(await gql(SIGNUP, { ...base, u: "retired_bob" }))).toBe("BAD_USER_INPUT");
    expect(code(await gql(SIGNUP, { ...base, e: "nope" }))).toBe("BAD_USER_INPUT");
    expect(code(await gql(SIGNUP, { ...base, p: "short" }))).toBe("BAD_USER_INPUT");
    // taken username: the same message as a taken address
    const taken = await gql(SIGNUP, { ...base, u: "member-3" });
    expect(taken.errors?.[0]?.message).toBe("This username or email address can't be used.");
    expect(await mails()).toEqual([]);
  });

  it("signs up, confirms the address, finishes the setup and logs in", async () => {
    const created = ok(await gql(SIGNUP, { u: username, e: email, p: "first password", t: true })).signup;
    memberId = created.viewer.id;
    expect(created.viewer.username).toBe(username);
    const token = created.token as string;

    const member = await prisma.member.findUniqueOrThrow({ where: { id: memberId } });
    expect(member).toMatchObject({ Status: "MailToConfirm", Email: email, Locale: "en", HideAttribute: 23 });
    expect(member.PassWord).toMatch(/^\$2y\$/);
    expect(member.RegistrationKey).toHaveLength(16);
    // The welcome message from bwadmin, as rox sends it
    const welcome = await prisma.message.findFirst({ where: { receiver_id: memberId } });
    expect(welcome?.message).toContain(username);

    const [confirmation] = await mails();
    expect(confirmation).toMatchObject({ template: "signup", to: { address: email }, subject: "Please confirm your email address" });
    expect(confirmation!.html).toContain(`/members/${username}/confirm/${member.RegistrationKey}`);
    expect(confirmation!.html).toContain(member.RegistrationKey);

    // Not active yet: no messages
    expect(code(await gql('mutation{ sendMessage(toMemberId:1, subject:"x", body:"y") { id } }', {}, token))).toBe("FORBIDDEN");

    expect(ok(await gql("mutation { resendConfirmationEmail }", {}, token)).resendConfirmationEmail).toBe(true);
    expect((await mails()).map((m) => m.template)).toEqual(["resent"]);

    expect(code(await gql('mutation { confirmEmail(key:"wrong") }', {}, token))).toBe("BAD_USER_INPUT");
    expect(ok(await gql("mutation($k:String!) { confirmEmail(key:$k) }", { k: member.RegistrationKey }, token)).confirmEmail).toBe("MailConfirmed");

    const place = await prisma.address.findFirstOrThrow({ where: { location: { not: null } } });
    const details = {
      name: "Test Person",
      birthDate: "1990-05-01T00:00:00Z",
      gender: "OTHER",
      motherTongues: ["en"],
      geonameId: place.location,
      accommodation: "yes",
      hostingInterest: 7,
      newsletters: false,
      localEvents: true,
      tripNotifications: "WEEKLY",
    };
    const COMPLETE = "mutation($d:SignupDetailsInput!) { completeSignup(details:$d) }";
    expect(code(await gql(COMPLETE, { d: { ...details, birthDate: new Date().toISOString() } }, token))).toBe("BAD_USER_INPUT");
    expect(code(await gql(COMPLETE, { d: { ...details, hostingInterest: 0 } }, token))).toBe("BAD_USER_INPUT");
    expect(ok(await gql(COMPLETE, { d: details }, token)).completeSignup).toBe("Active");
    expect(code(await gql(COMPLETE, { d: details }, token))).toBe("FORBIDDEN");

    const after = await prisma.member.findUniqueOrThrow({ where: { id: memberId } });
    expect(after).toMatchObject({ Status: "Active", Name: "Test Person", Accommodation: "yes", HostingInterest: 7, RegistrationKey: null });
    const address = await prisma.address.findFirstOrThrow({ where: { member_id: memberId } });
    expect(address).toMatchObject({ active: 1, location: place.location });
    expect(address.latitude).not.toBeNull();
    expect(await prisma.member_language_level.findMany({ where: { member_id: memberId } })).toEqual([
      { member_id: memberId, language: "en", level: "mother.tongue" },
    ]);
    const prefs = await prisma.memberspreferences.findMany({ where: { IdMember: memberId }, include: { preferences: true } });
    expect(Object.fromEntries(prefs.map((p) => [p.preferences.codeName, p.Value]))).toEqual({
      PreferenceAcceptNewsByMail: "No",
      PreferenceLocalEvent: "Yes",
      TripsNotifications: "Weekly",
      ActivitiesNotifications: "Never",
    });

    const login = await gql('mutation($u:String!) { login(username:$u, password:"first password") { viewer { id } } }', { u: username });
    expect(ok(login).login.viewer.id).toBe(memberId);
  });

  it("resets a forgotten password with the mailed token, and changes it", async () => {
    expect(memberId).toBeGreaterThan(0);
    const REQUEST = "mutation($u:String!) { requestPasswordReset(usernameOrEmail:$u) }";
    // Unknown members get the same answer and no mail
    expect(ok(await gql(REQUEST, { u: "nobody-at-all" })).requestPasswordReset).toBe(true);
    expect(await mails()).toEqual([]);

    expect(ok(await gql(REQUEST, { u: email })).requestPasswordReset).toBe(true);
    const [mail] = await mails();
    expect(mail).toMatchObject({ template: "reset.password", from: { address: "password@bewelcome.org" }, subject: "Reset your password for BeWelcome" });
    let token = /resetpassword\/[^/]+\/([a-f0-9]{64})/.exec(mail!.html)?.[1];
    expect(token).toBeTruthy();

    // A second request within the hour sends nothing (rox's rule)
    expect(ok(await gql(REQUEST, { u: username })).requestPasswordReset).toBe(true);
    expect(await mails()).toEqual([]);

    // An hour later a new mail goes out, and its link replaces the first one
    await prisma.passwordreset.updateMany({ where: { member_id: memberId }, data: { generated: new Date(Date.now() - 2 * 3_600_000) } });
    expect(ok(await gql(REQUEST, { u: username })).requestPasswordReset).toBe(true);
    const [again] = await mails();
    const firstToken = token;
    token = /resetpassword\/[^/]+\/([a-f0-9]{64})/.exec(again!.html)?.[1];
    expect(token).toBeTruthy();
    expect(token).not.toBe(firstToken);

    const RESET = "mutation($u:String!,$t:String!,$p:String!) { resetPassword(username:$u, token:$t, password:$p) { token } }";
    expect(code(await gql(RESET, { u: username, t: firstToken!, p: "second password" }))).toBe("BAD_USER_INPUT");
    expect(code(await gql(RESET, { u: username, t: "0".repeat(64), p: "second password" }))).toBe("BAD_USER_INPUT");
    const reset = ok(await gql(RESET, { u: username, t: token, p: "second password" })).resetPassword;
    expect(await prisma.passwordreset.count({ where: { member_id: memberId } })).toBe(0);
    // The token is used up
    expect(code(await gql(RESET, { u: username, t: token, p: "third password" }))).toBe("BAD_USER_INPUT");

    const CHANGE = "mutation($c:String!,$n:String!) { changePassword(currentPassword:$c, newPassword:$n) { token } }";
    expect(code(await gql(CHANGE, { c: "wrong", n: "third password" }, reset.token))).toBe("INVALID_CREDENTIALS");
    const changed = ok(await gql(CHANGE, { c: "second password", n: "third password" }, reset.token)).changePassword;
    // The old token stops working, the new one works
    expect((await gql("{ me { id } }", {}, reset.token)).data?.me ?? null).toBeNull();
    expect(ok(await gql("{ me { id } }", {}, changed.token)).me.id).toBe(memberId);
    memberToken = changed.token;
  });

  it("changes the email address once the new one is confirmed with the mailed key", async () => {
    expect(memberToken).toBeTruthy();
    const REQUEST = "mutation($e:String!,$p:String!) { requestEmailChange(email:$e, password:$p) }";
    const newEmail = `new-${email}`;
    expect(code(await gql(REQUEST, { e: newEmail, p: "wrong" }, memberToken))).toBe("INVALID_CREDENTIALS");
    const other = await prisma.member.findFirstOrThrow({ where: { NOT: { id: memberId } }, select: { Email: true } });
    expect(code(await gql(REQUEST, { e: other.Email, p: password }, memberToken))).toBe("BAD_USER_INPUT");
    expect(code(await gql(REQUEST, { e: email, p: password }, memberToken))).toBe("BAD_USER_INPUT");
    expect(await mails()).toEqual([]);

    expect(ok(await gql(REQUEST, { e: newEmail, p: password }, memberToken)).requestEmailChange).toBe(true);
    const member = await prisma.member.findUniqueOrThrow({ where: { id: memberId } });
    expect(member).toMatchObject({ Email: email, NewEmail: newEmail });
    const [mail] = await mails();
    expect(mail).toMatchObject({ template: "newemail", from: { address: "signup@bewelcome.org" }, to: { address: newEmail } });
    expect(mail!.html).toContain(`/members/${username}/change/email/${member.RegistrationKey}`);

    const CONFIRM = "mutation($k:String!) { confirmEmailChange(key:$k) }";
    expect(code(await gql(CONFIRM, { k: "wrong" }, memberToken))).toBe("BAD_USER_INPUT");
    expect(ok(await gql(CONFIRM, { k: member.RegistrationKey }, memberToken)).confirmEmailChange).toBe(newEmail);
    expect(await prisma.member.findUniqueOrThrow({ where: { id: memberId } })).toMatchObject({ Email: newEmail, NewEmail: null, RegistrationKey: null });
    expect(code(await gql(CONFIRM, { k: member.RegistrationKey }, memberToken))).toBe("BAD_USER_INPUT");
  });

  it("stores an uploaded avatar as rox does and serves it behind a signed link", async () => {
    const { verifyAvatarRequest, avatarImage } = await import("../src/member/avatar.ts");
    const sharp = (await import("sharp")).default;
    const ME = "{ me { member { avatarUrl(size:64) } } }";
    expect(ok(await gql(ME, {}, memberToken)).me.member.avatarUrl).toBeNull();

    async function upload(bytes: Uint8Array, type: string) {
      const form = new FormData();
      form.set("operations", JSON.stringify({ query: "mutation($f:File!) { uploadAvatar(file:$f) }", variables: { f: null } }));
      form.set("map", JSON.stringify({ 0: ["variables.f"] }));
      form.set("0", new Blob([bytes], { type }), "picture");
      const res = await yoga.fetch("http://test/graphql", { method: "POST", headers: { authorization: `Bearer ${memberToken}` }, body: form });
      return (await res.json()) as Result;
    }
    expect(code(await upload(new TextEncoder().encode("not a picture"), "image/png"))).toBe("BAD_USER_INPUT");

    const png = await sharp({ create: { width: 300, height: 200, channels: 3, background: "#3366cc" } }).png().toBuffer();
    const url = ok(await upload(png, "image/png")).uploadAvatar as string;
    expect(await prisma.member_photo.findUniqueOrThrow({ where: { member_id: memberId } })).toMatchObject({
      FilePath: `../data/user/avatars/${memberId}_original`,
    });
    expect(await readdir(`${dataDir}/user/avatars`)).toEqual([`${memberId}_original`]);

    // The link is signed for this member and size; anything changed is refused
    const link = new URL(url);
    expect(verifyAvatarRequest(link)).toEqual({ memberId, size: 128 });
    const forged = new URL(url);
    forged.pathname = `/avatars/${memberId}/64`;
    expect(verifyAvatarRequest(forged)).toBeNull();
    const expired = new URL(url);
    expired.searchParams.set("e", "1000");
    expect(verifyAvatarRequest(expired)).toBeNull();

    const thumb = await avatarImage(memberId, 64);
    expect(await sharp(thumb!).metadata()).toMatchObject({ format: "jpeg", width: 64, height: 64 });
    expect(await avatarImage(memberId, 65)).toBeNull(); // only rox's sizes
    expect(ok(await gql(ME, {}, memberToken)).me.member.avatarUrl).toContain(`/avatars/${memberId}/64?`);

    expect(ok(await gql("mutation { removeAvatar }", {}, memberToken)).removeAvatar).toBe(true);
    expect(await prisma.member_photo.count({ where: { member_id: memberId } })).toBe(0);
    expect(await avatarImage(memberId, 64)).toBeNull();
  });

  it("pushes new messages to the app devices a member registered", async () => {
    const { pushLog } = await import("../src/push/push.ts");
    const REGISTER = "mutation($t:String!) { registerPushDevice(token:$t, platform:IOS) }";
    const deviceToken = `ExponentPushToken[${username}]`;
    expect(code(await gql(REGISTER, { t: "not-a-token" }, memberToken))).toBe("BAD_USER_INPUT");
    expect(ok(await gql(REGISTER, { t: deviceToken }, memberToken)).registerPushDevice).toBe(true);
    expect(await prisma.api_push_device.findMany({ where: { member_id: memberId } })).toEqual([
      expect.objectContaining({ token: deviceToken, platform: "ios" }),
    ]);

    const sender = ok(await gql('mutation { login(username:"member-6", password:"password") { token } }')).login.token;
    pushLog.splice(0);
    ok(await gql('mutation($to:Int!) { sendMessage(toMemberId:$to, subject:"Hi", body:"Welcome!") { id } }', { to: memberId }, sender));
    await mails();
    expect(pushLog).toContainEqual({
      memberId,
      channel: "app",
      message: expect.objectContaining({ type: "message", title: expect.stringContaining("member-6") }),
    });

    const UNREGISTER = "mutation($t:String!) { unregisterPushDevice(token:$t) }";
    expect(ok(await gql(UNREGISTER, { t: deviceToken }, memberToken)).unregisterPushDevice).toBe(true);
    expect(ok(await gql(UNREGISTER, { t: deviceToken }, memberToken)).unregisterPushDevice).toBe(false);
    // registered again for the deletion below, which removes it
    ok(await gql(REGISTER, { t: deviceToken }, memberToken));
  });

  it("deletes the account, and the retention job removes its private data", async () => {
    const { runDataRetention } = await import("../src/jobs/jobs.ts");
    const DELETE = "mutation($p:String!) { deleteMyAccount(password:$p, feedback:\"Moving on\", removeDataNow:true) }";
    expect(code(await gql(DELETE, { p: "wrong" }, memberToken))).toBe("INVALID_CREDENTIALS");
    expect(ok(await gql(DELETE, { p: password }, memberToken)).deleteMyAccount).toBe(true);
    expect((await prisma.member.findUniqueOrThrow({ where: { id: memberId } })).Status).toBe("AskToLeave");
    expect(await prisma.api_push_device.count({ where: { member_id: memberId } })).toBe(0);
    const [feedback] = await mails();
    expect(feedback).toMatchObject({ template: "profile.delete.feedback", to: { address: "account@bewelcome.org" } });
    expect(feedback!.text).toContain("Moving on");
    // No more logins
    const login = await gql('mutation($u:String!,$p:String!) { login(username:$u, password:$p) { token } }', { u: username, p: password });
    expect(login.errors).toBeTruthy();

    expect(await runDataRetention(prisma, 10, [memberId])).toBe(1);
    const retired = await prisma.member.findUniqueOrThrow({ where: { id: memberId } });
    expect(retired).toMatchObject({ Username: `retired_${memberId}`, Name: "", NewEmail: null, Status: "AskToLeave" });
    expect(retired.Email).toMatch(/@example\.com$/);
    expect(await prisma.address.count({ where: { member_id: memberId } })).toBe(0);
    expect(await prisma.memberspreferences.count({ where: { IdMember: memberId } })).toBe(0);
    expect(await prisma.member_translation.count({ where: { object_id: memberId } })).toBe(0);
    // Already retired: not again
    expect(await runDataRetention(prisma, 10, [memberId])).toBe(0);
  });
});
