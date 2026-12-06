/**
 * Sign-up, email confirmation, the setup after it and passwords, as rox does them
 * (backend/src/Controller/{Signup,Password}Controller.php, Model/{Signup,Password}Model.php):
 *
 * 1. signup: the member is created with status MailToConfirm and a registration key, joins the
 *    BeWelcome group, gets the welcome message from bwadmin and the confirmation mail.
 * 2. confirmEmail(key): MailConfirmed, or Active when the setup was already done.
 * 3. completeSignup: name, birth date, gender, languages, place, hosting, notification choices.
 *    Active when the key is given (or the address was confirmed), otherwise Activated.
 *
 * Passwords are stored as rox stores them: bcrypt with cost 13 and the `$2y$` prefix.
 */
import { randomBytes, randomInt } from "node:crypto";
import bcrypt from "bcryptjs";
import type { Db } from "../db.ts";
import type { Viewer } from "../auth/viewer.ts";
import { verifyPassword } from "../auth/passwords.ts";
import { LoginThrottle } from "../auth/rateLimit.ts";
import { badInput, forbidden } from "../context.ts";
import { config } from "../config.ts";
import { textToHtml } from "./messaging.ts";
import { accountDeletionFeedbackMail, deliverLater, emailChangeMail, passwordResetMail, signupMail } from "../mail/notifications.ts";
import { translator } from "../mail/translate.ts";
import { indexMessage } from "../search/manticore.ts";
import { GraphQLError } from "graphql";

/** rox's username.pattern, anchored at the end too (rox only checks the start). */
export const USERNAME_PATTERN = /^[a-z](?!.*[-_.][-_.])[a-z0-9-._]{2,18}[a-z0-9]$/i;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD = 8;
/** bcrypt only reads 72 bytes. */
const MAX_PASSWORD_BYTES = 72;
/** rox: a reset link works for 2 days. */
const RESET_VALID_DAYS = 2;
/** rox: one reset mail an hour for a member; asking again later replaces the link sent before. */
const RESET_INTERVAL_MS = 3_600_000;
const BEWELCOME_GROUP = 0;
/** Member::DEFAULT_HIDDEN: name, gender, age and address hidden. */
const DEFAULT_HIDDEN = 1 | 2 | 4 | 16;

export const PREFERENCES = {
  newsletters: "PreferenceAcceptNewsByMail",
  localEvents: "PreferenceLocalEvent",
  trips: "TripsNotifications",
  activities: "ActivitiesNotifications",
} as const;
export const NOTIFICATION_FREQUENCIES = ["Never", "Immediately", "Daily", "Weekly", "Monthly"] as const;
export type NotificationFrequency = (typeof NOTIFICATION_FREQUENCIES)[number];

// rox: RATE_LIMIT_SIGNUP_IP per hour; 3 confirmation mails per member and hour.
const signupThrottle = new LoginThrottle(Number(process.env.RATE_LIMIT_SIGNUP_IP ?? 10), 3_600_000);
const resendThrottle = new LoginThrottle(3, 3_600_000);
const resetThrottle = new LoginThrottle(config.loginRateLimitPerIp, 60_000);

function rateLimited(message: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code: "RATE_LIMITED" } });
}

export function checkNewPassword(password: string): void {
  if (password.length < MIN_PASSWORD) throw badInput(`Passwords need at least ${MIN_PASSWORD} characters.`);
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) throw badInput("Passwords can be at most 72 bytes long.");
}

/** A bcrypt hash as PHP writes it (Symfony's "auto" hasher, cost 13). */
export async function hashPassword(password: string): Promise<string> {
  const hash = await bcrypt.hash(password, process.env.NODE_ENV === "test" ? 4 : 13);
  return hash.replace(/^\$2[ab]\$/, "$2y$");
}

/** rox's registration key: nanoid-style, 16 characters. */
function registrationKey(): string {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-";
  let key = "";
  for (let i = 0; i < 16; i++) key += alphabet[randomInt(alphabet.length)];
  return key;
}

async function usernameOrEmailTaken(db: Db, username: string, email: string): Promise<boolean> {
  const n = await db.member.count({ where: { OR: [{ Username: username }, { Email: email }, { NewEmail: email }] } });
  return n > 0;
}

