/**
 * Trips and their legs, as rox handles them (backend/src/Controller/TripController.php,
 * Model/TripModel.php, Security/TripVoter.php, Repository/LegRepository.php):
 *
 * - A trip has a summary, a description, travellers, an invitation radius and legs. Each leg is a
 *   place (geoname), arrival and departure dates and at least one option. Legs don't overlap.
 * - Only active members create trips. The creator edits a trip until it is over (every leg's
 *   departure passed) and removes it (soft delete: `deleted` is set).
 * - Others see a trip unless it is removed, over, or all its legs are private.
 * - After a save, hosts nearby who asked for immediate trip notifications get a mail, once per leg.
 */
import type { Db } from "../db.ts";
import { Prisma } from "../generated/prisma/client.ts";
import type { Viewer } from "../auth/viewer.ts";
import { badInput, forbidden } from "../context.ts";
import { requireActive } from "./messaging.ts";
import { deliverLater, tripLegNotification } from "../mail/notifications.ts";

export const LEG_OPTIONS = ["Private", "MeetLocals", "LookingForHosts"] as const;
export type LegOption = (typeof LEG_OPTIONS)[number];
export const TRIP_ADDITIONAL_INFO = ["none", "single", "couple", "friends_mixed", "friends_same", "family"] as const;
export type TripAdditionalInfo = (typeof TRIP_ADDITIONAL_INFO)[number];
/** rox's form choices. 6 means "more than 5", 0 "not said". */
const TRAVELLER_CHOICES = [0, 1, 2, 3, 4, 5, 6];
const RADIUS_CHOICES = [0, 5, 10, 20, 50, 100];

export interface LegInput {
  /** An existing leg to keep (when editing). */
  id?: number | null;
  geonameId: number;
  arrival: Date;
  departure: Date;
  options: LegOption[];
}

export interface TripInput {
  summary: string;
  description: string;
  countOfTravellers?: number | null;
  invitationRadius?: number | null;
  additionalInfo?: TripAdditionalInfo | null;
  legs: LegInput[];
}

/** Trips the viewer may see (rox's TRIP_VIEW): their own, or not removed, not over and not all private. */
export function tripScope(v: Viewer): Record<string, unknown> {
  const today = new Date(new Date().toISOString().slice(0, 10));
  return {
    deleted: null,
    OR: [
      { creator_id: v.id },
      {
        AND: [
          { leg: { some: { OR: [{ options: null }, { NOT: { options: { contains: "Private" } } }] } } },
          { leg: { some: { departure: { gte: today } } } },
        ],
      },
    ],
  };
}

const day = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

async function validate(db: Db, input: TripInput) {
  const summary = input.summary.trim();
  const description = input.description.trim();
  if (!summary) throw badInput("Give the trip a summary.");
  if (summary.length > 150) throw badInput("Summaries can be at most 150 characters.");
  if (!description) throw badInput("Describe the trip.");
  if (description.length > 4096) throw badInput("Descriptions can be at most 4096 characters.");
  const travellers = input.countOfTravellers ?? 1;
  if (!TRAVELLER_CHOICES.includes(travellers)) throw badInput("Travellers: 1 to 5, or 6 for more than 5.");
  const radius = input.invitationRadius ?? 20;
  if (!RADIUS_CHOICES.includes(radius)) throw badInput(`The invitation radius is one of ${RADIUS_CHOICES.join(", ")} km.`);
  const additionalInfo = input.additionalInfo ?? "none";
  if (!TRIP_ADDITIONAL_INFO.includes(additionalInfo)) throw badInput("Unknown kind of travel group.");
  if (input.legs.length === 0) throw badInput("Add at least one place to the trip.");
  if (input.legs.length > 50) throw badInput("A trip has at most 50 legs.");

  const legs = input.legs.map((l) => ({ ...l, arrival: day(l.arrival), departure: day(l.departure) }));
  for (const leg of legs) {
    if (leg.departure < leg.arrival) throw badInput("A leg's departure can't be before its arrival.");
    const options = [...new Set(leg.options)];
    if (options.length === 0) throw badInput("Choose at least one option for each leg.");
    if (options.some((o) => !LEG_OPTIONS.includes(o))) throw badInput("Unknown leg option.");
    leg.options = options;
  }
  // rox: (StartA < EndB) and (EndA > StartB)
  for (let i = 0; i < legs.length; i++) {
    for (let j = i + 1; j < legs.length; j++) {
      const a = legs[i]!;
      const b = legs[j]!;
      if (a.arrival < b.departure && a.departure > b.arrival) throw badInput("The legs' dates overlap.");
    }
  }
  const places = [...new Set(legs.map((l) => l.geonameId))];
  const found = await db.location.count({ where: { geoname_id: { in: places } } });
  if (found !== places.length) throw badInput("Choose each place from the list.");

  legs.sort((a, b) => a.arrival.getTime() - b.arrival.getTime());
  return { summary, description, travellers, radius, additionalInfo, legs };
}

