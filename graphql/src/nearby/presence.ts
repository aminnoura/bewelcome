/**
 * Where members are, for the Nearby screen. The app sends the device's position every minute while
 * the screen is open (updateNearbyPresence). A position is "fresh" for 15 minutes:
 *
 * - visible and fresh: listed under People nearby (unless in a room: then under the room)
 * - fresh, visible or not: may open a room or ask to join one; distances come from here
 *
 * Positions are rounded to 3 decimals (~100 m) before they are stored, and never sent to clients:
 * they only see distances.
 */
import { Prisma } from "../generated/prisma/client.ts";
import type { Db } from "../db.ts";
import type { Viewer } from "../auth/viewer.ts";
import { badInput } from "../context.ts";
import { ACTIVE_MEMBER_STATUSES } from "../auth/memberStatus.ts";
import { Outbox } from "./events.ts";

export const PRESENCE_TTL_MIN = 15;
export const DEFAULT_RADIUS_KM = 5;
export const MIN_RADIUS_KM = 0.5;
export const MAX_RADIUS_KM = 25;
/** A move this far republishes the member's presence to those around. */
export const MOVE_KM = 0.2;

export interface Point {
  lat: number;
  lng: number;
}

export interface Presence extends Point {
  visible: boolean;
  updated: Date;
}

export const roundCoord = (x: number) => Math.round(x * 1000) / 1000;

export function validPoint(lat: number, lng: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

export function clampRadius(km: number | null | undefined): number {
  const r = km ?? DEFAULT_RADIUS_KM;
  if (!Number.isFinite(r)) return DEFAULT_RADIUS_KM;
  return Math.min(MAX_RADIUS_KM, Math.max(MIN_RADIUS_KM, r));
}

/** Great-circle distance in km (same sphere as MariaDB's ST_Distance_Sphere). */
export function distanceKm(a: Point, b: Point): number {
  const R = 6370.986;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** A box around a point that holds every point within `km` (prefilter for the indexes). */
export function boundingBox(p: Point, km: number): { minLat: number; maxLat: number; minLng: number; maxLng: number } {
  const dLat = km / 110.574;
  const dLng = km / (111.32 * Math.max(0.01, Math.cos((p.lat * Math.PI) / 180)));
  return {
    minLat: Math.max(-90, p.lat - dLat),
    maxLat: Math.min(90, p.lat + dLat),
    minLng: Math.max(-180, p.lng - dLng),
    maxLng: Math.min(180, p.lng + dLng),
  };
}

export const roundKm = (km: number) => Math.round(km * 10) / 10;

const freshSince = () => new Date(Date.now() - PRESENCE_TTL_MIN * 60_000);

function toPresence(row: { lat: Prisma.Decimal; lng: Prisma.Decimal; visible: number; updated: Date }): Presence {
  return { lat: Number(row.lat), lng: Number(row.lng), visible: row.visible === 1, updated: row.updated };
}

/** The member's position if it was sent in the last 15 minutes. */
export async function freshPresence(db: Db, memberId: number): Promise<Presence | null> {
  const row = await db.api_nearby_presence.findFirst({ where: { member_id: memberId, updated: { gt: freshSince() } } });
  return row ? toPresence(row) : null;
}

export async function requireFreshPresence(db: Db, memberId: number): Promise<Presence> {
  const p = await freshPresence(db, memberId);
  if (!p) throw badInput("Share your location first.");
  return p;
}

export function requireActive(viewer: Viewer): void {
  if (!(ACTIVE_MEMBER_STATUSES as readonly string[]).includes(viewer.status)) {
    throw badInput("Only active members can use Nearby.");
  }
}

/**
 * The heartbeat: stores the viewer's (rounded) position and whether they want to be listed. Tells
 * those around when the viewer appears, disappears or moves.
 */
export async function updatePresence(db: Db, viewer: Viewer, lat: number, lng: number, visible: boolean): Promise<boolean> {
  requireActive(viewer);
  if (!validPoint(lat, lng)) throw badInput("That isn't a position on Earth.");
  const point = { lat: roundCoord(lat), lng: roundCoord(lng) };
  const before = await freshPresence(db, viewer.id);
  const now = new Date();
  await db.api_nearby_presence.upsert({
    where: { member_id: viewer.id },
    create: { member_id: viewer.id, ...point, visible: visible ? 1 : 0, updated: now },
    update: { ...point, visible: visible ? 1 : 0, updated: now },
  });
  const outbox = new Outbox();
  const appeared = !before || before.visible !== visible;
  if (appeared || distanceKm(before, point) > MOVE_KM) {
    outbox.nearby(point.lat, point.lng);
    if (before && distanceKm(before, point) > MOVE_KM) outbox.nearby(before.lat, before.lng);
  }
  outbox.publish();
  return true;
}

export interface NearbyPersonRow {
  memberId: number;
  distanceKm: number;
}

/** LIKE pattern for "starts with", with LIKE's wildcards taken literally. */
export const startsWithPattern = (term: string) => term.replace(/[\\%_]/g, (c) => `\\${c}`) + "%";

/**
 * Visible members with a fresh position within the radius of the viewer's own, nearest first; not
 * those in a room (they are listed under their room), not the viewer.
 */
export async function nearbyPeople(db: Db, viewer: Viewer, radiusKm?: number | null, search?: string | null): Promise<NearbyPersonRow[]> {
  const center = await requireFreshPresence(db, viewer.id);
  const radius = clampRadius(radiusKm);
  const box = boundingBox(center, radius);
  const term = search?.trim() ? startsWithPattern(search.trim()) : null;
  const rows = await db.$queryRaw<{ id: number | bigint; d: number }[]>`
    SELECT p.member_id AS id, ST_Distance_Sphere(POINT(p.lng, p.lat), POINT(${center.lng}, ${center.lat})) AS d
    FROM api_nearby_presence p
    JOIN member m ON m.id = p.member_id
    WHERE p.lat BETWEEN ${box.minLat} AND ${box.maxLat}
      AND p.lng BETWEEN ${box.minLng} AND ${box.maxLng}
      AND p.visible = 1
      AND p.updated > ${freshSince()}
      AND p.member_id <> ${viewer.id}
      AND m.Status IN (${Prisma.join([...ACTIVE_MEMBER_STATUSES])})
      AND NOT EXISTS (SELECT 1 FROM api_room_member rm WHERE rm.member_id = p.member_id)
      AND (${term} IS NULL OR m.Username LIKE ${term})
    HAVING d <= ${radius * 1000}
    ORDER BY d, p.member_id
    LIMIT 100
  `;
  return rows.map((r) => ({ memberId: Number(r.id), distanceKm: roundKm(Number(r.d) / 1000) }));
}
