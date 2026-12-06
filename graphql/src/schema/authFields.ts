import {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLError,
  GraphQLFloat,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLString,
  type GraphQLFieldConfigMap,
} from "graphql";
import { config } from "../config.ts";
import type { Context } from "../context.ts";
import type { Viewer } from "../auth/viewer.ts";
import { loadViewer } from "../auth/viewer.ts";
import { loginRefusal } from "../auth/memberStatus.ts";
import { passwordFingerprint, verifyPassword } from "../auth/passwords.ts";
import { issueToken } from "../auth/tokens.ts";
import { LoginThrottle } from "../auth/rateLimit.ts";
import { DateTimeScalar } from "./scalars.ts";
import type { ExtraFields } from "./build.ts";
import { requireViewer } from "../context.ts";
import type { Db } from "../db.ts";
import {
  NOTIFICATION_FREQUENCIES,
  changePassword,
  completeSignup,
  confirmEmail,
  requestPasswordReset,
  resendConfirmation,
  resetPassword,
  signup,
  type SignupDetails,
} from "../member/account.ts";

// Same limits as rox (backend/config/packages/rate_limiter.yaml).
const memberThrottle = new LoginThrottle(10, 15 * 60_000);
const addressThrottle = new LoginThrottle(config.loginRateLimitPerIp, 60_000);

const REFUSALS = {
  BANNED: "This account is banned.",
  SUSPENDED: "This account is suspended.",
  EXPIRED: "This account was closed at the member's request.",
  DENIED: "This account can't log in (it may still need to be activated).",
} as const;

/** A fresh token for the member, as login returns it. */
async function authPayload(db: Db, memberId: number) {
  const viewer = await loadViewer(db, memberId);
  if (!viewer) throw invalidCredentials();
  const { token, expiresAt } = await issueToken({ memberId: viewer.id, pwf: passwordFingerprint(viewer.passwordHash) });
  const { passwordHash: _p, ...publicViewer } = viewer;
  return { token, expiresAt, viewer: publicViewer };
}

const Frequency = new GraphQLEnumType({
  name: "NotificationFrequency",
  values: Object.fromEntries(NOTIFICATION_FREQUENCIES.map((f) => [f.toUpperCase(), { value: f }])),
});
const Gender = new GraphQLEnumType({
  name: "Gender",
  values: { MALE: { value: "male" }, FEMALE: { value: "female" }, OTHER: { value: "other" } },
});

const SignupDetailsInput = new GraphQLInputObjectType({
  name: "SignupDetailsInput",
  description: "The second step of the sign-up (rox: finish setup).",
  fields: () => ({
    name: { type: new GraphQLNonNull(GraphQLString) },
    shortName: { type: GraphQLString },
    birthDate: { type: new GraphQLNonNull(DateTimeScalar), description: "At least 18 years ago." },
    gender: { type: new GraphQLNonNull(Gender) },
    motherTongues: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))), description: "Language short codes (`language.ShortCode`)." },
    geonameId: { type: new GraphQLNonNull(GraphQLInt), description: "Where the member lives: a `location.geoname_id`." },
    latitude: { type: GraphQLFloat, description: "Defaults to the place's coordinates." },
    longitude: { type: GraphQLFloat },
    accommodation: { type: new GraphQLNonNull(GraphQLString), description: "`yes` or `no`." },
    hostingInterest: { type: GraphQLInt, description: "0–10." },
    newsletters: { type: new GraphQLNonNull(GraphQLBoolean) },
    localEvents: { type: new GraphQLNonNull(GraphQLBoolean) },
    tripNotifications: { type: Frequency, defaultValue: "Never" },
    activityNotifications: { type: Frequency, defaultValue: "Never" },
    registrationKey: { type: GraphQLString, description: "The key from the confirmation mail, if the member has it already." },
  }),
});

function invalidCredentials(): GraphQLError {
  return new GraphQLError("Invalid username or password.", { extensions: { code: "INVALID_CREDENTIALS" } });
}

