/**
 * Push notifications, as rox sends them (backend/src/Service/BrowserNotificationService.php,
 * PushGateway.php, BrowserPushPreferenceService.php), plus the app's own devices:
 *
 * - Browsers: the subscriptions members made on the website (browser_push_subscription), with
 *   rox's VAPID keys. The member's PreferenceBrowserNotifications decides: No (none), OpenOnly
 *   (kept for the open site to show, not pushed) or Always (pushed). Each notification is kept in
 *   browser_push_notification with a delivery per subscription, as rox keeps them.
 * - The app: Expo push tokens the app registered (api_push_device). Registering is the opt-in, so
 *   the browser preference doesn't apply.
 *
 * Pushes go out in the background (deliverLater) and never fail the action that caused them.
 */
import { sendNotification } from "web-push";
import type { Db } from "../db.ts";
import { config } from "../config.ts";
import { translator } from "../mail/translate.ts";

export type PushType = "message" | "request" | "invitation" | "forum" | "friendship";

export interface PushPayload {
  type: PushType;
  /** The member the push is about ("<username> sent you a message"). */
  senderUsername: string | null;
  /** A path on the rox website (/conversation/12), as rox's service worker opens it. */
  url: string;
}

/** rox's BrowserNotificationPayload titles. */
const TITLES: Record<PushType, [string, string]> = {
  message: ["browser.notification.message.title", "New message from {username}"],
  request: ["browser.notification.request.title", "Hosting request from {username}"],
  invitation: ["browser.notification.invitation.title", "Invitation from {username}"],
  forum: ["browser.notification.forum.title", "New forum post by {username}"],
  friendship: ["browser.notification.friendship.title", "{username} wants to be your friend"],
};

/** rox's SUPPORTED_PROVIDER_HOSTS / SUFFIXES: pushes go to the browser vendors' services only. */
const PUSH_HOSTS = ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"];
const PUSH_HOST_SUFFIXES = [".notify.windows.com", ".push.apple.com"];
export function isSupportedEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return false;
  const host = url.hostname.toLowerCase();
  return PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s));
}

const webPushConfigured = () => !!(config.push.vapidSubject && config.push.vapidPublicKey && config.push.vapidPrivateKey);

/** rox's BrowserPushPreferenceService: the member's value, or the preference's default. */
async function browserPreference(db: Db, memberId: number): Promise<"No" | "OpenOnly" | "Always"> {
  const pref = await db.preferences.findFirst({ where: { codeName: "PreferenceBrowserNotifications" } });
  if (!pref) return "No";
  const own = await db.memberspreferences.findFirst({ where: { IdMember: memberId, IdPreference: pref.id } });
  const value = own?.Value ?? pref.DefaultValue;
  return value === "Yes" || value === "Always" ? "Always" : value === "OpenOnly" ? "OpenOnly" : "No";
}

interface PushMessage {
  type: PushType;
  title: string;
  body: string;
  url: string;
}

async function message(db: Db, locale: string, payload: PushPayload): Promise<PushMessage> {
  const [key, fallback] = TITLES[payload.type];
  const t = await translator(db, locale, [key, "browser.notification.body"]);
  return {
    type: payload.type,
    title: t(key, { username: payload.senderUsername ?? "BeWelcome" }, fallback),
    body: t("browser.notification.body", {}, "Open BeWelcome to read it."),
    url: payload.url,
  };
}

/** Test hook: what was pushed, instead of sending. */
export const pushLog: { memberId: number; channel: "browser" | "app"; message: PushMessage }[] = [];
let captureOnly = process.env.NODE_ENV === "test";
export function capturePushes(on: boolean): void {
  captureOnly = on;
}

/** Pushes the notification to the member's browsers and app devices. */
export async function pushToMember(db: Db, receiverId: number, payload: PushPayload): Promise<void> {
  const receiver = await db.member.findUnique({ where: { id: receiverId }, select: { id: true, Locale: true } });
  if (!receiver) return;
  const msg = await message(db, receiver.Locale || "en", payload);
  await Promise.all([pushToBrowsers(db, receiver.id, payload, msg), pushToApp(db, receiver.id, msg)]);
}

