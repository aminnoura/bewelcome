/**
 * The viewer's picture gallery and albums (src/member/gallery.ts). Reading goes through the
 * generated galleryItemsList / galleryList queries; GalleryItems.url links to the files.
 */
import { GraphQLBoolean, GraphQLEnumType, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLString, type GraphQLFieldConfigMap } from "graphql";
import { badInput, requireViewer, type Context } from "../context.ts";
import type { Row } from "../policy.ts";
import type { ExtraFields } from "./build.ts";
import { FileScalar } from "./accountFields.ts";
import { requireActive } from "../member/messaging.ts";
import {
  createAlbum,
  deleteAlbum,
  deletePictures,
  galleryUrl,
  movePictures,
  renameAlbum,
  updatePicture,
  uploadPicture,
  type GallerySize,
} from "../member/gallery.ts";

const Size = new GraphQLEnumType({
  name: "GalleryPictureSize",
  description: "rox's sizes: the original, a 100-pixel square, and at most 240, 500 or 1600 pixels.",
  values: { ORIGINAL: { value: "original" }, THUMBNAIL: { value: "thumbnail" }, SMALL: { value: "small" }, MEDIUM: { value: "medium" }, LARGE: { value: "large" } },
});

const ids = { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLInt))) };

export function galleryFields(): ExtraFields {
  return {
    query: () => ({}),
    mutation: (types): GraphQLFieldConfigMap<unknown, Context> => ({
      uploadGalleryPicture: {
        type: new GraphQLNonNull(types.get("gallery_items")!),
        description: "Adds a picture (JPEG, PNG or GIF, at most 10 MB) to the viewer's gallery, in one of their albums when albumId is given.",
        args: {
          file: { type: new GraphQLNonNull(FileScalar) },
          albumId: { type: GraphQLInt },
          title: { type: GraphQLString },
          description: { type: GraphQLString },
        },
        resolve: async (_r, a: { file: unknown; albumId?: number; title?: string; description?: string }, ctx) => {
          const viewer = requireViewer(ctx);
          requireActive(viewer, "add pictures");
          const file = a.file as { arrayBuffer?: () => Promise<ArrayBuffer>; name?: string } | null;
          if (!file || typeof file.arrayBuffer !== "function") throw badInput("Send the picture as a file.");
          return uploadPicture(ctx.db, viewer, new Uint8Array(await file.arrayBuffer()), { originalName: file.name ?? "", ...a });
        },
      },
      updateGalleryPicture: {
        type: new GraphQLNonNull(types.get("gallery_items")!),
        description: "Changes the title or description of one of the viewer's pictures, or moves it to an album (albumId null: out of its album).",
        args: { id: { type: new GraphQLNonNull(GraphQLInt) }, title: { type: GraphQLString }, description: { type: GraphQLString }, albumId: { type: GraphQLInt } },
        resolve: (_r, a: { id: number; title?: string; description?: string; albumId?: number | null }, ctx) =>
          updatePicture(ctx.db, requireViewer(ctx), a, "albumId" in a),
      },
      moveGalleryPictures: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description: "Moves pictures of the viewer to one of their albums, or out of their albums (albumId null).",
        args: { ids, albumId: { type: GraphQLInt } },
        resolve: async (_r, a: { ids: number[]; albumId?: number | null }, ctx) => {
          await movePictures(ctx.db, requireViewer(ctx), a.ids, a.albumId ?? null);
          return true;
        },
      },
      deleteGalleryPictures: {
        type: new GraphQLNonNull(GraphQLInt),
        description: "Deletes pictures of the viewer, with their files. Returns how many.",
        args: { ids },
        resolve: (_r, a: { ids: number[] }, ctx) => deletePictures(ctx.db, requireViewer(ctx), a.ids),
      },
      createGalleryAlbum: {
        type: new GraphQLNonNull(types.get("gallery")!),
        args: { title: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: (_r, a: { title: string }, ctx) => createAlbum(ctx.db, requireViewer(ctx), a.title),
      },
      renameGalleryAlbum: {
        type: new GraphQLNonNull(types.get("gallery")!),
        args: { id: { type: new GraphQLNonNull(GraphQLInt) }, title: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: (_r, a: { id: number; title: string }, ctx) => renameAlbum(ctx.db, requireViewer(ctx), a.id, a.title),
      },
      deleteGalleryAlbum: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description: "Deletes one of the viewer's albums; its pictures stay, without an album.",
        args: { id: { type: new GraphQLNonNull(GraphQLInt) } },
        resolve: (_r, a: { id: number }, ctx) => deleteAlbum(ctx.db, requireViewer(ctx), a.id),
      },
    }),
    typeFields: () => ({
      gallery_items: {
        url: {
          type: new GraphQLNonNull(GraphQLString),
          description: "A link to the picture in a size, for <img> tags without the token. It works for one to two weeks.",
          args: { size: { type: Size, defaultValue: "medium" } },
          resolve: (row: Row, a: { size: GallerySize }, ctx: Context) => {
            requireViewer(ctx);
            return galleryUrl(row.id as number, a.size);
          },
        },
      },
    }),
  };
}
