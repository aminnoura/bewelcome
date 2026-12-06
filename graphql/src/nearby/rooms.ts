/**
 * Chat rooms of members near each other.
 *
 * - A member opens a room where they are; members nearby see it and who is in it, and ask to join.
 * - Any member of the room accepts or declines a request. A declined member can't ask that room
 *   again while it is open (the request stays, DECLINED).
 * - A member is in one room at a time (UNIQUE api_room_member.member_id). Joining or opening a room
 *   withdraws their other open requests.
 * - The room closes when its last member leaves; those still asking hear that it closed.
 * - Members whose position hasn't been sent for 2 hours are taken out (cleanupNearby).
 *
 * Each change runs in a transaction that locks the room row (so two members leaving at once can't
 * leave an empty open room), then publishes its events (src/nearby/events.ts).
 */
import { Prisma } from "../generated/prisma/client.ts";
import type { Db } from "../db.ts";
import type { Viewer } from "../auth/viewer.ts";
import { badInput, forbidden } from "../context.ts";
import { Outbox } from "./events.ts";
import {
  MAX_RADIUS_KM,
  boundingBox,
  clampRadius,
  distanceKm,
  freshPresence,
  requireActive,
  requireFreshPresence,
  roundKm,
  type Point,
} from "./presence.ts";

export const ROOM_NAME_MIN = 2;
export const ROOM_NAME_MAX = 80;
export const MESSAGE_MAX = 2000;
export const MESSAGE_PAGE_MAX = 50;
export const MESSAGE_PAGE_DEFAULT = 30;
/** Room members whose position is older than this are taken out of their room. */
export const STALE_MEMBER_HOURS = 2;

type Tx = Prisma.TransactionClient;
export type RequestStatus = "NONE" | "PENDING" | "DECLINED";

export interface RoomView {
  id: number;
  name: string;
  created: Date;
  distanceKm: number | null;
  memberIds: number[];
  viewerIsMember: boolean;
  viewerRequestStatus: RequestStatus;
}

export type RoomMessageRow = Awaited<ReturnType<Db["api_room_message"]["findFirstOrThrow"]>>;
export type RoomRequestRow = Awaited<ReturnType<Db["api_room_request"]["findFirstOrThrow"]>>;

export interface MyRoom {
  room: RoomView;
  requests: RoomRequestRow[];
  messages: RoomMessageRow[];
}

export function validRoomName(name: string): string {
  const trimmed = name.trim().replace(/\s+/g, " ");
  if (trimmed.length < ROOM_NAME_MIN || trimmed.length > ROOM_NAME_MAX) {
    throw badInput(`A room name has ${ROOM_NAME_MIN} to ${ROOM_NAME_MAX} characters.`);
  }
  return trimmed;
}

export function clampTake(take: number | null | undefined): number {
  const t = take ?? MESSAGE_PAGE_DEFAULT;
  if (!Number.isFinite(t)) return MESSAGE_PAGE_DEFAULT;
  return Math.min(MESSAGE_PAGE_MAX, Math.max(1, Math.trunc(t)));
}

const isUniqueViolation = (e: unknown) => (e as { code?: unknown })?.code === "P2002";

const point = (row: { lat: Prisma.Decimal; lng: Prisma.Decimal }): Point => ({ lat: Number(row.lat), lng: Number(row.lng) });

export async function currentMembership(db: Db | Tx, memberId: number) {
  return db.api_room_member.findUnique({ where: { member_id: memberId } });
}

