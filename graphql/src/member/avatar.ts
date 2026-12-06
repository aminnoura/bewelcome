/**
 * Profile pictures, kept where and how rox keeps them (backend/src/Controller/AvatarController.php),
 * so the website and this service show the same picture:
 *
 * - <data>/user/avatars/<id>_original: the uploaded picture, written again at quality 90 in its own
 *   format (no extension); member_photo points at it.
 * - <id>_<size>_<size>: a square JPEG thumbnail, cut from the middle and made on first use (rox
 *   also writes .webp ones for its pages).
 *
 * This service serves them itself at /avatars/<id>/<size>, behind a signed link that expires
 * (Member.avatarUrl): images load without the Authorization header, and only members get links.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import sharp from "sharp";
import type { Db } from "../db.ts";
import { config } from "../config.ts";
import { badInput } from "../context.ts";

const dir = () => `${config.dataDir}/user/avatars`;
/** rox's DataRetentionCommand::AVATAR_SIZES, the ones it asks for. Other sizes aren't made. */
export const AVATAR_SIZES = [24, 30, 32, 36, 44, 48, 50, 64, 72, 96, 100, 120, 128, 150, 160, 192, 200, 320, 480, 500, 800];
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_PIXELS = 50_000_000;

/** Removes every avatar file of the member (<id>_*), as rox does before storing a new one. */
export async function removeAvatarFiles(memberId: number): Promise<void> {
  let files: string[];
  try {
    files = await readdir(dir());
  } catch {
    return;
  }
  await Promise.all(files.filter((f) => f.startsWith(`${memberId}_`)).map((f) => unlink(`${dir()}/${f}`).catch(() => undefined)));
}

/** Stores an uploaded picture as the member's avatar. */
export async function storeAvatar(db: Db, memberId: number, bytes: Uint8Array): Promise<void> {
  if (bytes.byteLength > MAX_UPLOAD_BYTES) throw badInput("Pictures can be at most 10 MB.");
  let image: ReturnType<typeof sharp>;
  let format: "jpeg" | "png" | "webp";
  try {
    image = sharp(bytes, { limitInputPixels: MAX_PIXELS }).rotate(); // EXIF orientation applied
    const meta = await image.metadata();
    if (!meta.width || !meta.height) throw new Error("no size");
    // rox keeps the format; anything else (gif, heif, …) becomes a JPEG
    format = meta.format === "png" || meta.format === "webp" ? meta.format : "jpeg";
  } catch {
    throw badInput("That file isn't a picture we can read.");
  }
  const original = await image.toFormat(format, { quality: 90 }).toBuffer();
  await mkdir(dir(), { recursive: true });
  await removeAvatarFiles(memberId);
  await writeFile(`${dir()}/${memberId}_original`, original);
  // rox's FilePath: relative to its public/ folder
  const filePath = `../data/user/avatars/${memberId}_original`;
  await db.member_photo.upsert({
    where: { member_id: memberId },
    create: { member_id: memberId, FilePath: filePath, created: new Date() },
    update: { FilePath: filePath, created: new Date() },
  });
}

export async function removeAvatar(db: Db, memberId: number): Promise<void> {
  await removeAvatarFiles(memberId);
  await db.member_photo.deleteMany({ where: { member_id: memberId } });
}

/** The thumbnail of a size (made from the original when missing), or null without a picture. */
export async function avatarImage(memberId: number, size: number): Promise<Buffer | null> {
  if (!AVATAR_SIZES.includes(size)) return null;
  const file = `${dir()}/${memberId}_${size}_${size}`;
  try {
    return await readFile(file);
  } catch {
    // made below
  }
  let original: Buffer;
  try {
    original = await readFile(`${dir()}/${memberId}_original`);
  } catch {
    return null;
  }
  const thumb = await sharp(original, { limitInputPixels: MAX_PIXELS }).resize(size, size, { fit: "cover", position: "centre" }).jpeg({ quality: 85 }).toBuffer();
  await writeFile(file, thumb).catch(() => undefined);
  return thumb;
}

// ---------------------------------------------------------------- signed links

const WEEK = 7 * 86_400;
const sign = (memberId: number, size: number, expires: number) =>
  createHmac("sha256", config.jwtSecret).update(`avatar:${memberId}:${size}:${expires}`).digest("base64url");

/**
 * A link to the member's avatar that works for one to two weeks. The expiry is rounded to the week,
 * so the link (and the image cache) stays the same for a week.
 */
export function avatarUrl(memberId: number, size: number): string {
  const s = AVATAR_SIZES.includes(size) ? size : 128;
  const expires = (Math.floor(Date.now() / 1000 / WEEK) + 2) * WEEK;
  return `${config.publicUrl}/avatars/${memberId}/${s}?e=${expires}&s=${sign(memberId, s, expires)}`;
}

/** Checks a link of avatarUrl: the member and size, or null. */
export function verifyAvatarRequest(url: URL): { memberId: number; size: number } | null {
  const m = url.pathname.match(/^\/avatars\/(\d+)\/(\d+)$/);
  if (!m) return null;
  const memberId = Number(m[1]);
  const size = Number(m[2]);
  const expires = Number(url.searchParams.get("e"));
  const given = url.searchParams.get("s") ?? "";
  if (!Number.isInteger(expires) || expires * 1000 < Date.now()) return null;
  const expected = Buffer.from(sign(memberId, size, expires));
  const actual = Buffer.from(given);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  return { memberId, size };
}