/** rox stores leg options as a set, comma-separated in a fixed order. */
const optionsValue = (options: LegOption[]) => LEG_OPTIONS.filter((o) => options.includes(o)).join(",");

type Tx = Parameters<Parameters<Db["$transaction"]>[0]>[0];

async function syncLegs(tx: Tx, tripId: number, legs: LegInput[]): Promise<number[]> {
  const existing = await tx.leg.findMany({ where: { trip_id: tripId, removed: null } });
  const kept = new Set<number>();
  const saved: number[] = [];
  for (const leg of legs) {
    const data = {
      location_id: leg.geonameId,
      arrival: leg.arrival,
      departure: leg.departure,
      options: optionsValue(leg.options),
    };
    const current = leg.id != null ? existing.find((e) => e.id === leg.id) : undefined;
    if (leg.id != null && !current) throw badInput("That leg isn't part of this trip.");
    if (current) {
      kept.add(current.id);
      await tx.leg.update({ where: { id: current.id }, data });
      saved.push(current.id);
    } else {
      saved.push((await tx.leg.create({ data: { ...data, trip_id: tripId } })).id);
    }
  }
  for (const old of existing.filter((e) => !kept.has(e.id))) {
    // rox removes dropped legs. One that an invitation points at is only marked removed.
    const invited = await tx.request.count({ where: { invite_for_leg: old.id } });
    if (invited > 0) await tx.leg.update({ where: { id: old.id }, data: { removed: new Date() } });
    else await tx.leg.delete({ where: { id: old.id } });
  }
  return saved;
}

function notifyHosts(db: Db, legIds: number[]): void {
  for (const id of legIds) deliverLater(`trip leg ${id}`, () => tripLegNotification(db, id));
}

export async function createTrip(db: Db, viewer: Viewer, input: TripInput) {
  requireActive(viewer, "add trips");
  const t = await validate(db, input);
  if (t.legs.some((l) => l.id != null)) throw badInput("A new trip has no legs yet.");
  const { trip, legIds } = await db.$transaction(async (tx) => {
    const trip = await tx.trip.create({
      data: {
        summary: t.summary,
        description: t.description,
        count_of_travellers: t.travellers,
        invitation_radius: t.radius,
        additional_info: t.additionalInfo,
        created: new Date(),
        creator_id: viewer.id,
      },
    });
    return { trip, legIds: await syncLegs(tx, trip.id, t.legs) };
  });
  notifyHosts(db, legIds);
  return trip;
}

async function ownTrip(db: Db, viewer: Viewer, tripId: number) {
  const trip = await db.trip.findUnique({ where: { id: tripId }, include: { leg: { where: { removed: null } } } });
  if (!trip || trip.deleted) throw badInput("No such trip.");
  if (trip.creator_id !== viewer.id) throw forbidden("Only the member who added the trip can change it.");
  return trip;
}

export async function updateTrip(db: Db, viewer: Viewer, tripId: number, input: TripInput) {
  requireActive(viewer, "change trips");
  const current = await ownTrip(db, viewer, tripId);
  const today = day(new Date());
  if (current.leg.length > 0 && current.leg.every((l) => l.departure < today)) throw badInput("This trip is over and can't be changed.");
  const t = await validate(db, input);
  const { trip, legIds } = await db.$transaction(async (tx) => {
    const legIds = await syncLegs(tx, tripId, t.legs);
    const trip = await tx.trip.update({
      where: { id: tripId },
      data: {
        summary: t.summary,
        description: t.description,
        count_of_travellers: t.travellers,
        invitation_radius: t.radius,
        additional_info: t.additionalInfo,
        updated: new Date(),
      },
    });
    return { trip, legIds };
  });
  notifyHosts(db, legIds);
  return trip;
}