export async function signup(
  db: Db,
  clientAddress: string,
  args: { username: string; email: string; password: string; locale?: string | null; acceptTerms: boolean },
): Promise<number> {
  if (!signupThrottle.attempt(clientAddress)) throw rateLimited("Too many sign-ups from this address. Try again later.");
  const username = args.username.trim();
  const email = args.email.trim();
  if (!args.acceptTerms) throw badInput("Accept the terms of use and the privacy policy to sign up.");
  if (!USERNAME_PATTERN.test(username)) {
    throw badInput(
      "Usernames have 4 to 20 letters, digits, '-', '_' or '.': they start with a letter, end with a letter or digit, and have no two punctuation marks in a row.",
    );
  }
  if (/^retired_/i.test(username)) throw badInput("This username is reserved.");
  if (!EMAIL_PATTERN.test(email) || email.length > 255) throw badInput("Enter a valid email address.");
  checkNewPassword(args.password);
  // rox: one message for both, so the form doesn't tell which addresses are members.
  if (await usernameOrEmailTaken(db, username, email)) throw badInput("This username or email address can't be used.");

  let locale = (args.locale ?? "en").trim().toLowerCase() || "en";
  if (locale !== "en" && !(await db.language.findUnique({ where: { ShortCode: locale } }))) locale = "en";

  const passwordHash = await hashPassword(args.password);
  const key = registrationKey();
  const now = new Date();
  const admin = await db.member.findUnique({ where: { Username: "bwadmin" }, select: { id: true, Locale: true } });
  const welcomeGroup = await db.group.findUnique({ where: { id: BEWELCOME_GROUP }, select: { id: true } });
  const t = await translator(db, locale, ["signup.welcome.subject", "signup.welcome.body"]);

  let welcomeMessageId: number | null = null;
  const member = await db.$transaction(async (tx) => {
    const m = await tx.member.create({
      data: {
        Username: username,
        Email: email,
        Locale: locale,
        Status: "MailToConfirm",
        PassWord: passwordHash,
        RegistrationKey: key,
        Reminders: 0,
        HideAttribute: DEFAULT_HIDDEN,
        MaxGuests: 1,
        Gender: "other",
        bewelcomed: 0,
        created: now,
      },
    });
    const languages = locale === "en" ? ["en"] : ["en", locale];
    await tx.member_translation.createMany({
      data: languages.map((l) => ({ locale: l, field: "ProfileLanguage", content: l, object_id: m.id })),
    });
    if (welcomeGroup) {
      await tx.group_membership.create({
        data: { group_id: welcomeGroup.id, member_id: m.id, status: "In", notifications_enabled: 1, created: now, updated: now },
      });
    }
    if (admin) {
      const subject = await tx.subject.create({
        data: { subject: t("signup.welcome.subject", { username }, "Welcome to BeWelcome, {username}!") },
      });
      welcomeMessageId = (
        await tx.message.create({
        data: {
          created: now,
          status: "ToSend",
          folder: "Normal",
          spam_info: "NotSpam",
          message: t("signup.welcome.body", { username }, textToHtml(`Hi ${username},\n\nwelcome to BeWelcome!`)),
          sender_id: admin.id,
          receiver_id: m.id,
          initiator_id: admin.id,
          subject_id: subject.id,
        },
      })
      ).id;
    }
    return m;
  });
  deliverLater(`signup ${member.id}`, () => signupMail(db, member.id, false));
  if (welcomeMessageId) deliverLater(`index message ${welcomeMessageId}`, () => indexMessage(db, welcomeMessageId!));
  return member.id;
}

/** Confirms the email address with the key from the mail. */
export async function confirmEmail(db: Db, viewer: Viewer, key: string): Promise<string> {
  const member = await db.member.findUniqueOrThrow({ where: { id: viewer.id }, select: { RegistrationKey: true, Status: true } });
  if (member.RegistrationKey == null) throw badInput("Your email address is already confirmed.");
  if (key.trim() !== member.RegistrationKey) throw badInput("This isn't the key from the mail.");
  const status = member.Status === "Activated" ? "Active" : member.Status === "MailToConfirm" ? "MailConfirmed" : member.Status;
  await db.member.update({ where: { id: viewer.id }, data: { RegistrationKey: null, Status: status, updated: new Date() } });
  return status;
}