export function authFields(): ExtraFields {
  let ViewerType: GraphQLObjectType<Viewer, Context> | null = null;
  let AuthPayload: GraphQLObjectType | null = null;

  const types = (objectTypes: Map<string, GraphQLObjectType>) => {
    if (!ViewerType) {
      ViewerType = new GraphQLObjectType<Viewer, Context>({
        name: "Viewer",
        description: "The logged-in member.",
        fields: {
          id: { type: new GraphQLNonNull(GraphQLInt) },
          username: { type: new GraphQLNonNull(GraphQLString) },
          rights: {
            type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))),
            description: "Volunteer rights held with a level above 0.",
          },
          isAdmin: { type: new GraphQLNonNull(GraphQLBoolean), description: "Holds the Admin right: may use the write mutations." },
          member: {
            type: objectTypes.get("member")!,
            resolve: (viewer, _a, ctx) => ctx.db.member.findUnique({ where: { id: viewer.id } }),
          },
        },
      });
      AuthPayload = new GraphQLObjectType({
        name: "AuthPayload",
        fields: {
          token: { type: new GraphQLNonNull(GraphQLString), description: "Send as `Authorization: Bearer <token>`." },
          expiresAt: { type: new GraphQLNonNull(DateTimeScalar) },
          viewer: { type: new GraphQLNonNull(ViewerType) },
        },
      });
    }
    return { ViewerType: ViewerType!, AuthPayload: AuthPayload! };
  };

  return {
    query: (objectTypes): GraphQLFieldConfigMap<unknown, Context> => ({
      me: {
        type: types(objectTypes).ViewerType,
        description: "The member the bearer token belongs to; null without a valid token.",
        resolve: (_root, _args, ctx) => ctx.viewer,
      },
    }),
    mutation: (objectTypes): GraphQLFieldConfigMap<unknown, Context> => ({
      login: {
        type: new GraphQLNonNull(types(objectTypes).AuthPayload),
        description: "Exchanges a BeWelcome username (or email address) and password for a bearer token.",
        args: {
          username: { type: new GraphQLNonNull(GraphQLString) },
          password: { type: new GraphQLNonNull(GraphQLString) },
        },
        resolve: async (_root, args: { username: string; password: string }, ctx) => {
          const identifier = args.username.trim();
          const memberKey = identifier.toLowerCase();
          const allowed = [addressThrottle.attempt(ctx.clientAddress), memberThrottle.attempt(memberKey)];
          if (allowed.includes(false)) {
            throw new GraphQLError("Too many login attempts. Try again in a minute.", {
              extensions: { code: "RATE_LIMITED" },
            });
          }

          const matches = identifier
            ? await ctx.db.member.findMany({
                where: { OR: [{ Username: identifier }, { Email: identifier }] },
                select: { id: true, PassWord: true },
                take: 2,
              })
            : [];
          const candidate = matches.length === 1 ? matches[0] : undefined;
          const valid = await verifyPassword(candidate?.PassWord, args.password);
          if (!candidate || !valid) throw invalidCredentials();

          const viewer = await loadViewer(ctx.db, candidate.id);
          if (!viewer) throw invalidCredentials();
          const refusal = loginRefusal(viewer.status);
          if (refusal) throw new GraphQLError(REFUSALS[refusal], { extensions: { code: `ACCOUNT_${refusal}` } });

          memberThrottle.reset(memberKey);
          return authPayload(ctx.db, viewer.id);
        },
      },
      signup: {
        type: new GraphQLNonNull(types(objectTypes).AuthPayload),
        description:
          "Creates an account (status MailToConfirm) and sends the confirmation mail. Returns a token: the new member is logged in, " +
          "but can only use the account fully after `confirmEmail` and `completeSignup`.",
        args: {
          username: { type: new GraphQLNonNull(GraphQLString) },
          email: { type: new GraphQLNonNull(GraphQLString) },
          password: { type: new GraphQLNonNull(GraphQLString), description: "At least 8 characters." },
          locale: { type: GraphQLString, description: "Language of the account and its mails (default en)." },
          acceptTerms: { type: new GraphQLNonNull(GraphQLBoolean), description: "The terms of use and the privacy policy." },
        },
        resolve: async (_r, a: Parameters<typeof signup>[2], ctx) => authPayload(ctx.db, await signup(ctx.db, ctx.clientAddress, a)),
      },
      confirmEmail: {
        type: new GraphQLNonNull(GraphQLString),
        description: "Confirms the email address with the key from the mail. Returns the new status.",
        args: { key: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: (_r, a: { key: string }, ctx) => confirmEmail(ctx.db, requireViewer(ctx), a.key),
      },
      resendConfirmationEmail: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description: "Sends the confirmation mail again (3 times an hour at most).",
        resolve: (_r, _a, ctx) => resendConfirmation(ctx.db, requireViewer(ctx)),
      },
      completeSignup: {
        type: new GraphQLNonNull(GraphQLString),
        description: "The second step of the sign-up. Returns the new status: Active, or Activated until the address is confirmed.",
        args: { details: { type: new GraphQLNonNull(SignupDetailsInput) } },
        resolve: (_r, a: { details: SignupDetails }, ctx) => completeSignup(ctx.db, requireViewer(ctx), a.details),
      },
      requestPasswordReset: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description:
          "Mails a link to choose a new password. Always true, whether or not the member exists; at most one mail per member an hour; a new one replaces the link sent before.",
        args: { usernameOrEmail: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: (_r, a: { usernameOrEmail: string }, ctx) => requestPasswordReset(ctx.db, ctx.clientAddress, a.usernameOrEmail),
      },
      resetPassword: {
        type: new GraphQLNonNull(types(objectTypes).AuthPayload),
        description: "Sets a new password with the token from the reset link (valid for 2 days) and logs the member in.",
        args: {
          username: { type: new GraphQLNonNull(GraphQLString) },
          token: { type: new GraphQLNonNull(GraphQLString) },
          password: { type: new GraphQLNonNull(GraphQLString) },
        },
        resolve: async (_r, a: { username: string; token: string; password: string }, ctx) => {
          const id = await resetPassword(ctx.db, a);
          const viewer = await loadViewer(ctx.db, id);
          const refusal = viewer && loginRefusal(viewer.status);
          if (refusal) throw new GraphQLError(REFUSALS[refusal], { extensions: { code: `ACCOUNT_${refusal}` } });
          return authPayload(ctx.db, id);
        },
      },
      changePassword: {
        type: new GraphQLNonNull(types(objectTypes).AuthPayload),
        description: "Changes the password. Every other token of the member stops working; use the returned one.",
        args: {
          currentPassword: { type: new GraphQLNonNull(GraphQLString) },
          newPassword: { type: new GraphQLNonNull(GraphQLString) },
        },
        resolve: async (_r, a: { currentPassword: string; newPassword: string }, ctx) => {
          const viewer = requireViewer(ctx);
          await changePassword(ctx.db, viewer, a);
          return authPayload(ctx.db, viewer.id);
        },
      },
    }),
  };
}
