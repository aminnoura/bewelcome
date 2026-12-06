/**
 * Activities, groups and the member's own hosting settings, as rox does them
 * (backend/src/Model/{ActivityModel,GroupModel}.php, Security/ActivityVoter.php).
 */
import { deliverLater, groupApplicationNotification } from "../mail/notifications.ts";
import type { Db } from "../db.ts";
import type { Viewer } from "../auth/viewer.ts";
import { badInput, forbidden } from "../context.ts";
import { requireActive } from "./messaging.ts";
import { GROUP_APPROVED, groupScope } from "../auth/forumAccess.ts";
import { Prisma } from "../generated/prisma/client.ts";

export const ACTIVITY_ANSWER = { GOING: 1, MAYBE: 2, NOT_GOING: 3 } as const;
export type ActivityAnswer = keyof typeof ACTIVITY_ANSWER;
const ACTIVITY_CANCELLED = 1;

async function openActivity(db: Db, activityId: number) {
  const activity = await db.activity.findUnique({ where: { id: activityId } });
  if (!activity) throw badInput("No such activity.");
  if (activity.status === ACTIVITY_CANCELLED) throw badInput("This activity was cancelled.");
  if (activity.ends < new Date()) throw badInput("This activity is over.");
  return activity;
}

/**
 * rox's ActivityRepository::getMembersToNotifyAboutActivity: active members within their activity
 * radius (ActivitiesNearMeRadius) of an upcoming, not cancelled, not online activity of an active
 * creator, who want to hear about activities at one of `frequencies` and didn't answer it yet.
 */
export async function membersToNotifyAboutActivity(db: Db, activityId: number, frequencies: string[]): Promise<number[]> {
  const activity = await db.activity.findUnique({ where: { id: activityId }, include: { member: { select: { Status: true } } } });
  if (!activity) return [];
  const now = new Date();
  const threeMonths = new Date(now);
  threeMonths.setUTCMonth(threeMonths.getUTCMonth() + 3);
  if (
    activity.status === ACTIVITY_CANCELLED ||
    activity.online ||
    activity.ends < now ||
    activity.starts > threeMonths ||
    !["Active", "OutOfRemind"].includes(activity.member.Status)
  ) {
    return [];
  }
  const prefs = await db.preferences.findMany({ where: { codeName: { in: ["ActivitiesNotifications", "ActivitiesNearMeRadius"] } } });
  const notify = prefs.find((p) => p.codeName === "ActivitiesNotifications");
  const radius = prefs.find((p) => p.codeName === "ActivitiesNearMeRadius");
  if (!notify || !radius) return [];
  const rows = await db.$queryRaw<{ id: number }[]>`
    SELECT DISTINCT m.id
    FROM member m
    JOIN address a ON a.member_id = m.id AND a.active = 1
    JOIN location ml ON ml.geoname_id = a.location
    JOIN location center ON center.geoname_id = ${activity.location_id}
    LEFT JOIN memberspreferences n ON n.IdMember = m.id AND n.IdPreference = ${notify.id}
    LEFT JOIN memberspreferences r ON r.IdMember = m.id AND r.IdPreference = ${radius.id}
    WHERE m.Status IN ('Active', 'OutOfRemind')
      AND m.id <> ${activity.creator_id}
      AND COALESCE(n.Value, ${notify.DefaultValue}) IN (${Prisma.join(frequencies)})
      AND ST_Distance_Sphere(ml.coordinates, center.coordinates) <= 1000 * COALESCE(r.Value, ${Number(radius.DefaultValue) || 20})
      AND NOT EXISTS (SELECT 1 FROM activity_attendee aa WHERE aa.activity_id = ${activity.id} AND aa.attendee_id = m.id)
  `;
  return rows.map((r) => Number(r.id));
}

export async function answerActivity(
  db: Db,
  viewer: Viewer,
  args: { activityId: number; answer: ActivityAnswer; comment?: string | null },
) {
  requireActive(viewer, "answer activities");
  const activity = await openActivity(db, args.activityId);
  const comment = (args.comment ?? "").trim().slice(0, 1000);
  const status = ACTIVITY_ANSWER[args.answer];
  const existing = await db.activity_attendee.findFirst({ where: { activity_id: activity.id, attendee_id: viewer.id } });
  if (existing) {
    await db.activity_attendee.update({ where: { id: existing.id }, data: { status, comment } });
  } else {
    await db.activity_attendee.create({
      data: { activity_id: activity.id, attendee_id: viewer.id, organizer: 0, status, comment },
    });
  }
  return activity;
}