export async function resendConfirmation(db: Db, viewer: Viewer): Promise<boolean> {
  const member = await db.member.findUniqueOrThrow({ where: { id: viewer.id }, select: { RegistrationKey: true } });
  if (member.RegistrationKey == null) throw badInput("Your email address is already confirmed.");
  if (!resendThrottle.attempt(`member-${viewer.id}`)) throw rateLimited("We've sent this mail a few times already. Try again in an hour.");
  deliverLater(`resent ${viewer.id}`, () => signupMail(db, viewer.id, true));
  return true;
}

export interface SignupDetails {
  name: string;
  shortName?: string | null;
  birthDate: Date;
  gender: "male" | "female" | "other";
  motherTongues: string[];
  geonameId: number;
  latitude?: number | null;
  longitude?: number | null;
  accommodation: "yes" | "no";
  hostingInterest?: number | null;
  newsletters: boolean;
  localEvents: boolean;
  tripNotifications: NotificationFrequency;
  activityNotifications: NotificationFrequency;
  registrationKey?: string | null;
}

/** The second step of the sign-up (rox: /members/{username}/finalize). */
export async function completeSignup(db: Db, viewer: Viewer, d: SignupDetails): Promise<string> {
  const member = await db.member.findUniqueOrThrow({ where: { id: viewer.id }, select: { Status: true, RegistrationKey: true } });
  if (member.Status !== "MailToConfirm" && member.Status !== "MailConfirmed") throw forbidden("Your account is already set up.");

  const name = d.name.trim();
  if (!name) throw badInput("Enter your name.");
  const today = new Date();
  const adult = new Date(Date.UTC(today.getUTCFullYear() - 18, today.getUTCMonth(), today.getUTCDate()));
  const oldest = new Date(Date.UTC(today.getUTCFullYear() - 120, today.getUTCMonth(), today.getUTCDate()));
  if (!(d.birthDate < adult)) throw badInput("Members must be at least 18 years old.");
  if (!(d.birthDate > oldest)) throw badInput("Enter your real birth date.");
  if (!["male", "female", "other"].includes(d.gender)) throw badInput("Choose a gender.");
  if (d.hostingInterest != null && (!Number.isInteger(d.hostingInterest) || d.hostingInterest < 0 || d.hostingInterest > 10)) {
    throw badInput("Hosting interest goes from 0 to 10.");
  }
  if (d.accommodation === "yes" && d.hostingInterest === 0) throw badInput("You host, so your hosting interest can't be 0.");
  for (const f of [d.tripNotifications, d.activityNotifications]) {
    if (!NOTIFICATION_FREQUENCIES.includes(f)) throw badInput("Unknown notification setting.");
  }
  const key = d.registrationKey?.trim() || null;
  if (key != null && key !== member.RegistrationKey) throw badInput("This isn't the key from the mail.");

  const tongues = [...new Set(d.motherTongues.map((s) => s.trim()).filter(Boolean))];
  if (tongues.length === 0) throw badInput("Choose at least one mother tongue.");
  const languages = await db.language.findMany({
    where: { ShortCode: { in: tongues }, OR: [{ IsSpokenLanguage: 1 }, { IsSignLanguage: 1 }] },
  });
  if (languages.length !== tongues.length) throw badInput("Unknown language.");
  // location.coordinates is a POINT(longitude latitude), which Prisma can't read.
  const [location] = await db.$queryRaw<{ id: number; lat: number | null; lng: number | null }[]>`
    SELECT geoname_id AS id, ST_Y(coordinates) AS lat, ST_X(coordinates) AS lng FROM location WHERE geoname_id = ${d.geonameId}`;
  if (!location) throw badInput("Choose your place from the list.");

  const prefs = await db.preferences.findMany({ where: { codeName: { in: Object.values(PREFERENCES) } } });
  const prefId = (codename: string) => prefs.find((p) => p.codeName === codename)?.id;

  // Without the key: Activated, and Active once the address is confirmed (rox: updateMember).
  const confirmed = key != null || member.RegistrationKey == null || member.Status === "MailConfirmed";
  const status = confirmed ? "Active" : "Activated";
  const now = new Date();
  await db.$transaction(async (tx) => {
    await tx.member.update({
      where: { id: viewer.id },
      data: {
        Name: name,
        ShortName: d.shortName?.trim() || null,
        BirthDate: d.birthDate,
        Gender: d.gender,
        Accommodation: d.accommodation,
        HostingInterest: d.hostingInterest ?? null,
        Status: status,
        ...(confirmed ? { RegistrationKey: null } : {}),
        updated: now,
      },
    });
    await tx.address.create({
      data: {
        active: 1,
        member_id: viewer.id,
        location: location.id,
        latitude: d.latitude ?? location.lat,
        longitude: d.longitude ?? location.lng,
      },
    });
    const translations = await tx.member_translation.findMany({ where: { object_id: viewer.id, field: "ProfileLanguage" } });
    for (const lang of languages) {
      if (lang.IsWrittenLanguage && !translations.some((t) => t.locale === lang.ShortCode)) {
        await tx.member_translation.create({
          data: { locale: lang.ShortCode, field: "ProfileLanguage", content: lang.ShortCode, object_id: viewer.id },
        });
      }
      await tx.member_language_level.upsert({
        where: { member_id_language_level: { member_id: viewer.id, language: lang.ShortCode, level: "mother.tongue" } },
        create: { member_id: viewer.id, language: lang.ShortCode, level: "mother.tongue" },
        update: {},
      });
    }
    const values: [string, string][] = [
      [PREFERENCES.newsletters, d.newsletters ? "Yes" : "No"],
      [PREFERENCES.localEvents, d.localEvents ? "Yes" : "No"],
      [PREFERENCES.trips, d.tripNotifications],
      [PREFERENCES.activities, d.activityNotifications],
    ];
    for (const [codename, value] of values) {
      const id = prefId(codename);
      if (id == null) continue;
      await tx.memberspreferences.deleteMany({ where: { IdMember: viewer.id, IdPreference: id } });
      await tx.memberspreferences.create({ data: { IdMember: viewer.id, IdPreference: id, Value: value, created: now, updated: now } });
    }
  });
  return status;
}

