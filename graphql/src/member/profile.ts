/**
 * The member's own profile texts and comments on other members, as rox does them
 * (backend/src/Model/ProfileModel.php::handleField, Controller/CommentController.php,
 * Model/CommentModel.php).
 *
 * - Profile texts are kept per language in member_translation (field, locale, content). An
 *   empty text removes the row. Writing in a new language adds it to the profile languages.
 * - A member writes at most one comment about another member, not about themselves. Negative
 *   comments go to the safety team and can't be edited afterwards. The other member is mailed.
 */
import type { Db } from "../db.ts";
import type { Viewer } from "../auth/viewer.ts";
import { VISIBLE_MEMBER_STATUSES } from "../auth/memberStatus.ts";
import { badInput, forbidden } from "../context.ts";
import { requireActive, textToHtml } from "./messaging.ts";
import { commentNotification, deliverLater } from "../mail/notifications.ts";

/** GraphQL name -> member_translation.field (rox writes the capitalised form). */
export const PROFILE_TEXT_FIELDS = {
  aboutMe: "AboutMe",
  occupation: "Occupation",
  offerHosts: "OfferHosts",
  offerGuests: "OfferGuests",
  hobbies: "Hobbies",
  books: "Books",
  music: "Music",
  movies: "Movies",
  organizations: "Organizations",
  pastTrips: "PastTrips",
  plannedTrips: "PlannedTrips",
  pleaseBring: "PleaseBring",
  whereYouSleep: "WhereYouSleep",
  iLiveWith: "ILiveWith",
  maxLengthOfStay: "MaxLengthOfStay",
  houseRules: "HouseRules",
  additionalAccommodationInfo: "AdditionalAccommodationInfo",
  gettingThere: "GettingThere",
} as const;
export type ProfileTextKey = keyof typeof PROFILE_TEXT_FIELDS;
const MAX_TEXT = 20_000;

/** The profile texts of a member in one language, as plain HTML strings (null when empty). */
export async function profileTexts(db: Db, memberId: number, language: string): Promise<Record<ProfileTextKey, string | null>> {
  const rows = await db.member_translation.findMany({ where: { object_id: memberId, locale: language } });
  const byField = new Map(rows.map((r) => [r.field.toLowerCase(), r.content]));
  return Object.fromEntries(
    Object.entries(PROFILE_TEXT_FIELDS).map(([key, field]) => [key, byField.get(field.toLowerCase()) || null]),
  ) as Record<ProfileTextKey, string | null>;
}

/** The languages the member has written their profile in (ProfileLanguage rows), English first. */
export async function profileLanguages(db: Db, memberId: number): Promise<string[]> {
  const rows = await db.member_translation.findMany({ where: { object_id: memberId, field: "ProfileLanguage" }, select: { locale: true } });
  const langs = [...new Set(rows.map((r) => r.locale))];
  return ["en", ...langs.filter((l) => l !== "en").sort()];
}

export async function updateMyProfileTexts(
  db: Db,
  viewer: Viewer,
  language: string,
  texts: Partial<Record<ProfileTextKey, string | null>>,
): Promise<Record<ProfileTextKey, string | null>> {
  const locale = language.trim().toLowerCase();
  const lang = await db.language.findUnique({ where: { ShortCode: locale } });
  if (!lang || !lang.IsWrittenLanguage) throw badInput("Profiles can only be written in a written language.");

  await db.$transaction(async (tx) => {
    const existing = await tx.member_translation.findMany({ where: { object_id: viewer.id, locale } });
    const find = (field: string) => existing.find((r) => r.field.toLowerCase() === field.toLowerCase());
    if (!find("ProfileLanguage")) {
      await tx.member_translation.create({ data: { object_id: viewer.id, locale, field: "ProfileLanguage", content: locale } });
    }
    for (const [key, value] of Object.entries(texts) as [ProfileTextKey, string | null | undefined][]) {
      if (value === undefined) continue;
      const field = PROFILE_TEXT_FIELDS[key];
      const text = (value ?? "").trim();
      if (text.length > MAX_TEXT) throw badInput(`Profile texts can be at most ${MAX_TEXT} characters.`);
      const row = find(field);
      if (!text) {
        if (row) await tx.member_translation.delete({ where: { id: row.id } });
      } else if (row) {
        await tx.member_translation.update({ where: { id: row.id }, data: { field, content: textToHtml(text) } });
      } else {
        await tx.member_translation.create({ data: { object_id: viewer.id, locale, field, content: textToHtml(text) } });
      }
    }
    await tx.member.update({ where: { id: viewer.id }, data: { updated: new Date() } });
  });
  return profileTexts(db, viewer.id, locale);
}

/** Removes a profile language with its texts; English stays (rox: profile_delete_language). */
export async function deleteMyProfileLanguage(db: Db, viewer: Viewer, language: string): Promise<boolean> {
  const locale = language.trim().toLowerCase();
  if (locale === "en") throw badInput("The English profile can't be removed.");
  const { count } = await db.member_translation.deleteMany({ where: { object_id: viewer.id, locale } });
  return count > 0;
}

export const COMMENT_QUALITIES = ["positive", "neutral", "negative"] as const;
export type CommentQuality = (typeof COMMENT_QUALITIES)[number];
export const COMMENT_RELATIONS = [
  "was_my_guest",
  "hosted_me",
  "only_once",
  "family",
  "close_friend",
  "travelled_Together",
  "friends",
  "chatted",
] as const;
export type CommentRelation = (typeof COMMENT_RELATIONS)[number];

