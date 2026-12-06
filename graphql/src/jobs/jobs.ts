/**
 * The scheduled work rox's cron does (backend/src/Command), for what this service writes:
 *
 * - forum-notifications (send:notifications): mails the queued forum notifications, with a push
 *   to the followers of a thread.
 * - trip-digests daily|weekly|monthly (trips:notifications:send): one mail per host about the new
 *   trips near them in the period.
 * - activity-digests daily|weekly|monthly (activities:notifications:send): one mail per member
 *   about the new activities near them in the period.
 * - browser-push-retention (browser-push:retention): browser push records older than 7 days, and
 *   subscriptions not seen for a year.
 * - forum-lock-edit (forum:lock:edit): ends editing of posts older than 30 minutes that got a reply.
 * - data-retention (data:retention): removes the private data of members who left a year ago (or
 *   right away, when they asked for it).
 *
 * Each job holds a database lock while it runs (MariaDB GET_LOCK), so two servers or a server and
 * the CLI never run the same job at once. Run them with `npm run jobs -- <job>` from cron, or let
 * the server schedule them (RUN_JOBS=true, src/jobs/scheduler.ts).
 */
import { rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import type { Db } from "../db.ts";
import { Prisma } from "../generated/prisma/client.ts";
import { config } from "../config.ts";
import { activityDigestMail, forumNotificationMail, tripDigestMail } from "../mail/notifications.ts";
import { membersToNotifyAboutActivity } from "../member/community.ts";
import { pushToMember } from "../push/push.ts";
import { hostsToNotify } from "../member/trips.ts";
import { VISIBLE_MEMBER_STATUSES } from "../auth/memberStatus.ts";
import { removeAvatarFiles } from "../member/avatar.ts";
import { agoraOffUrl, markWelcomeSent, welcomeMembership } from "../member/agora.ts";

/** Runs `fn` while holding a named MariaDB lock; returns null when another run holds it. */
export async function withLock<T>(db: Db, name: string, fn: () => Promise<T>): Promise<T | null> {
  // The lock belongs to a connection: an interactive transaction keeps one for the whole run.
  return db.$transaction(
    async (tx) => {
      const [row] = await tx.$queryRaw<{ l: bigint | number | null }[]>`SELECT GET_LOCK(${`bewelcome-graphql:${name}`}, 0) AS l`;
      if (Number(row?.l) !== 1) return null;
      try {
        return await fn();
      } finally {
        await tx.$queryRaw`SELECT RELEASE_LOCK(${`bewelcome-graphql:${name}`})`;
      }
    },
    { timeout: 60 * 60_000, maxWait: 10_000 },
  );
}

// ---------------------------------------------------------------- forum notifications

/**
 * rox's send:notifications for the forum: queued notifications older than 5 minutes (time to fix a
 * typo), oldest first. Members who can't get mail any more are frozen ("Freeze"), as are mails that
 * fail. Followers of a thread also get a push about posts not their own.
 */
export async function sendForumNotifications(db: Db, batchSize = 100): Promise<{ sent: number; skipped: number }> {
  const due = await db.forum_post_notification.findMany({
    where: { status: "ToSend", created: { lt: new Date(Date.now() - 5 * 60_000) } },
    orderBy: [{ created: "asc" }, { id: "asc" }],
    take: batchSize,
    include: { member: { select: { Status: true } }, forum_post: { select: { IdWriter: true, threadid: true } } },
  });
  const references = new Map<string, string[]>();
  let sent = 0;
  for (const n of due) {
    let status = "Freeze";
    let messageId: string | null = null;
    if ((VISIBLE_MEMBER_STATUSES as readonly string[]).includes(n.member.Status) && n.forum_post.threadid != null) {
      const key = `${n.forum_post.threadid}-${n.receiver_id}`;
      let previous = references.get(key);
      if (!previous) {
        const rows = await db.forum_post_notification.findMany({
          where: { receiver_id: n.receiver_id, status: "Sent", message_id: { not: null }, forum_post: { threadid: n.forum_post.threadid } },
          orderBy: [{ created: "asc" }, { id: "asc" }],
          select: { message_id: true },
        });
        previous = rows.map((r) => r.message_id!);
        references.set(key, previous);
      }
      try {
        const thread = await db.forum_thread.findUnique({ where: { id: n.forum_post.threadid }, select: { IdGroup: true } });
        // rox: the first agora mail of a new member says why it came and how to stop them
        const welcome = thread ? await welcomeMembership(db, n, thread.IdGroup) : null;
        messageId = await forumNotificationMail(db, n, previous, welcome ? agoraOffUrl(n.receiver_id) : null);
        if (messageId) {
          if (welcome) await markWelcomeSent(db, welcome);
          status = "Sent";
          previous.push(messageId);
          sent++;
        }
        // rox: a push only to followers of the thread, never about one's own post
        if (n.subscription_table === "members_threads_subscribed" && n.forum_post.IdWriter !== n.receiver_id && n.forum_post.IdWriter != null) {
          const writer = await db.member.findUnique({ where: { id: n.forum_post.IdWriter }, select: { Username: true } });
          const url = thread && thread.IdGroup !== 0
            ? `/group/${thread.IdGroup}/forum/s${n.forum_post.threadid}#post${n.post_id}`
            : `/forums/s${n.forum_post.threadid}#post${n.post_id}`;
          await pushToMember(db, n.receiver_id, { type: "forum", senderUsername: writer?.Username ?? null, url }).catch((err) =>
            console.warn(`[jobs] forum push ${n.id} failed:`, (err as Error).message),
          );
        }
      } catch (err) {
        console.error(`[jobs] forum notification ${n.id} failed:`, (err as Error).message);
      }
    }
    await db.forum_post_notification.update({ where: { id: n.id }, data: { status, message_id: messageId, updated: new Date() } });
  }
  return { sent, skipped: due.length - sent };
}

// ---------------------------------------------------------------- trip digests

export type DigestFrequency = "daily" | "weekly" | "monthly";
const PERIOD_DAYS: Record<DigestFrequency, number> = { daily: 1, weekly: 7, monthly: 31 };
const PREFERENCE_VALUE: Record<DigestFrequency, string> = { daily: "Daily", weekly: "Weekly", monthly: "Monthly" };

/**
 * rox's trips:notifications:send: the trips created in the last day, week or month (31 days), and
 * per host who wants that digest the legs near them they weren't told about; one mail each.
 */
export async function sendTripDigests(db: Db, frequency: DigestFrequency): Promise<number> {
  const until = new Date();
  const since = new Date(until.getTime() - PERIOD_DAYS[frequency] * 86_400_000);
  const trips = await db.trip.findMany({
    where: { created: { gte: since, lt: until }, deleted: null },
    orderBy: { created: "asc" },
    include: { leg: { select: { id: true } } },
  });
  const legsByHost = new Map<number, number[]>();
  for (const trip of trips) {
    for (const leg of trip.leg) {
      for (const host of await hostsToNotify(db, leg.id, [PREFERENCE_VALUE[frequency]])) {
        legsByHost.set(host, [...(legsByHost.get(host) ?? []), leg.id]);
      }
    }
  }
  let sent = 0;
  for (const [host, legIds] of legsByHost) {
    try {
      if (!(await tripDigestMail(db, host, legIds, frequency))) continue;
      await db.member_leg_notification_sent.createMany({
        data: legIds.map((leg_id) => ({ member_id: host, leg_id, created: new Date() })),
        skipDuplicates: true,
      });
      sent++;
    } catch (err) {
      console.error(`[jobs] trip digest to ${host} failed:`, (err as Error).message);
    }
  }
  return sent;
}

// ---------------------------------------------------------------- activity digests

/**
 * rox's activities:notifications:send: the activities created in the last day, week or month, and
 * per member who wants that digest the ones near them they weren't told about; one mail each.
 */
export async function sendActivityDigests(db: Db, frequency: DigestFrequency): Promise<number> {
  const until = new Date();
  const since = new Date(until.getTime() - PERIOD_DAYS[frequency] * 86_400_000);
  const activities = await db.activity.findMany({
    where: { created: { gte: since, lte: until } },
    orderBy: { created: "asc" },
    select: { id: true },
  });
  const byMember = new Map<number, number[]>();
  for (const { id } of activities) {
    const members = await membersToNotifyAboutActivity(db, id, [PREFERENCE_VALUE[frequency]]);
    if (members.length === 0) continue;
    const told = new Set(
      (await db.member_activity_notification_sent.findMany({ where: { activity_id: id, member_id: { in: members } }, select: { member_id: true } })).map(
        (r) => r.member_id,
      ),
    );
    for (const m of members) if (!told.has(m)) byMember.set(m, [...(byMember.get(m) ?? []), id]);
  }
  let sent = 0;
  for (const [member, ids] of byMember) {
    try {
      if (!(await activityDigestMail(db, member, ids, frequency))) continue;
      await db.member_activity_notification_sent.createMany({
        data: ids.map((activity_id) => ({ member_id: member, activity_id, created: new Date() })),
        skipDuplicates: true,
      });
      sent++;
    } catch (err) {
      console.error(`[jobs] activity digest to ${member} failed:`, (err as Error).message);
    }
  }
  return sent;
}

// ---------------------------------------------------------------- browser push retention

/** rox's browser-push:retention: notifications older than 7 days, subscriptions unseen for a year. */
export async function browserPushRetention(db: Db): Promise<{ notifications: number; subscriptions: number }> {
  const { count: notifications } = await db.browser_push_notification.deleteMany({ where: { created: { lt: new Date(Date.now() - 7 * 86_400_000) } } });
  const stale = { OR: [{ last_seen: null }, { last_seen: { lt: new Date(Date.now() - 365 * 86_400_000) } }] };
  const gone = (await db.browser_push_subscription.findMany({ where: stale, select: { id: true } })).map((s) => s.id);
  if (gone.length === 0) return { notifications, subscriptions: 0 };
  // deliveries of recent notifications keep their row, without the subscription
  await db.browser_push_notification_delivery.updateMany({ where: { subscription_id: { in: gone } }, data: { subscription_id: null } });
  const { count: subscriptions } = await db.browser_push_subscription.deleteMany({ where: { id: { in: gone } } });
  return { notifications, subscriptions };
}

// ---------------------------------------------------------------- forum edit lock

/** rox's forum:lock:edit: posts older than 30 minutes that aren't their thread's last post. */
export async function lockForumEdits(db: Db): Promise<number> {
  return db.$executeRaw`
    UPDATE forum_post p
    SET p.OwnerCanStillEdit = 'No'
    WHERE p.OwnerCanStillEdit = 'Yes'
      AND p.create_time < ${new Date(Date.now() - 30 * 60_000)}
      AND p.threadid IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM forum_thread t WHERE t.last_postid = p.id AND t.id = p.threadid)`;
}

// ---------------------------------------------------------------- data retention

const randomId = (n = 21) => randomBytes(n).toString("base64url").slice(0, n);

/**
 * rox's data:retention, for members who left (AskToLeave) more than a year ago by their last
 * activity (deleteMyAccount sets it back a year for those who want it now): their private data
 * goes, the member row stays as "retired_<id>" so conversations and forum posts keep a writer.
 */
export async function runDataRetention(db: Db, batchSize = 100, onlyMemberIds?: number[]): Promise<number> {
  // onlyMemberIds: for tests, which must not retire anyone else in a shared database
  const only = onlyMemberIds ? Prisma.sql`AND id IN (${Prisma.join(onlyMemberIds.length ? onlyMemberIds : [0])})` : Prisma.empty;
  const members = await db.$queryRaw<{ id: number; Username: string }[]>`
    SELECT id, Username FROM member
    WHERE Status = 'AskToLeave' AND Username NOT LIKE 'retired\\_%' AND DATEDIFF(NOW(), LastActive) > 365 ${only}
    ORDER BY id LIMIT ${batchSize}`;
  let removed = 0;
  for (const { id, Username: username } of members) {
    try {
      await retireMember(db, id, username);
      removed++;
      console.info(`[jobs] removed private data of ${username} (retired_${id})`);
    } catch (err) {
      console.error(`[jobs] data retention of member ${id} failed:`, (err as Error).message);
    }
  }
  return removed;
}

async function retireMember(db: Db, id: number, username: string): Promise<void> {
  const longAgo = new Date("1900-01-01T00:00:00Z");
  await db.$transaction(async (tx) => {
    await tx.browser_push_notification.deleteMany({ where: { sender_username: username } });
    await tx.member_language_level.deleteMany({ where: { member_id: id } });
    await tx.address.deleteMany({ where: { member_id: id } });
    await tx.browser_push_notification.deleteMany({ where: { member_id: id } });
    await tx.browser_push_subscription.deleteMany({ where: { member_id: id } });
    await tx.api_push_device.deleteMany({ where: { member_id: id } });
    await tx.member.update({
      where: { id },
      data: {
        Accommodation: "no",
        AdditionalAccommodationInfo: null,
        bewelcomed: 0,
        BirthDate: longAgo,
        Books: null,
        Email: `${randomId()}@example.com`,
        Name: "",
        ShortName: "",
        Gender: "other",
        HideAttribute: 255,
        Hobbies: null,
        HostingInterest: null,
        ILiveWith: null,
        LastSwitchToActive: longAgo,
        MaxGuests: 0,
        MaxLengthOfStay: null,
        Movies: null,
        Music: null,
        Reminders: 0,
        Occupation: null,
        StandardOffers: null,
        OfferGuests: null,
        OfferHosts: null,
        Organizations: null,
        Restrictions: null,
        PastTrips: null,
        PlannedTrips: null,
        PleaseBring: null,
        AboutMe: null,
        RegistrationKey: null,
        Status: "AskToLeave",
        WhereYouSleep: null,
        ProfileLanguage: "none",
        created: longAgo,
        updated: longAgo,
        HouseRules: null,
        GettingThere: null,
        NewEmail: null,
        // a random password nobody knows
        PassWord: randomId(32),
      },
    });
    await tx.$executeRaw`UPDATE user SET handle = ${`retired_${id}`}, pw = PASSWORD('password'), email = 'noemail@example.com' WHERE handle = ${username}`.catch(
      () => 0, // the legacy user table may be gone
    );
    await tx.member_photo.deleteMany({ where: { member_id: id } });
    // the gallery
    await tx.$executeRaw`DELETE gig FROM gallery_items_to_gallery gig JOIN gallery g ON g.id = gig.gallery_id_foreign WHERE g.user_id_foreign = ${id}`;
    await tx.$executeRaw`DELETE gig FROM gallery_items_to_gallery gig JOIN gallery_items i ON i.id = gig.item_id_foreign WHERE i.user_id_foreign = ${id}`;
    await tx.gallery_items.deleteMany({ where: { user_id_foreign: id } });
    await tx.gallery.deleteMany({ where: { user_id_foreign: id } });
    // notes and relations
    await tx.mycontacts.deleteMany({ where: { IdMember: id } });
    await tx.friend.deleteMany({ where: { OR: [{ left_id: id }, { right_id: id }, { requester_id: id }] } });
    await tx.group_membership.deleteMany({ where: { member_id: id } });
    await tx.profilesvisits.deleteMany({ where: { OR: [{ IdMember: id }, { IdVisitor: id }] } });
    await tx.passwordreset.deleteMany({ where: { member_id: id } });
    await tx.memberspreferences.deleteMany({ where: { IdMember: id } });
    await tx.members_threads_subscribed.deleteMany({ where: { IdSubscriber: id } });
    await tx.forum_post_notification.deleteMany({ where: { receiver_id: id } });
    await tx.member_leg_hidden.deleteMany({ where: { member_id: id } });
    await tx.member_leg_notification_sent.deleteMany({ where: { member_id: id } });
    await tx.member_activity_notification_sent.deleteMany({ where: { member_id: id } });
    await tx.login_messages_acknowledged.deleteMany({ where: { memberid: id } });
    await tx.newsletter_recipient.deleteMany({ where: { receiver_id: id } });
    // answers to activities still to come go; the comments on past ones are emptied
    await tx.activity_attendee.deleteMany({ where: { attendee_id: id, activity: { ends: { gte: new Date() } } } });
    await tx.activity_attendee.updateMany({ where: { attendee_id: id }, data: { comment: "" } });
    await tx.donation.updateMany({ where: { donor_id: id }, data: { donor_id: null, email: "", name_given: "", member_comment: "" } });
    // the member's side of their conversations is purged
    for (const [column, purged] of [["receiver_id", "receiverpurged"], ["sender_id", "senderpurged"]] as const) {
      await tx.$executeRawUnsafe(
        `UPDATE message SET delete_request = CONCAT_WS(',', NULLIF(delete_request, ''), ?)
         WHERE ${column} = ? AND FIND_IN_SET(?, IFNULL(delete_request, '')) = 0`,
        purged,
        id,
        purged,
      );
    }
    await tx.member.update({ where: { id }, data: { Username: `retired_${id}` } });
    await removeConversationsWithRetiredMembers(tx, id);
    await removeTrips(tx, id);
    await tx.member_translation.deleteMany({ where: { object_id: id } });
  }, { timeout: 120_000 });

  // files last: once the rows are gone, nothing links to them
  await removeAvatarFiles(id);
  await rm(`${config.dataDir}/gallery/member${id}`, { recursive: true, force: true }).catch((err) =>
    console.warn(`[jobs] gallery of member ${id}:`, (err as Error).message),
  );
}

type Tx = Parameters<Parameters<Db["$transaction"]>[0]>[0];

/** Messages between this member and members retired before go, and requests no message uses any more. */
async function removeConversationsWithRetiredMembers(tx: Tx, id: number): Promise<void> {
  const messages = await tx.$queryRaw<{ id: number; request_id: number | null }[]>`
    SELECT m.id, m.request_id FROM message m JOIN member o
      ON (m.sender_id = ${id} AND m.receiver_id = o.id) OR (m.receiver_id = ${id} AND m.sender_id = o.id)
    WHERE o.Username = CONCAT('retired_', o.id)`;
  if (messages.length === 0) return;
  await tx.message.deleteMany({ where: { id: { in: messages.map((m) => Number(m.id)) } } });
  const requests = [...new Set(messages.map((m) => m.request_id).filter((r): r is number => r != null).map(Number))];
  if (requests.length === 0) return;
  const stillUsed = new Set(
    (await tx.message.findMany({ where: { request_id: { in: requests } }, select: { request_id: true } })).map((m) => m.request_id),
  );
  const unused = requests.filter((r) => !stillUsed.has(r));
  if (unused.length) await tx.request.deleteMany({ where: { id: { in: unused } } });
}

/** The member's trips go, except legs someone was invited for: those trips stay, without their texts. */
async function removeTrips(tx: Tx, id: number): Promise<void> {
  const legs = await tx.leg.findMany({ where: { trip: { creator_id: id } }, select: { id: true, trip_id: true } });
  if (legs.length === 0) return;
  const invited = new Set(
    (await tx.request.findMany({ where: { invite_for_leg: { in: legs.map((l) => l.id) } }, select: { invite_for_leg: true } })).map(
      (r) => r.invite_for_leg,
    ),
  );
  const notInvited = legs.filter((l) => !invited.has(l.id)).map((l) => l.id);
  if (notInvited.length) {
    await tx.member_leg_hidden.deleteMany({ where: { leg_id: { in: notInvited } } });
    await tx.member_leg_notification_sent.deleteMany({ where: { leg_id: { in: notInvited } } });
    await tx.leg.deleteMany({ where: { id: { in: notInvited } } });
  }
  const kept = new Set(legs.filter((l) => invited.has(l.id)).map((l) => l.trip_id));
  const trips = [...new Set(legs.map((l) => l.trip_id))];
  const gone = trips.filter((t) => !kept.has(t));
  if (gone.length) await tx.trip.deleteMany({ where: { id: { in: gone } } });
  if (kept.size) await tx.trip.updateMany({ where: { id: { in: [...kept] } }, data: { summary: "", description: "" } });
}