async function pushToBrowsers(db: Db, memberId: number, payload: PushPayload, msg: PushMessage): Promise<void> {
  if (!webPushConfigured() && !captureOnly) return;
  const preference = await browserPreference(db, memberId);
  if (preference === "No") return;
  const now = new Date();
  const base = { member_id: memberId, type: payload.type, sender_username: payload.senderUsername, url: payload.url, attempts: 0, created: now };
  if (preference === "OpenOnly") {
    await db.browser_push_notification.create({ data: { ...base, status: "OpenOnly" } });
    return;
  }
  const subscriptions = await db.browser_push_subscription.findMany({ where: { member_id: memberId } });
  if (subscriptions.length === 0) return;
  const notification = await db.browser_push_notification.create({ data: { ...base, status: "Processing", attempts: 1 } });

  let sent = 0;
  for (const s of subscriptions) {
    let status = "Sent";
    let error: string | null = null;
    if (captureOnly) {
      pushLog.push({ memberId, channel: "browser", message: msg });
    } else if (!isSupportedEndpoint(s.endpoint)) {
      status = "Failed";
      error = "Invalid browser push endpoint.";
    } else {
      try {
        await sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.public_key, auth: s.auth_token } },
          JSON.stringify(msg),
          {
            TTL: 3600,
            timeout: 10_000,
            contentEncoding: (s.content_encoding as "aes128gcm" | "aesgcm" | null) ?? "aes128gcm",
            vapidDetails: { subject: config.push.vapidSubject, publicKey: config.push.vapidPublicKey, privateKey: config.push.vapidPrivateKey },
          },
        );
      } catch (err) {
        status = "Failed";
        const code = (err as { statusCode?: number }).statusCode;
        error = String((err as Error).message).slice(0, 255);
        // gone: the browser dropped the subscription (rox removes it too)
        if (code === 404 || code === 410) {
          await db.browser_push_notification_delivery.updateMany({ where: { subscription_id: s.id }, data: { subscription_id: null } });
          await db.browser_push_subscription.delete({ where: { id: s.id } });
        } else {
          await db.browser_push_subscription.update({ where: { id: s.id }, data: { last_error: error, updated: new Date() } });
        }
      }
    }
    if (status === "Sent") sent++;
    const stillThere = status === "Sent" || (await db.browser_push_subscription.count({ where: { id: s.id } })) > 0;
    await db.browser_push_notification_delivery.create({
      data: { notification_id: notification.id, subscription_id: stillThere ? s.id : null, status, attempts: 1, last_error: error, created: now, updated: new Date() },
    });
  }
  await db.browser_push_notification.update({
    where: { id: notification.id },
    data: { status: sent > 0 ? "Sent" : "Failed", updated: new Date() },
  });
}

const EXPO_TOKEN = /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]+\]$/;
export const isExpoToken = (token: string) => EXPO_TOKEN.test(token);

async function pushToApp(db: Db, memberId: number, msg: PushMessage): Promise<void> {
  const devices = await db.api_push_device.findMany({ where: { member_id: memberId } });
  if (devices.length === 0) return;
  if (captureOnly) {
    for (const _ of devices) pushLog.push({ memberId, channel: "app", message: msg });
    return;
  }
  if (!config.push.expoEnabled) return;
  const res = await fetch("https://exp.host/--/api/v2/push/send", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...(config.push.expoAccessToken ? { authorization: `Bearer ${config.push.expoAccessToken}` } : {}),
    },
    body: JSON.stringify(
      devices.map((d) => ({ to: d.token, title: msg.title, body: msg.body, sound: "default", data: { type: msg.type, url: msg.url } })),
    ),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => null)) as { data?: { status: string; message?: string; details?: { error?: string } }[] } | null;
  const tickets = body?.data ?? [];
  for (const [i, device] of devices.entries()) {
    const ticket = tickets[i];
    if (ticket?.status === "ok") {
      await db.api_push_device.update({ where: { id: device.id }, data: { last_seen: new Date(), last_error: null } });
    } else if (ticket?.details?.error === "DeviceNotRegistered") {
      // the app was removed or the token replaced
      await db.api_push_device.delete({ where: { id: device.id } });
    } else {
      const error = (ticket?.message ?? `Expo push failed (HTTP ${res.status})`).slice(0, 255);
      await db.api_push_device.update({ where: { id: device.id }, data: { last_error: error } });
    }
  }
}

/** Registers (or moves to this member) an app's Expo push token. */
export async function registerDevice(db: Db, memberId: number, token: string, platform: string): Promise<void> {
  const now = new Date();
  await db.api_push_device.upsert({
    where: { token },
    create: { member_id: memberId, token, platform, created: now, last_seen: now },
    update: { member_id: memberId, platform, last_seen: now, last_error: null },
  });
}

export async function unregisterDevice(db: Db, memberId: number, token: string): Promise<boolean> {
  const { count } = await db.api_push_device.deleteMany({ where: { member_id: memberId, token } });
  return count > 0;
}

