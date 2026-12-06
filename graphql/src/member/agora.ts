/**
 * The agora's welcome notice, as rox sends it (backend/src/Command/SendAndPushNotificationsCommand.php
 * getWelcomeMembership, ForumSubscriptionController::agoraNotificationsOff): new members get the
 * BeWelcome forum's posts by mail through their membership of the BeWelcome group, and the first
 * such mail says so, with a link that switches them off without logging in. Once that mail went
 * out, group_membership.welcome_notice_sent is set.
 *
 * The link goes to rox's page, signed as rox signs it, when ROX_APP_SECRET is set; otherwise to
 * this server (/agora/notifications/off/<id>), signed with its own secret.
 */
import type { Db } from "../db.ts";
import { config } from "../config.ts";
import { checkQuery, signQuery, symfonySign } from "../auth/signedLinks.ts";

const BEWELCOME_GROUP = 0;
const YEAR_IN_WEEKS = 53;

/** The BeWelcome membership whose welcome notice this notification should carry, or null. */
export async function welcomeMembership(
  db: Db,
  notification: { receiver_id: number; subscription_table: string },
  threadGroupId: number,
): Promise<number | null> {
  if (notification.subscription_table !== "membersgroups" || threadGroupId !== BEWELCOME_GROUP) return null;
  const membership = await db.group_membership.findFirst({
    where: { group_id: BEWELCOME_GROUP, member_id: notification.receiver_id },
    select: { id: true, welcome_notice_sent: true },
  });
  return membership && !membership.welcome_notice_sent ? membership.id : null;
}

export async function markWelcomeSent(db: Db, membershipId: number): Promise<void> {
  await db.group_membership.update({ where: { id: membershipId }, data: { welcome_notice_sent: 1, updated: new Date() } });
}

/** The "stop these mails" link for the member; it works for a year (a link in a mail). */
export function agoraOffUrl(memberId: number): string {
  if (config.roxAppSecret) {
    const expires = new Date(Date.now() + 365 * 86_400_000);
    return symfonySign(`${config.mail.siteUrl}/forums/agora/notifications/off/${memberId}`, config.roxAppSecret, expires);
  }
  return `${config.publicUrl}/agora/notifications/off/${memberId}?${signQuery(`agora-off:${memberId}`, YEAR_IN_WEEKS)}`;
}

/** Checks a link of agoraOffUrl served here: the member, or null. */
export function verifyAgoraOffRequest(url: URL): number | null {
  const m = url.pathname.match(/^\/agora\/notifications\/off\/(\d+)$/);
  if (!m) return null;
  const memberId = Number(m[1]);
  return checkQuery(`agora-off:${memberId}`, url) ? memberId : null;
}

/** rox's setGroupNotifications(BeWelcome, member, false): only for a current membership. */
export async function agoraNotificationsOff(db: Db, memberId: number): Promise<boolean> {
  const { count } = await db.group_membership.updateMany({
    where: { group_id: BEWELCOME_GROUP, member_id: memberId, status: "In" },
    data: { notifications_enabled: 0, updated: new Date() },
  });
  return count > 0;
}