/** Organizers stay: someone has to look after the activity. */
export async function leaveActivity(db: Db, viewer: Viewer, activityId: number): Promise<boolean> {
  const attendee = await db.activity_attendee.findFirst({ where: { activity_id: activityId, attendee_id: viewer.id } });
  if (!attendee) return false;
  if (attendee.organizer) throw forbidden("Organizers can't leave their activity; cancel it on BeWelcome instead.");
  await db.activity_attendee.delete({ where: { id: attendee.id } });
  return true;
}

/** Public groups: in straight away. NeedAcceptance: an application. NeedInvitation: refused. */
export async function joinGroup(db: Db, viewer: Viewer, args: { groupId: number; reason?: string | null }) {
  requireActive(viewer, "join groups");
  // rox: joining (an invitation too) needs GROUP_VIEW, so a group that isn't approved takes no new members
  const group = await db.group.findFirst({ where: { AND: [{ id: args.groupId }, groupScope(viewer)] } });
  if (!group) throw badInput("No such group.");
  if (group.approved !== GROUP_APPROVED && !viewer.isAdmin && !viewer.rights.includes("Group")) {
    throw forbidden("This group isn't open yet: it is waiting for approval.");
  }

  const existing = await db.group_membership.findFirst({ where: { group_id: group.id, member_id: viewer.id } });
  if (existing?.status === "Kicked") throw forbidden("You can't join this group again.");
  if (existing?.status === "In" || existing?.status === "WantToBeIn") return existing;
  if (existing?.status === "Invited") {
    return db.group_membership.update({ where: { id: existing.id }, data: { status: "In", updated: new Date() } });
  }
  if (group.type === "NeedInvitation") throw forbidden("This group is by invitation only.");

  const reason = (args.reason ?? "").trim();
  const membership = await db.group_membership.create({
    data: {
      group_id: group.id,
      member_id: viewer.id,
      status: group.type === "NeedAcceptance" ? "WantToBeIn" : "In",
      comment: reason || null,
      notifications_enabled: 1,
      created: new Date(),
      updated: new Date(),
    },
  });
  if (membership.status === "WantToBeIn") {
    deliverLater(`group application ${membership.id}`, () => groupApplicationNotification(db, group.id, viewer.id, reason));
  }
  return membership;
}

/** Group admins (GroupOwner privilege scope on the group) step down first, as in rox. */
export async function leaveGroup(db: Db, viewer: Viewer, groupId: number): Promise<boolean> {
  const membership = await db.group_membership.findFirst({ where: { group_id: groupId, member_id: viewer.id } });
  if (!membership) return false;
  const adminScope = await db.privilegescopes.findFirst({
    where: {
      IdMember: viewer.id,
      IdType: String(groupId),
      privileges: { controller: "GroupsController" },
      roles: { name: "GroupOwner" },
    },
  });
  if (adminScope) throw forbidden("Group admins step down before leaving the group.");
  await db.group_membership.delete({ where: { id: membership.id } });
  return true;
}

export const HOST_OFFERS = { DINNER: "dinner", GUIDED_TOUR: "guidedtour" } as const;
export const HOST_RESTRICTIONS = { NO_ALCOHOL: "no.alcohol", NO_SMOKING: "no.smoking", NO_DRUGS: "no.drugs" } as const;

/** The viewer's hosting settings (rox: the profile's accommodation, offers, restrictions and max guests). */
export async function updateMyHosting(
  db: Db,
  viewer: Viewer,
  args: {
    accommodation?: "yes" | "no" | null;
    maxGuests?: number | null;
    hostingInterest?: number | null;
    offers?: string[] | null;
    restrictions?: string[] | null;
  },
) {
  const data: {
    Accommodation?: string;
    MaxGuests?: number;
    HostingInterest?: number;
    StandardOffers?: string | null;
    Restrictions?: string | null;
    updated: Date;
  } = { updated: new Date() };
  if (args.accommodation != null) data.Accommodation = args.accommodation;
  if (args.maxGuests != null) {
    if (!Number.isInteger(args.maxGuests) || args.maxGuests < 0 || args.maxGuests > 50) {
      throw badInput("Max guests must be between 0 and 50.");
    }
    data.MaxGuests = args.maxGuests;
  }
  if (args.hostingInterest != null) {
    if (!Number.isInteger(args.hostingInterest) || args.hostingInterest < 1 || args.hostingInterest > 10) {
      throw badInput("Hosting interest goes from 1 to 10.");
    }
    data.HostingInterest = args.hostingInterest;
  }
  // rox stores these sets comma-separated, NULL when empty.
  if (args.offers != null) data.StandardOffers = [...new Set(args.offers)].join(",") || null;
  if (args.restrictions != null) data.Restrictions = [...new Set(args.restrictions)].join(",") || null;
  return db.member.update({ where: { id: viewer.id }, data });
}