/** rox: comments with an email address or a phone number are refused. */
const EMAIL_IN_TEXT = /[._a-zA-Z0-9-]+@[._a-zA-Z0-9-]+/i;
const PHONE_IN_TEXT = /([0-9][. )-]*){8,}/;

/**
 * PHP's similar_text percentage: the longest common substring, then the same on both sides of
 * it. Texts are compared on their first 2000 characters, so it stays fast.
 */
export function similarity(a: string, b: string): number {
  const s1 = a.slice(0, 2000);
  const s2 = b.slice(0, 2000);
  const longest = (x: string, y: string): [number, number, number] => {
    let max = 0;
    let p1 = 0;
    let p2 = 0;
    let prev = new Uint16Array(y.length + 1);
    let cur = new Uint16Array(y.length + 1);
    for (let i = 1; i <= x.length; i++) {
      for (let j = 1; j <= y.length; j++) {
        cur[j] = x[i - 1] === y[j - 1] ? prev[j - 1]! + 1 : 0;
        // PHP keeps the first longest match
        if (cur[j]! > max) [max, p1, p2] = [cur[j]!, i - cur[j]!, j - cur[j]!];
      }
      [prev, cur] = [cur, prev];
    }
    return [max, p1, p2];
  };
  const sim = (x: string, y: string): number => {
    if (!x.length || !y.length) return 0;
    const [max, p1, p2] = longest(x, y);
    if (max === 0) return 0;
    return max + sim(x.slice(0, p1), y.slice(0, p2)) + sim(x.slice(p1 + max), y.slice(p2 + max));
  };
  if (s1.length + s2.length === 0) return 0;
  // Lengths this far apart can't be over 95% alike (all the spam check asks): skip the work.
  if ((2 * Math.min(s1.length, s2.length) * 100) / (s1.length + s2.length) <= 95) return 0;
  return (sim(s1, s2) * 2 * 100) / (s1.length + s2.length);
}

/** rox's checkCommentSpam: the same text over and over in a short time. */
async function looksLikeSpam(db: Db, viewer: Viewer, text: string): Promise<boolean> {
  const windows = [
    { ms: 2 * 60_000, count: 1 },
    { ms: 20 * 60_000, count: 5 },
    { ms: 6 * 3_600_000, count: 25 },
  ];
  for (const w of windows) {
    const written = await db.comment.findMany({
      where: { from_member_id: viewer.id, created: { gt: new Date(Date.now() - w.ms) } },
      select: { comment: true },
    });
    if (written.length < w.count) continue;
    const texts = [...written.map((c) => c.comment), text];
    let allSimilar = true;
    for (let i = 0; i < texts.length - 1 && allSimilar; i++) {
      for (let j = i + 1; j < texts.length; j++) {
        if (similarity(texts[i]!, texts[j]!) <= 95) {
          allSimilar = false;
          break;
        }
      }
    }
    if (allSimilar) return true;
  }
  return false;
}

/** Writes the viewer's comment about another member, or changes it. */
export async function writeComment(
  db: Db,
  viewer: Viewer,
  args: { toMemberId: number; quality: CommentQuality; relations: CommentRelation[]; text: string; newExperience?: boolean | null },
) {
  requireActive(viewer, "write comments");
  if (args.toMemberId === viewer.id) throw badInput("You can't write a comment about yourself.");
  const to = await db.member.findFirst({
    where: { id: args.toMemberId, Status: { in: [...VISIBLE_MEMBER_STATUSES] } },
    select: { id: true },
  });
  if (!to) throw badInput("No such member.");
  if (!COMMENT_QUALITIES.includes(args.quality)) throw badInput("Choose positive, neutral or negative.");
  const relations = [...new Set(args.relations)];
  if (relations.length === 0) throw badInput("Say how you know this member.");
  if (relations.some((r) => !COMMENT_RELATIONS.includes(r))) throw badInput("Unknown relation.");
  const text = args.text.trim();
  if (!text) throw badInput("Write the comment first.");
  if (text.length > 65_000) throw badInput("Comments can be at most 65000 characters.");

  const existing = await db.comment.findFirst({ where: { from_member_id: viewer.id, to_member_id: to.id } });
  const negative = args.quality === "negative";
  const now = new Date();

  if (!existing) {
    if ((await looksLikeSpam(db, viewer, text)) || EMAIL_IN_TEXT.test(text) || PHONE_IN_TEXT.test(text)) {
      throw badInput("Comments can't contain email addresses or phone numbers, or repeat the same text.");
    }
    const comment = await db.comment.create({
      data: {
        from_member_id: viewer.id,
        to_member_id: to.id,
        quality: args.quality,
        relations: relations.join(","),
        comment: text,
        created: now,
        admin_action: negative ? "AdminCommentMustCheck" : "NothingNeeded",
        show_to_other_members: 1,
        allow_edit: negative ? 0 : 1,
      },
    });
    deliverLater(`comment ${comment.id}`, () => commentNotification(db, comment.id, false));
    return comment;
  }

  if (!existing.allow_edit) throw forbidden("This comment can't be changed any more.");
  const changedQuality =
    (existing.quality !== "negative" && negative) || (existing.quality !== "positive" && args.quality === "positive");
  const comment = await db.comment.update({
    where: { id: existing.id },
    data: {
      quality: args.quality,
      relations: relations.join(","),
      comment: text,
      ...(args.newExperience || changedQuality ? { updated: now } : {}),
      ...(negative ? { admin_action: "AdminCommentMustCheck", allow_edit: 0 } : {}),
    },
  });
  if (comment.show_to_other_members) deliverLater(`comment ${comment.id}`, () => commentNotification(db, comment.id, true));
  return comment;
}
