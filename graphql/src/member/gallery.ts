/**
 * The members' picture galleries, kept as rox keeps them (backend/src/Controller/GalleryController.php,
 * Service/MemberGallery.php, Service/GalleryImageFiles.php), so the website shows the same pictures:
 *
 * - gallery_items: a picture, its file in <data>/gallery/member<id>/<sha1>.<ext> as uploaded
 *   (JPEG, PNG or GIF, as rox accepts), with its size, type, title and description.
 * - gallery: an album; gallery_items_to_gallery puts a picture in one album (or none).
 * - Smaller copies are made on first use next to the original, with rox's prefixes: thumb (100,
 *   square), thumb1 (240), thumb2 (500), thumb3 (1600).
 *
 * This service serves them at /gallery/<id>/<size> behind a signed link (GalleryItems.url), for
 * members who may see the owner, as rox's MEMBER_VIEW.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import sharp from "sharp";
import type { Db } from "../db.ts";
import type { Viewer } from "../auth/viewer.ts";
import { config } from "../config.ts";
import { badInput } from "../context.ts";
import { checkQuery, signQuery } from "../auth/signedLinks.ts";
import { VISIBLE_MEMBER_STATUSES } from "../auth/memberStatus.ts";
import { MAX_UPLOAD_BYTES } from "./avatar.ts";

export const GALLERY_SIZES = { original: ["", 0], thumbnail: ["thumb", 100], small: ["thumb1", 240], medium: ["thumb2", 500], large: ["thumb3", 1600] } as const;
export type GallerySize = keyof typeof GALLERY_SIZES;
const FORMATS: Record<string, { ext: string; mime: string }> = {
  jpeg: { ext: "jpg", mime: "image/jpeg" },
  png: { ext: "png", mime: "image/png" },
  gif: { ext: "gif", mime: "image/gif" },
};
const MAX_PIXELS = 50_000_000;
const MAX_TITLE = 255;

const dir = (memberId: number) => `${config.dataDir}/gallery/member${memberId}`;
/** rox's check: a plain file name inside the member's folder. */
const usable = (file: string) => file !== "" && !file.includes("/") && !file.includes("\\") && !file.startsWith(".");
const plain = (s: string | null | undefined, max: number) => (s ?? "").replace(/<[^>]*>/g, "").trim().slice(0, max);

/** Who may see a member's pictures: themselves, or anyone while the owner is visible. */
export function galleryScope(v: Viewer) {
  return { OR: [{ user_id_foreign: v.id }, { member: { Status: { in: [...VISIBLE_MEMBER_STATUSES] } } }] };
}

async function ownAlbum(db: Db, viewer: Viewer, albumId: number) {
  const album = await db.gallery.findFirst({ where: { id: albumId, user_id_foreign: viewer.id } });
  if (!album) throw badInput("No such album.");
  return album;
}

async function ownPictures(db: Db, viewer: Viewer, ids: number[]) {
  const pictures = await db.gallery_items.findMany({ where: { id: { in: ids }, user_id_foreign: viewer.id } });
  if (pictures.length !== new Set(ids).size) throw badInput("No such picture.");
  return pictures;
}

/** rox's upload (handleImageUploadToGallery): the file as it came, in an album when one is given. */
export async function uploadPicture(
  db: Db,
  viewer: Viewer,
  bytes: Uint8Array,
  args: { originalName: string; albumId?: number | null; title?: string | null; description?: string | null },
) {
  if (bytes.byteLength > MAX_UPLOAD_BYTES) throw badInput("Pictures can be at most 10 MB.");
  let meta: Awaited<ReturnType<ReturnType<typeof sharp>["metadata"]>>;
  try {
    meta = await sharp(bytes, { limitInputPixels: MAX_PIXELS }).metadata();
  } catch {
    throw badInput("That file isn't a picture we can read.");
  }
  const format = meta.format ? FORMATS[meta.format] : undefined;
  if (!format || !meta.width || !meta.height) throw badInput("Pictures can be JPEG, PNG or GIF files.");
  const album = args.albumId ? await ownAlbum(db, viewer, args.albumId) : null;

  const file = `${createHash("sha1").update(randomBytes(32)).digest("hex")}.${format.ext}`;
  await mkdir(dir(viewer.id), { recursive: true });
  await writeFile(`${dir(viewer.id)}/${file}`, bytes);
  try {
    return await db.$transaction(async (tx) => {
      const picture = await tx.gallery_items.create({
        data: {
          file,
          original: plain(args.originalName, MAX_TITLE) || file,
          flags: Buffer.alloc(0),
          mimetype: format.mime,
          width: meta.width!,
          height: meta.height!,
          title: plain(args.title, MAX_TITLE),
          description: plain(args.description, 65_000),
          created: new Date(),
          user_id_foreign: viewer.id,
        },
      });
      if (album) await tx.gallery_items_to_gallery.create({ data: { gallery_id_foreign: album.id, item_id_foreign: picture.id } });
      return picture;
    });
  } catch (err) {
    await unlink(`${dir(viewer.id)}/${file}`).catch(() => undefined);
    throw err;
  }
}

/** Title, description and album (null: none) of one's picture; omitted ones stay. */
export async function updatePicture(
  db: Db,
  viewer: Viewer,
  args: { id: number; title?: string | null; description?: string | null; albumId?: number | null },
  albumGiven: boolean,
) {
  const [picture] = await ownPictures(db, viewer, [args.id]);
  if (albumGiven) await movePictures(db, viewer, [args.id], args.albumId ?? null);
  return db.gallery_items.update({
    where: { id: picture!.id },
    data: {
      ...(args.title != null ? { title: plain(args.title, MAX_TITLE) } : {}),
      ...(args.description != null ? { description: plain(args.description, 65_000) } : {}),
    },
  });
}

