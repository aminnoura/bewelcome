import "dotenv/config";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name} (see .env.example)`);
  return value;
}

const jwtSecret = required("JWT_SECRET");
if (jwtSecret.length < 32) throw new Error("JWT_SECRET must be at least 32 characters");

const production = process.env.NODE_ENV === "production";

export const config = {
  production,
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: required("DATABASE_URL"),
  jwtSecret: new TextEncoder().encode(jwtSecret),
  jwtTtl: process.env.JWT_TTL ?? "30d",
  introspection: !production || process.env.GRAPHQL_INTROSPECTION === "true",
  /** Upper bound for `take` on every list field. */
  maxPageSize: 100,
  defaultPageSize: 20,
  /** Login attempts per client address per minute (rox: RATE_LIMIT_LOGIN_IP). */
  loginRateLimitPerIp: Number(process.env.RATE_LIMIT_LOGIN_IP ?? 25),
  /** Members without a positive comment: new conversations / hosting requests per hour and day (rox .env). */
  newMemberLimits: {
    messages: {
      perHour: Number(process.env.new_members_messages_per_hour ?? 5),
      perDay: Number(process.env.new_members_messages_per_day ?? 10),
    },
    requests: {
      perHour: Number(process.env.new_members_requests_per_hour ?? 5),
      perDay: Number(process.env.new_members_requests_per_day ?? 10),
    },
  },
  /** Deepest selection-set nesting a query may use. */
  maxQueryDepth: 10,
  /** Notification emails. Addresses as in rox's .env (MAILER_*_ADDRESS). */
  mail: {
    /** e.g. smtp://127.0.0.1:1025 (MailPit). Without it, mails are only logged. */
    smtpUrl: process.env.SMTP_URL || null,
    /** The rox website the links in mails point to. */
    siteUrl: (process.env.SITE_URL || (production ? "https://www.bewelcome.org" : "http://localhost")).replace(/\/+$/, ""),
    messageAddress: process.env.MAILER_MESSAGE_ADDRESS || "message@bewelcome.org",
    groupAddress: process.env.MAILER_GROUP_ADDRESS || "group@bewelcome.org",
    forumAddress: process.env.MAILER_FORUM_ADDRESS || "forum@bewelcome.org",
    noReplyAddress: process.env.MAILER_NO_REPLY_ADDRESS || "noreply@bewelcome.org",
    passwordAddress: process.env.MAILER_PASSWORD_ADDRESS || "password@bewelcome.org",
    signupAddress: process.env.MAILER_SIGNUP_ADDRESS || "signup@bewelcome.org",
    /** Where reset links lead, with {username} and {token}; default: rox's /resetpassword page. */
    passwordResetUrl: process.env.PASSWORD_RESET_URL || null,
    /** Feedback of members who delete their account goes here (rox: MAILER_ACCOUNT_FEEDBACK_ADDRESS). */
    accountFeedbackAddress: process.env.MAILER_ACCOUNT_FEEDBACK_ADDRESS || "account@bewelcome.org",
  },
  /** This service's own address, for links it serves itself (avatars). */
  publicUrl: (process.env.PUBLIC_URL || `http://localhost:${Number(process.env.PORT ?? 4000)}`).replace(/\/+$/, ""),
  /**
   * rox's data folder (rox: %data_directory%): avatars are in user/avatars/<id>_original, as rox
   * keeps them. Locally backend/data (the php container mounts backend/ at /srv/bewelcome).
   */
  dataDir: process.env.ROX_DATA_DIR || new URL("../../backend/data", import.meta.url).pathname,
  /** Manticore's HTTP API (rox: MANTICORE_HOST, port 9308) for the forum and message search. Empty: no indexing. */
  manticoreUrl: (process.env.MANTICORE_URL ?? (production ? "" : "http://127.0.0.1:9308")).replace(/\/+$/, ""),
  push: {
    /** rox's VAPID keys (WEB_PUSH_VAPID_*): pushes to the browsers members subscribed on the website. */
    vapidSubject: process.env.WEB_PUSH_VAPID_SUBJECT || "",
    vapidPublicKey: process.env.WEB_PUSH_VAPID_PUBLIC_KEY || "",
    vapidPrivateKey: process.env.WEB_PUSH_VAPID_PRIVATE_KEY || "",
    /** Expo's push service, for the app. EXPO_PUSH=off stops it (tests). */
    expoEnabled: process.env.EXPO_PUSH !== "off",
    expoAccessToken: process.env.EXPO_ACCESS_TOKEN || "",
  },
  /**
   * rox's APP_SECRET, to sign links to rox's own pages as rox does (the agora's "stop these mails"
   * link). Without it, this server signs and serves such links itself.
   */
  roxAppSecret: process.env.ROX_APP_SECRET || "",
  /** The app's web build (`expo export -p web`), served at / next to the API. Empty: none. */
  webDir: process.env.WEB_DIR || "",
  /** Run the scheduled jobs (notification mails, digests, data retention) inside the server. */
  runJobs: process.env.RUN_JOBS === "true",
};