/** Locks the room row for the rest of the transaction; null when there is no such room. */
async function lockRoom(tx: Tx, roomId: number) {
  const rows = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM api_room WHERE id = ${roomId} FOR UPDATE`;
  return rows.length ? tx.api_room.findUnique({ where: { id: roomId } }) : null;
}

async function memberIdsOf(db: Db | Tx, roomIds: number[]): Promise<Map<number, number[]>> {
  const rows = roomIds.length
    ? await db.api_room_member.findMany({ where: { room_id: { in: roomIds } }, orderBy: [{ joined: "asc" }, { member_id: "asc" }] })
    : [];
  const byRoom = new Map<number, number[]>(roomIds.map((id) => [id, []]));
  for (const r of rows) byRoom.get(r.room_id)!.push(r.member_id);
  return byRoom;
}

/** Withdraws the member's open requests, but the one for `exceptRoomId`; the rooms hear of it. */
async function withdrawPendingRequests(tx: Tx, memberId: number, outbox: Outbox, exceptRoomId?: number): Promise<void> {
  const pending = await tx.api_room_request.findMany({
    where: { member_id: memberId, status: "PENDING", ...(exceptRoomId ? { room_id: { not: exceptRoomId } } : {}) },
  });
  if (!pending.length) return;
  await tx.api_room_request.deleteMany({ where: { id: { in: pending.map((r) => r.id) } } });
  for (const r of pending) outbox.room({ type: "REQUEST_REMOVED", roomId: r.room_id, requestId: r.id });
}

// ---------------------------------------------------------------- reading

/** Open rooms within the radius of the viewer's fresh position, nearest first, with their members. */
export async function nearbyRooms(db: Db, viewer: Viewer, radiusKm?: number | null): Promise<RoomView[]> {
  const center = await requireFreshPresence(db, viewer.id);
  const radius = clampRadius(radiusKm);
  const box = boundingBox(center, radius);
  const rows = await db.$queryRaw<{ id: number | bigint; name: string; created: Date; d: number }[]>`
    SELECT r.id, r.name, r.created, ST_Distance_Sphere(POINT(r.lng, r.lat), POINT(${center.lng}, ${center.lat})) AS d
    FROM api_room r
    WHERE r.closed IS NULL
      AND r.lat BETWEEN ${box.minLat} AND ${box.maxLat}
      AND r.lng BETWEEN ${box.minLng} AND ${box.maxLng}
    HAVING d <= ${radius * 1000}
    ORDER BY d, r.id
    LIMIT 50
  `;
  const ids = rows.map((r) => Number(r.id));
  const [members, requests] = await Promise.all([
    memberIdsOf(db, ids),
    ids.length ? db.api_room_request.findMany({ where: { member_id: viewer.id, room_id: { in: ids } } }) : [],
  ]);
  const statusOf = new Map(requests.map((r) => [r.room_id, r.status as RequestStatus]));
  return rows
    .map((r) => {
      const id = Number(r.id);
      const memberIds = members.get(id) ?? [];
      return {
        id,
        name: r.name,
        created: r.created,
        distanceKm: roundKm(Number(r.d) / 1000),
        memberIds,
        viewerIsMember: memberIds.includes(viewer.id),
        viewerRequestStatus: statusOf.get(id) ?? "NONE",
      };
    })
    .filter((r) => r.memberIds.length > 0);
}

/** The viewer's room: its members, open requests, and its last 50 messages (oldest first). */
export async function myRoom(db: Db, viewer: Viewer): Promise<MyRoom | null> {
  const membership = await currentMembership(db, viewer.id);
  if (!membership) return null;
  const room = await db.api_room.findUnique({ where: { id: membership.room_id } });
  if (!room || room.closed) return null;
  const [members, requests, latest, presence] = await Promise.all([
    memberIdsOf(db, [room.id]),
    db.api_room_request.findMany({ where: { room_id: room.id, status: "PENDING" }, orderBy: [{ created: "asc" }, { id: "asc" }] }),
    db.api_room_message.findMany({ where: { room_id: room.id }, orderBy: { id: "desc" }, take: MESSAGE_PAGE_MAX }),
    freshPresence(db, viewer.id),
  ]);
  return {
    room: {
      id: room.id,
      name: room.name,
      created: room.created,
      distanceKm: presence ? roundKm(distanceKm(presence, point(room))) : null,
      memberIds: members.get(room.id) ?? [],
      viewerIsMember: true,
      viewerRequestStatus: "NONE",
    },
    requests,
    messages: latest.reverse(),
  };
}

/**
 * Older messages of the viewer's room: those before message `before` (all, without it), oldest
 * first, `take` (1–50) at most: the same order as myRoom.messages.
 */
export async function roomMessages(
  db: Db,
  viewer: Viewer,
  before?: number | null,
  take?: number | null,
): Promise<{ messages: RoomMessageRow[]; hasMore: boolean }> {
  const membership = await currentMembership(db, viewer.id);
  if (!membership) throw badInput("You're not in a room.");
  const n = clampTake(take);
  const rows = await db.api_room_message.findMany({
    where: { room_id: membership.room_id, ...(before != null ? { id: { lt: before } } : {}) },
    orderBy: { id: "desc" },
    take: n + 1,
  });
  return { messages: rows.slice(0, n).reverse(), hasMore: rows.length > n };
}

// ---------------------------------------------------------------- changing

/** Opens a room where the viewer is, with the viewer in it. */
export async function createRoom(db: Db, viewer: Viewer, rawName: string): Promise<number> {
  requireActive(viewer);
  const name = validRoomName(rawName);
  const at = await requireFreshPresence(db, viewer.id);
  const outbox = new Outbox();
  let roomId: number;
  try {
    roomId = await db.$transaction(async (tx) => {
      if (await currentMembership(tx, viewer.id)) throw badInput("Leave your room first.");
      const now = new Date();
      const room = await tx.api_room.create({ data: { creator_id: viewer.id, name, lat: at.lat, lng: at.lng, created: now } });
      await tx.api_room_member.create({ data: { room_id: room.id, member_id: viewer.id, joined: now } });
      await withdrawPendingRequests(tx, viewer.id, outbox);
      return room.id;
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw badInput("Leave your room first.");
    throw e;
  }
  outbox.nearby(at.lat, at.lng).publish();
  return roomId;
}

/** Asks to join an open room near the viewer. Asking again while it is open changes nothing. */
export async function requestToJoin(db: Db, viewer: Viewer, roomId: number): Promise<boolean> {
  requireActive(viewer);
  const at = await requireFreshPresence(db, viewer.id);
  const room = await db.api_room.findUnique({ where: { id: roomId } });
  if (!room || room.closed) throw badInput("This room is closed.");
  if (distanceKm(at, point(room)) > MAX_RADIUS_KM) throw badInput("This room is too far away.");
  if (await currentMembership(db, viewer.id)) throw badInput("Leave your room first.");
  const existing = await db.api_room_request.findUnique({ where: { room_id_member_id: { room_id: roomId, member_id: viewer.id } } });
  if (existing?.status === "DECLINED") throw badInput("This room declined your request.");
  if (existing) return true;
  let request: RoomRequestRow;
  try {
    request = await db.api_room_request.create({ data: { room_id: roomId, member_id: viewer.id, status: "PENDING", created: new Date() } });
  } catch (e) {
    // the same request, sent twice at once
    if (isUniqueViolation(e)) return true;
    throw e;
  }
  new Outbox().room({ type: "REQUEST_CREATED", roomId, requestId: request.id }).publish();
  return true;
}

/** Withdraws the viewer's open request to a room (a declined one stays). */
export async function cancelRequest(db: Db, viewer: Viewer, roomId: number): Promise<boolean> {
  const pending = await db.api_room_request.findFirst({ where: { room_id: roomId, member_id: viewer.id, status: "PENDING" } });
  if (!pending) return false;
  const { count } = await db.api_room_request.deleteMany({ where: { id: pending.id, status: "PENDING" } });
  if (count) new Outbox().room({ type: "REQUEST_REMOVED", roomId, requestId: pending.id }).publish();
  return count > 0;
}

/** Any member of the room accepts (the asker joins) or declines (the asker can't ask again). */
export async function respondToRequest(db: Db, viewer: Viewer, requestId: number, accept: boolean): Promise<boolean> {
  requireActive(viewer);
  const request = await db.api_room_request.findUnique({ where: { id: requestId } });
  const membership = await currentMembership(db, viewer.id);
  if (!request) throw badInput("This request is gone.");
  if (!membership || membership.room_id !== request.room_id) throw forbidden("Only members of the room can answer.");
  if (request.status !== "PENDING") throw badInput("This request was already answered.");
  const roomId = request.room_id;
  const asker = request.member_id;
  const outbox = new Outbox();

  if (!accept) {
    const { count } = await db.api_room_request.updateMany({
      where: { id: requestId, status: "PENDING" },
      data: { status: "DECLINED", decided_by_id: viewer.id, decided: new Date() },
    });
    if (!count) throw badInput("This request was already answered.");
    outbox.room({ type: "REQUEST_REMOVED", roomId, requestId }).member(asker, { type: "REQUEST_DECLINED", roomId }).publish();
    return true;
  }

  let at: Point;
  try {
    at = await db.$transaction(async (tx) => {
      const room = await lockRoom(tx, roomId);
      if (!room || room.closed) throw badInput("This room is closed.");
      if ((await currentMembership(tx, viewer.id))?.room_id !== roomId) throw forbidden("Only members of the room can answer.");
      const { count } = await tx.api_room_request.deleteMany({ where: { id: requestId, status: "PENDING" } });
      if (!count) throw badInput("This request was already answered.");
      await tx.api_room_member.create({ data: { room_id: roomId, member_id: asker, joined: new Date() } });
      await withdrawPendingRequests(tx, asker, outbox, roomId);
      return point(room);
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    // They joined or opened another room meanwhile: their request here is stale.
    const { count } = await db.api_room_request.deleteMany({ where: { id: requestId, status: "PENDING" } });
    if (count) new Outbox().room({ type: "REQUEST_REMOVED", roomId, requestId }).publish();
    throw badInput("They already joined another room.");
  }
  outbox
    .room({ type: "REQUEST_REMOVED", roomId, requestId })
    .room({ type: "MEMBER_JOINED", roomId, memberId: asker })
    .member(asker, { type: "REQUEST_ACCEPTED", roomId })
    .nearby(at.lat, at.lng)
    .publish();
  return true;
}

/**
 * Takes a member out of a room; closes the room when nobody is left (those still asking hear it
 * closed). Shared by leaveRoom and the clean-up, so both publish the same events. False when the
 * member wasn't in that room.
 */
export async function removeMember(db: Db, roomId: number, memberId: number): Promise<boolean> {
  const outbox = new Outbox();
  const removed = await db.$transaction(async (tx) => {
    const room = await lockRoom(tx, roomId);
    if (!room) return false;
    const { count } = await tx.api_room_member.deleteMany({ where: { room_id: roomId, member_id: memberId } });
    if (!count) return false;
    outbox.room({ type: "MEMBER_LEFT", roomId, memberId });
    await closeIfEmpty(tx, room, outbox);
    outbox.nearby(Number(room.lat), Number(room.lng));
    return true;
  });
  outbox.publish();
  return removed;
}

/** Closes an open room nobody is in, inside the caller's transaction (room row locked). */
async function closeIfEmpty(tx: Tx, room: { id: number; closed: Date | null }, outbox: Outbox): Promise<boolean> {
  if (room.closed) return false;
  if ((await tx.api_room_member.count({ where: { room_id: room.id } })) > 0) return false;
  await tx.api_room.update({ where: { id: room.id }, data: { closed: new Date() } });
  const pending = await tx.api_room_request.findMany({ where: { room_id: room.id, status: "PENDING" }, select: { member_id: true } });
  await tx.api_room_request.deleteMany({ where: { room_id: room.id } });
  outbox.room({ type: "CLOSED", roomId: room.id });
  for (const r of pending) outbox.member(r.member_id, { type: "ROOM_CLOSED", roomId: room.id });
  return true;
}

export async function leaveRoom(db: Db, viewer: Viewer): Promise<boolean> {
  const membership = await currentMembership(db, viewer.id);
  if (!membership) throw badInput("You're not in a room.");
  return removeMember(db, membership.room_id, viewer.id);
}

export async function sendRoomMessage(db: Db, viewer: Viewer, rawBody: string): Promise<RoomMessageRow> {
  requireActive(viewer);
  const body = rawBody.trim();
  if (!body) throw badInput("Write a message first.");
  if (body.length > MESSAGE_MAX) throw badInput(`A message has at most ${MESSAGE_MAX} characters.`);
  const membership = await currentMembership(db, viewer.id);
  if (!membership) throw badInput("You're not in a room.");
  const message = await db.api_room_message.create({
    data: { room_id: membership.room_id, author_id: viewer.id, body, created: new Date() },
  });
  new Outbox().room({ type: "MESSAGE", roomId: membership.room_id, messageId: message.id }).publish();
  return message;
}

// ---------------------------------------------------------------- clean-up

/**
 * Every 10 minutes (job nearby-cleanup): takes out room members who haven't sent their position for
 * 2 hours (app closed), closes rooms left empty, forgets positions older than a day and the
 * requests of closed rooms. Publishes the same events as a member leaving.
 */
export async function cleanupNearby(db: Db, now = new Date()): Promise<{ evicted: number; closed: number; presences: number; requests: number }> {
  const staleBefore = new Date(now.getTime() - STALE_MEMBER_HOURS * 3_600_000);
  const stale = await db.$queryRaw<{ room_id: number; member_id: number }[]>`
    SELECT rm.room_id, rm.member_id
    FROM api_room_member rm
    LEFT JOIN api_nearby_presence p ON p.member_id = rm.member_id
    WHERE p.updated IS NULL OR p.updated < ${staleBefore}
  `;
  let evicted = 0;
  for (const s of stale) if (await removeMember(db, Number(s.room_id), Number(s.member_id))) evicted++;

  let closed = 0;
  const empty = await db.$queryRaw<{ id: number }[]>`
    SELECT r.id FROM api_room r
    WHERE r.closed IS NULL AND NOT EXISTS (SELECT 1 FROM api_room_member rm WHERE rm.room_id = r.id)
  `;
  for (const e of empty) {
    const outbox = new Outbox();
    const did = await db.$transaction(async (tx) => {
      const room = await lockRoom(tx, Number(e.id));
      if (!room || !(await closeIfEmpty(tx, room, outbox))) return false;
      outbox.nearby(Number(room.lat), Number(room.lng));
      return true;
    });
    outbox.publish();
    if (did) closed++;
  }

  const { count: presences } = await db.api_nearby_presence.deleteMany({
    where: { updated: { lt: new Date(now.getTime() - 24 * 3_600_000) } },
  });
  const requests = await db.$executeRaw`
    DELETE rq FROM api_room_request rq JOIN api_room r ON r.id = rq.room_id WHERE r.closed IS NOT NULL
  `;
  return { evicted, closed, presences, requests };
}