/** rox's moveToAlbum: out of their albums, into this one (null: none). */
export async function movePictures(db: Db, viewer: Viewer, ids: number[], albumId: number | null): Promise<void> {
  await ownPictures(db, viewer, ids);
  const album = albumId != null ? await ownAlbum(db, viewer, albumId) : null;
  await db.$transaction(async (tx) => {
    await tx.gallery_items_to_gallery.deleteMany({ where: { item_id_foreign: { in: ids } } });
    if (album) await tx.gallery_items_to_gallery.createMany({ data: ids.map((id) => ({ gallery_id_foreign: album.id, item_id_foreign: id })) });
  });
}

/** rox's delete: the rows, then the original and its copies. */
export async function deletePictures(db: Db, viewer: Viewer, ids: number[]): Promise<number> {
  const pictures = await ownPictures(db, viewer, ids);
  await db.$transaction(async (tx) => {
    await tx.gallery_items_to_gallery.deleteMany({ where: { item_id_foreign: { in: ids } } });
    await tx.gallery_comments.deleteMany({ where: { gallery_items_id_foreign: { in: ids } } });
    await tx.gallery_items.deleteMany({ where: { id: { in: ids } } });
  });
  for (const p of pictures) {
    if (!usable(p.file)) continue;
    await Promise.all(Object.values(GALLERY_SIZES).map(([prefix]) => unlink(`${dir(viewer.id)}/${prefix}${p.file}`).catch(() => undefined)));
  }
  return pictures.length;
}

export async function createAlbum(db: Db, viewer: Viewer, title: string) {
  const t = plain(title, MAX_TITLE);
  if (!t) throw badInput("Give the album a title.");
  return db.gallery.create({ data: { title: t, text: "", flags: Buffer.alloc(0), user_id_foreign: viewer.id } });
}

export async function renameAlbum(db: Db, viewer: Viewer, id: number, title: string) {
  await ownAlbum(db, viewer, id);
  const t = plain(title, MAX_TITLE);
  if (!t) throw badInput("Give the album a title.");
  return db.gallery.update({ where: { id }, data: { title: t } });
}

/** rox's deleteAlbum: the album goes, its pictures stay (without an album). */
export async function deleteAlbum(db: Db, viewer: Viewer, id: number): Promise<boolean> {
  await ownAlbum(db, viewer, id);
  await db.$transaction([
    db.gallery_items_to_gallery.deleteMany({ where: { gallery_id_foreign: id } }),
    db.gallery.delete({ where: { id } }),
  ]);
  return true;
}

// ---------------------------------------------------------------- files

/** The picture's file in a size (made from the original when missing), with its type; null if gone. */
export async function galleryImage(db: Db, id: number, size: GallerySize): Promise<{ bytes: Buffer; mime: string } | null> {
  const picture = await db.gallery_items.findUnique({ where: { id }, include: { member: { select: { Status: true } } } });
  if (!picture?.user_id_foreign || !usable(picture.file)) return null;
  // MEMBER_VIEW of the owner: a link outlives a member who left
  if (!(VISIBLE_MEMBER_STATUSES as readonly string[]).includes(picture.member?.Status ?? "")) return null;
  const folder = dir(picture.user_id_foreign);
  let original: Buffer;
  try {
    original = await readFile(`${folder}/${picture.file}`);
  } catch {
    return null;
  }
  const [prefix, bound] = GALLERY_SIZES[size];
  if (!prefix) return { bytes: original, mime: picture.mimetype };
  const copy = `${folder}/${prefix}${picture.file}`;
  try {
    const bytes = await readFile(copy);
    if (bytes.length > 0) return { bytes, mime: picture.mimetype };
  } catch {
    // made below
  }
  const square = size === "thumbnail";
  // rox: a picture already small enough is served as it is
  if (!square && picture.width <= bound && picture.height <= bound) return { bytes: original, mime: picture.mimetype };
  try {
    let image = sharp(original, { limitInputPixels: MAX_PIXELS, animated: false }).rotate();
    image = square ? image.resize(bound, bound, { fit: "cover" }) : image.resize(bound, bound, { fit: "inside", withoutEnlargement: true });
    const format = picture.mimetype === "image/png" ? "png" : picture.mimetype === "image/gif" ? "gif" : "jpeg";
    const bytes = await image.toFormat(format, format === "jpeg" ? { quality: 85 } : {}).toBuffer();
    await writeFile(copy, bytes).catch(() => undefined);
    return { bytes, mime: picture.mimetype };
  } catch {
    return { bytes: original, mime: picture.mimetype };
  }
}

export function galleryUrl(id: number, size: GallerySize): string {
  return `${config.publicUrl}/gallery/${id}/${size}?${signQuery(`gallery:${id}:${size}`)}`;
}

/** Checks a link of galleryUrl: the picture and size, or null. */
export function verifyGalleryRequest(url: URL): { id: number; size: GallerySize } | null {
  const m = url.pathname.match(/^\/gallery\/(\d+)\/(original|thumbnail|small|medium|large)$/);
  if (!m) return null;
  const id = Number(m[1]);
  const size = m[2] as GallerySize;
  return checkQuery(`gallery:${id}:${size}`, url) ? { id, size } : null;
}