/**
 * Sends a reset link (rox: /resetpassword). Always answers true, so it doesn't tell which
 * usernames and addresses are members; unknown members, and members who asked less than an hour
 * ago (their first link stays good), get nothing. A later request replaces the link sent before.
 */
export async function requestPasswordReset(db: Db, clientAddress: string, usernameOrEmail: string): Promise<boolean> {
  if (!resetThrottle.attempt(clientAddress)) throw rateLimited("Too many requests. Try again in a minute.");
  const identifier = usernameOrEmail.trim();
  if (!identifier) throw badInput("Enter your username or email address.");
  const matches = await db.member.findMany({
    where: { OR: [{ Username: identifier }, { Email: identifier }] },
    select: { id: true, Status: true },
    take: 2,
  });
  if (matches.length !== 1) return true;
  const member = matches[0]!;
  if (["Banned", "SuspendedBeta", "AskToLeave", "Rejected", "Buggy", "TakenOut"].includes(member.Status)) return true;

  const previous = await db.passwordreset.findFirst({ where: { member_id: member.id } });
  if (previous && Date.now() - previous.generated.getTime() < RESET_INTERVAL_MS) return true;

  const token = randomBytes(32).toString("hex");
  await db.$transaction([
    db.passwordreset.deleteMany({ where: { member_id: member.id } }),
    db.passwordreset.create({ data: { member_id: member.id, token, generated: new Date() } }),
  ]);
  deliverLater(`password reset ${member.id}`, () => passwordResetMail(db, member.id, token));
  return true;
}

/** Sets a new password with the token from the reset mail. */
export async function resetPassword(db: Db, args: { username: string; token: string; password: string }): Promise<number> {
  const invalid = () => badInput("This reset link is invalid or has expired. Ask for a new one.");
  if (!/^[a-f0-9]{64}$/.test(args.token)) throw invalid();
  const member = await db.member.findUnique({ where: { Username: args.username.trim() }, select: { id: true } });
  if (!member) throw invalid();
  const reset = await db.passwordreset.findFirst({ where: { member_id: member.id, token: args.token } });
  if (!reset || Date.now() - reset.generated.getTime() >= (RESET_VALID_DAYS + 1) * 86_400_000) throw invalid();
  checkNewPassword(args.password);
  const PassWord = await hashPassword(args.password);
  await db.$transaction([
    db.member.update({ where: { id: member.id }, data: { PassWord, updated: new Date() } }),
    db.passwordreset.deleteMany({ where: { member_id: member.id } }),
  ]);
  return member.id;
}