/** rox's hideTrip: the trip stays in the database with `deleted` set. */
export async function removeTrip(db: Db, viewer: Viewer, tripId: number): Promise<boolean> {
  await ownTrip(db, viewer, tripId);
  await db.trip.update({ where: { id: tripId }, data: { deleted: new Date() } });
  return true;
}

/** A host hides a visitor's leg from their list (rox: trip_hide). */
export async function hideLeg(db: Db, viewer: Viewer, legId: number): Promise<boolean> {
  const leg = await db.leg.findFirst({ where: { id: legId, trip: tripScope(viewer) } });
  if (!leg) throw badInput("No such leg.");
  await db.member_leg_hidden.upsert({
    where: { member_id_leg_id: { member_id: viewer.id, leg_id: legId } },
    create: { member_id: viewer.id, leg_id: legId, created: new Date() },
    update: {},
  });
  return true;
}

/**
 * The hosts to tell about a leg right away (rox: LegRepository::getMembersToNotifyAboutLeg with
 * "Immediately"): active members with room for the travellers, whose home is within the trip's
 * invitation radius and their own vicinity radius, and who haven't had a mail about the leg yet.
 */
/**
 * rox's getMembersToNotifyAboutLeg: hosts near a leg who want trip mails with one of `frequencies`
 * (Immediately for the mail per leg, Daily/Weekly/Monthly for the digests) and weren't told yet.
 */
export async function hostsToNotify(db: Db, legId: number, frequencies: string[] = ["Immediately"]): Promise<number[]> {
  const leg = await db.leg.findUnique({ where: { id: legId }, include: { trip: { include: { member: { select: { Status: true } } } } } });
  if (!leg || leg.removed || leg.trip.deleted) return [];
  if (!["Active", "OutOfRemind"].includes(leg.trip.member.Status)) return [];
  const today = day(new Date());
  const threeMonths = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 3, today.getUTCDate()));
  if (leg.arrival < today || leg.arrival > threeMonths || (leg.options ?? "").includes("Private")) return [];

  const prefs = await db.preferences.findMany({ where: { codeName: { in: ["TripsNotifications", "TripLegsVicinityRadius"] } } });
  const notifyPref = prefs.find((p) => p.codeName === "TripsNotifications");
  const radiusPref = prefs.find((p) => p.codeName === "TripLegsVicinityRadius");
  if (!notifyPref || !radiusPref) return [];
  const defaultRadius = Number(radiusPref.DefaultValue) || 25;
  const radiusMeters = leg.trip.invitation_radius * 1000;
  const invitedOnly = leg.invited_by_id != null && !(leg.options ?? "").includes("MeetLocals");

  const rows = await db.$queryRaw<{ id: number }[]>`
    SELECT DISTINCT host.id
    FROM member host
    JOIN address a ON a.member_id = host.id AND a.active = 1
    JOIN location hl ON hl.geoname_id = a.location
    JOIN location center ON center.geoname_id = ${leg.location_id}
    LEFT JOIN memberspreferences tn ON tn.IdMember = host.id AND tn.IdPreference = ${notifyPref.id}
    LEFT JOIN memberspreferences rp ON rp.IdMember = host.id AND rp.IdPreference = ${radiusPref.id}
    WHERE host.Status IN ('Active', 'OutOfRemind')
      AND host.id <> ${leg.trip.creator_id}
      AND host.MaxGuests >= ${leg.trip.count_of_travellers}
      AND COALESCE(tn.Value, ${notifyPref.DefaultValue}) IN (${Prisma.join(frequencies)})
      AND ST_Distance_Sphere(hl.coordinates, center.coordinates) <= 1000 * COALESCE(rp.Value, ${defaultRadius})
      AND (${radiusMeters} = 0 AND a.location = ${leg.location_id}
           OR ${radiusMeters} > 0 AND ST_Distance_Sphere(hl.coordinates, center.coordinates) <= ${radiusMeters})
      AND (${invitedOnly ? 1 : 0} = 0 OR host.id = ${leg.invited_by_id ?? 0})
      AND NOT EXISTS (SELECT 1 FROM member_leg_notification_sent s WHERE s.member_id = host.id AND s.leg_id = ${leg.id})
  `;
  return rows.map((r) => Number(r.id));
}
