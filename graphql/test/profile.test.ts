/**
 * Profile texts, hosting settings and comments against the seeded rox database. Skipped unless
 * TEST_DATABASE=1. Changed rows are restored and created ones removed.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const enabled = process.env.TEST_DATABASE === "1";

describe("comment spam similarity", async () => {
  const { similarity } = await import("../src/member/profile.ts");
  it("matches PHP's similar_text", () => {
    // php -r 'similar_text("World","Word",$p); echo $p;' => 88.888...
    expect(similarity("World", "Word")).toBe(0); // under 95%: skipped
    expect(similarity("Great host, thanks!", "Great host, thanks!")).toBe(100);
    expect(similarity("Great host, thanks a lot!", "Great host, thanks a lot.")).toBe(96);
  });
});

describe.skipIf(!enabled)("profile and comments", async () => {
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

  let writer: { token: string; id: number }; // member-9
  let subject: { token: string; id: number }; // member-6
  let translationsBefore: Awaited<ReturnType<typeof prisma.member_translation.findMany>> = [];
  let memberBefore: Awaited<ReturnType<typeof prisma.member.findUniqueOrThrow>>;
  let commentBefore: Awaited<ReturnType<typeof prisma.comment.findFirst>> = null;

  beforeAll(async () => {
    [writer, subject] = await Promise.all([login("member-9"), login("member-6")]);
    translationsBefore = await prisma.member_translation.findMany({ where: { object_id: writer.id } });
    memberBefore = await prisma.member.findUniqueOrThrow({ where: { id: writer.id } });
    commentBefore = await prisma.comment.findFirst({ where: { from_member_id: writer.id, to_member_id: subject.id } });
    if (commentBefore) await prisma.comment.delete({ where: { id: commentBefore.id } });
  });

  afterAll(async () => {
    await prisma.member_translation.deleteMany({ where: { object_id: writer.id } });
    if (translationsBefore.length) await prisma.member_translation.createMany({ data: translationsBefore });
    await prisma.member.update({
      where: { id: writer.id },
      data: {
        Accommodation: memberBefore.Accommodation,
        MaxGuests: memberBefore.MaxGuests,
        HostingInterest: memberBefore.HostingInterest,
        StandardOffers: memberBefore.StandardOffers,
        Restrictions: memberBefore.Restrictions,
        updated: memberBefore.updated,
      },
    });
    await prisma.comment.deleteMany({ where: { from_member_id: writer.id, to_member_id: subject.id } });
    if (commentBefore) await prisma.comment.create({ data: commentBefore });
    await prisma.$disconnect();
  });

  it("writes profile texts per language and reads them back", async () => {
    const UPDATE = "mutation($l:String,$t:ProfileTextsInput!) { updateMyProfileTexts(language:$l, texts:$t) { language aboutMe hobbies books } }";
    const en = ok(await gql(writer.token, UPDATE, { t: { aboutMe: "I love <hiking>\n\nand tea", hobbies: "" } })).updateMyProfileTexts;
    expect(en).toMatchObject({ language: "en", aboutMe: "<p>I love &lt;hiking&gt;</p><p>and tea</p>", hobbies: null });

    const fr = ok(await gql(writer.token, UPDATE, { l: "fr", t: { aboutMe: "J'adore le thé" } })).updateMyProfileTexts;
    expect(fr.aboutMe).toBe("<p>J&#39;adore le thé</p>");
    expect(fr.books).toBeNull();

    // Other members read them; the languages list grew
    const read = ok(await gql(subject.token, "query($id:Int!) { profileTexts(memberId:$id, language:\"fr\") { aboutMe } profileLanguages(memberId:$id) }", { id: writer.id }));
    expect(read.profileTexts.aboutMe).toBe(fr.aboutMe);
    expect(read.profileLanguages).toContain("fr");
    expect(read.profileLanguages[0]).toBe("en");

    expect(code(await gql(writer.token, UPDATE, { l: "xx", t: { aboutMe: "x" } }))).toBe("BAD_USER_INPUT");
    expect(code(await gql(writer.token, 'mutation { deleteMyProfileLanguage(language:"en") }'))).toBe("BAD_USER_INPUT");
    expect(ok(await gql(writer.token, 'mutation { deleteMyProfileLanguage(language:"fr") }')).deleteMyProfileLanguage).toBe(true);
    expect(ok(await gql(writer.token, "query($id:Int!) { profileLanguages(memberId:$id) }", { id: writer.id })).profileLanguages).not.toContain("fr");
  });

  it("updates the hosting settings with offers and restrictions", async () => {
    const m = ok(
      await gql(
        writer.token,
        "mutation { updateMyHosting(accommodation: YES, hostingInterest: 8, offers: [DINNER, GUIDED_TOUR], restrictions: [NO_SMOKING]) { accommodation hostingInterest standardOffers restrictions } }",
      ),
    ).updateMyHosting;
    expect(m).toEqual({ accommodation: "yes", hostingInterest: 8, standardOffers: "dinner,guidedtour", restrictions: "no.smoking" });
    const cleared = ok(await gql(writer.token, "mutation { updateMyHosting(offers: [], restrictions: []) { standardOffers restrictions } }")).updateMyHosting;
    expect(cleared).toEqual({ standardOffers: null, restrictions: null });
    expect(code(await gql(writer.token, "mutation { updateMyHosting(hostingInterest: 11) { id } }"))).toBe("BAD_USER_INPUT");
  });

  it("writes one comment per member, mails it, and locks negative ones", async () => {
    const WRITE =
      "mutation($to:Int!,$q:CommentQuality!,$t:String!) { writeComment(toMemberId:$to, quality:$q, relations:[HOSTED_ME, FRIENDS], text:$t) { id quality relations comment allowEdit adminAction } }";
    expect(code(await gql(writer.token, WRITE, { to: writer.id, q: "POSITIVE", t: "Me!" }))).toBe("BAD_USER_INPUT");
    expect(code(await gql(writer.token, WRITE, { to: subject.id, q: "POSITIVE", t: "Call me on 0123 456 789" }))).toBe("BAD_USER_INPUT");
    expect(code(await gql(writer.token, WRITE, { to: subject.id, q: "POSITIVE", t: "Mail a@b.org" }))).toBe("BAD_USER_INPUT");

    const first = ok(await gql(writer.token, WRITE, { to: subject.id, q: "POSITIVE", t: "A great host!" })).writeComment;
    expect(first).toMatchObject({ quality: "positive", relations: "hosted_me,friends", comment: "A great host!", allowEdit: 1, adminAction: "NothingNeeded" });
    const [mail] = await mails();
    expect(mail).toMatchObject({
      template: "comment.notification.new",
      from: { address: "noreply@bewelcome.org", name: "BeWelcome - member-9" },
      to: { name: "member-6" },
      subject: "New profile comment",
    });
    expect(mail!.html).toContain("A great host!");

    // The second call changes the same comment
    const second = ok(await gql(writer.token, WRITE, { to: subject.id, q: "NEGATIVE", t: "Changed my mind." })).writeComment;
    expect(second).toMatchObject({ id: first.id, quality: "negative", allowEdit: 0, adminAction: "AdminCommentMustCheck" });
    expect((await mails()).map((m) => m.template)).toEqual(["comment.notification.update"]);
    expect(code(await gql(writer.token, WRITE, { to: subject.id, q: "POSITIVE", t: "Sorry" }))).toBe("FORBIDDEN");
  });
});