/** Changes the viewer's password; their other tokens stop working. */
export async function changePassword(db: Db, viewer: Viewer, args: { currentPassword: string; newPassword: string }): Promise<void> {
  const member = await db.member.findUniqueOrThrow({ where: { id: viewer.id }, select: { PassWord: true } });
  if (!(await verifyPassword(member.PassWord, args.currentPassword))) {
    throw new GraphQLError("Your current password is wrong.", { extensions: { code: "INVALID_CREDENTIALS" } });
  }
  checkNewPassword(args.newPassword);
  const PassWord = await hashPassword(args.newPassword);
  await db.member.update({ where: { id: viewer.id }, data: { PassWord, updated: new Date() } });
}

/**
 * rox's account email page: with the current password, a new address that no member uses waits in
 * NewEmail until the member confirms it with the key mailed to it (confirmEmailChange). Not while
 * the sign-up address isn't confirmed yet.
 */
export async function requestEmailChange(db: Db, viewer: Viewer, args: { email: string; password: string }): Promise<boolean> {
  const member = await db.member.findUniqueOrThrow({ where: { id: viewer.id }, select: { PassWord: true, Email: true, Status: true } });
  if (!(await verifyPassword(member.PassWord, args.password))) {
    throw new GraphQLError("Your password is wrong.", { extensions: { code: "INVALID_CREDENTIALS" } });
  }
  // rox's Member::hasUnconfirmedEmail
  if (member.Status === "MailToConfirm" || member.Status === "Activated") {
    throw badInput("Please confirm your current email address first.");
  }
  const email = args.email.trim();
  if (!EMAIL_PATTERN.test(email) || email.length > 255) throw badInput("Enter a valid email address.");
  const taken = await db.member.count({ where: { OR: [{ Email: email }, { NewEmail: email }] } });
  if (email.toLowerCase() === member.Email.toLowerCase() || taken > 0) throw badInput("This email address can't be used.");
  const key = registrationKey();
  await db.member.update({ where: { id: viewer.id }, data: { NewEmail: email, RegistrationKey: key, updated: new Date() } });
  deliverLater(`email change ${viewer.id}`, () => emailChangeMail(db, viewer.id, email, key));
  return true;
}

/** rox's changeEmailAddress: the key from the mail makes the new address the member's. Returns it. */
export async function confirmEmailChange(db: Db, viewer: Viewer, key: string): Promise<string> {
  const member = await db.member.findUniqueOrThrow({ where: { id: viewer.id }, select: { NewEmail: true, RegistrationKey: true } });
  if (!member.NewEmail || !member.RegistrationKey) throw badInput("There is no new email address to confirm.");
  if (key.trim() !== member.RegistrationKey) throw badInput("This key isn't right. Check the mail we sent to your new address.");
  await db.member.update({
    where: { id: viewer.id },
    data: { Email: member.NewEmail, NewEmail: null, RegistrationKey: null, updated: new Date() },
  });
  return member.NewEmail;
}

/**
 * rox's retireProfile, with the password as on its delete page: the account ends now (status
 * AskToLeave: no more logins), feedback goes to the account team, and the private data goes with
 * the data-retention job a year after the last activity, or with its next run when `removeDataNow`.
 */
export async function deleteMyAccount(
  db: Db,
  viewer: Viewer,
  args: { password: string; feedback?: string | null; removeDataNow?: boolean | null },
): Promise<boolean> {
  const member = await db.member.findUniqueOrThrow({ where: { id: viewer.id }, select: { PassWord: true } });
  if (!(await verifyPassword(member.PassWord, args.password))) {
    throw new GraphQLError("Your password is wrong.", { extensions: { code: "INVALID_CREDENTIALS" } });
  }
  const feedback = (args.feedback ?? "").trim().slice(0, 10_000);
  await db.member.update({
    where: { id: viewer.id },
    data: {
      Status: "AskToLeave",
      updated: new Date(),
      ...(args.removeDataNow ? { LastActive: new Date(Date.now() - 366 * 86_400_000) } : {}),
    },
  });
  // no more pushes to the member's phones
  await db.api_push_device.deleteMany({ where: { member_id: viewer.id } });
  if (feedback) deliverLater(`deletion feedback ${viewer.id}`, () => accountDeletionFeedbackMail(db, viewer.id, feedback));
  return true;
}
