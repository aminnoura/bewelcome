/**
 * The account: email address, deletion, and the profile picture (src/member/account.ts, avatar.ts).
 */
import { GraphQLBoolean, GraphQLInt, GraphQLNonNull, GraphQLScalarType, GraphQLString, type GraphQLFieldConfigMap } from "graphql";
import { badInput, requireViewer, type Context } from "../context.ts";
import type { Row } from "../policy.ts";
import type { ExtraFields } from "./build.ts";
import { confirmEmailChange, deleteMyAccount, requestEmailChange } from "../member/account.ts";
import { AVATAR_SIZES, avatarUrl, removeAvatar, storeAvatar } from "../member/avatar.ts";

/** An uploaded file (GraphQL multipart request spec, which graphql-yoga parses into a File). */
export const FileScalar = new GraphQLScalarType({
  name: "File",
  description: "An uploaded file: send the request as multipart/form-data (graphql-multipart-request-spec).",
  serialize: () => {
    throw new Error("File is an input type only.");
  },
  parseValue: (value) => value,
  parseLiteral: () => {
    throw new Error("Upload files as variables in a multipart request.");
  },
});

export function accountFields(): ExtraFields {
  return {
    query: () => ({}),
    mutation: (): GraphQLFieldConfigMap<unknown, Context> => ({
      requestEmailChange: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description: "Starts a change of the viewer's email address: the new one gets a mail with a key (confirmEmailChange). The current address stays until then.",
        args: { email: { type: new GraphQLNonNull(GraphQLString) }, password: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: (_r, a: { email: string; password: string }, ctx) => requestEmailChange(ctx.db, requireViewer(ctx), a),
      },
      confirmEmailChange: {
        type: new GraphQLNonNull(GraphQLString),
        description: "Confirms the new email address with the key from the mail. Returns the address.",
        args: { key: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: (_r, a: { key: string }, ctx) => confirmEmailChange(ctx.db, requireViewer(ctx), a.key),
      },
      deleteMyAccount: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description:
          "Ends the viewer's membership (no more logins). The private data is removed a year after the last activity, or within a day with removeDataNow. Feedback goes to the BeWelcome team.",
        args: {
          password: { type: new GraphQLNonNull(GraphQLString) },
          feedback: { type: GraphQLString },
          removeDataNow: { type: GraphQLBoolean },
        },
        resolve: (_r, a: { password: string; feedback?: string; removeDataNow?: boolean }, ctx) => deleteMyAccount(ctx.db, requireViewer(ctx), a),
      },
      uploadAvatar: {
        type: new GraphQLNonNull(GraphQLString),
        description: "Sets the viewer's profile picture (JPEG, PNG, WebP…, at most 10 MB). Returns its link (avatarUrl, 128 pixels).",
        args: { file: { type: new GraphQLNonNull(FileScalar) } },
        resolve: async (_r, a: { file: unknown }, ctx) => {
          const viewer = requireViewer(ctx);
          const file = a.file as { arrayBuffer?: () => Promise<ArrayBuffer>; size?: number } | null;
          if (!file || typeof file.arrayBuffer !== "function") throw badInput("Send the picture as a file.");
          await storeAvatar(ctx.db, viewer.id, new Uint8Array(await file.arrayBuffer()));
          return avatarUrl(viewer.id, 128);
        },
      },
      removeAvatar: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description: "Removes the viewer's profile picture.",
        resolve: async (_r, _a, ctx) => {
          await removeAvatar(ctx.db, requireViewer(ctx).id);
          return true;
        },
      },
    }),
    typeFields: () => ({
      member: {
        avatarUrl: {
          type: GraphQLString,
          description: `A link to the member's profile picture, or null without one. It works for one to two weeks. Sizes: ${AVATAR_SIZES.join(", ")}.`,
          args: { size: { type: GraphQLInt, defaultValue: 128 } },
          resolve: async (row: Row, a: { size: number }, ctx: Context) => {
            requireViewer(ctx);
            const photo = await ctx.loader.load("member_photo", "member_id", row.id, {});
            return photo ? avatarUrl(row.id as number, a.size) : null;
          },
        },
      },
    }),
  };
}
