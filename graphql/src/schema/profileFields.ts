/**
 * Profile texts, hosting settings and comments (src/member/profile.ts, community.ts).
 */
import {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLString,
  type GraphQLFieldConfigMap,
} from "graphql";
import { requireViewer, type Context } from "../context.ts";
import type { Viewer } from "../auth/viewer.ts";
import type { Db } from "../db.ts";
import { readScope, type ExtraFields } from "./build.ts";
import {
  COMMENT_RELATIONS,
  PROFILE_TEXT_FIELDS,
  deleteMyProfileLanguage,
  profileLanguages,
  profileTexts,
  updateMyProfileTexts,
  writeComment,
  type CommentQuality,
  type CommentRelation,
  type ProfileTextKey,
} from "../member/profile.ts";
import { HOST_OFFERS, HOST_RESTRICTIONS, updateMyHosting } from "../member/community.ts";

const textKeys = Object.keys(PROFILE_TEXT_FIELDS) as ProfileTextKey[];

const ProfileTexts = new GraphQLObjectType({
  name: "ProfileTexts",
  description: "A member's profile texts in one language (HTML, as stored by rox; null when empty).",
  fields: {
    language: { type: new GraphQLNonNull(GraphQLString) },
    ...Object.fromEntries(textKeys.map((k) => [k, { type: GraphQLString }])),
  },
});

const ProfileTextsInput = new GraphQLInputObjectType({
  name: "ProfileTextsInput",
  description: "Plain text for each field to change; an empty string removes it, a missing field stays as it is.",
  fields: Object.fromEntries(textKeys.map((k) => [k, { type: GraphQLString }])),
});

const HostOffer = new GraphQLEnumType({
  name: "HostOffer",
  values: Object.fromEntries(Object.entries(HOST_OFFERS).map(([k, v]) => [k, { value: v }])),
});
const HostRestriction = new GraphQLEnumType({
  name: "HostRestriction",
  values: Object.fromEntries(Object.entries(HOST_RESTRICTIONS).map(([k, v]) => [k, { value: v }])),
});
const Accommodation = new GraphQLEnumType({
  name: "Accommodation",
  values: { YES: { value: "yes" }, NO: { value: "no" } },
});
const CommentQualityEnum = new GraphQLEnumType({
  name: "CommentQuality",
  values: { POSITIVE: { value: "positive" }, NEUTRAL: { value: "neutral" }, NEGATIVE: { value: "negative" } },
});
const CommentRelationEnum = new GraphQLEnumType({
  name: "CommentRelation",
  values: Object.fromEntries(COMMENT_RELATIONS.map((r) => [r.toUpperCase(), { value: r }])),
});

/** The member, if the viewer may see them. */
async function visibleMember(db: Db, viewer: Viewer, memberId: number): Promise<boolean> {
  if (memberId === viewer.id) return true;
  const scope = readScope("member", viewer);
  if (scope === false) return false;
  return (await db.member.count({ where: { AND: [{ id: memberId }, scope] } })) > 0;
}

export function profileFields(): ExtraFields {
  return {
    query: (): GraphQLFieldConfigMap<unknown, Context> => ({
      profileTexts: {
        type: ProfileTexts,
        description: "A member's profile texts in a language (default English). Null for members the viewer can't see.",
        args: { memberId: { type: new GraphQLNonNull(GraphQLInt) }, language: { type: GraphQLString, defaultValue: "en" } },
        resolve: async (_r, a: { memberId: number; language: string }, ctx) => {
          const viewer = requireViewer(ctx);
          if (!(await visibleMember(ctx.db, viewer, a.memberId))) return null;
          return { language: a.language, ...(await profileTexts(ctx.db, a.memberId, a.language)) };
        },
      },
      profileLanguages: {
        type: new GraphQLList(new GraphQLNonNull(GraphQLString)),
        description: "The languages a member's profile is written in, English first.",
        args: { memberId: { type: new GraphQLNonNull(GraphQLInt) } },
        resolve: async (_r, a: { memberId: number }, ctx) => {
          const viewer = requireViewer(ctx);
          if (!(await visibleMember(ctx.db, viewer, a.memberId))) return null;
          return profileLanguages(ctx.db, a.memberId);
        },
      },
    }),
    mutation: (types): GraphQLFieldConfigMap<unknown, Context> => ({
      updateMyProfileTexts: {
        type: new GraphQLNonNull(ProfileTexts),
        description: "Writes the viewer's profile texts in a language; a new language is added to the profile.",
        args: { language: { type: GraphQLString, defaultValue: "en" }, texts: { type: new GraphQLNonNull(ProfileTextsInput) } },
        resolve: async (_r, a: { language: string; texts: Partial<Record<ProfileTextKey, string | null>> }, ctx) => ({
          language: a.language,
          ...(await updateMyProfileTexts(ctx.db, requireViewer(ctx), a.language, a.texts)),
        }),
      },
      deleteMyProfileLanguage: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description: "Removes a language from the viewer's profile with its texts (not English).",
        args: { language: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: (_r, a: { language: string }, ctx) => deleteMyProfileLanguage(ctx.db, requireViewer(ctx), a.language),
      },
      updateMyHosting: {
        type: new GraphQLNonNull(types.get("member")!),
        description: "The viewer's hosting settings. Offers and restrictions replace the current ones; an empty list clears them.",
        args: {
          accommodation: { type: Accommodation },
          maxGuests: { type: GraphQLInt },
          hostingInterest: { type: GraphQLInt, description: "1–10." },
          offers: { type: new GraphQLList(new GraphQLNonNull(HostOffer)) },
          restrictions: { type: new GraphQLList(new GraphQLNonNull(HostRestriction)) },
        },
        resolve: (_r, a: Parameters<typeof updateMyHosting>[2], ctx) => updateMyHosting(ctx.db, requireViewer(ctx), a),
      },
      writeComment: {
        type: new GraphQLNonNull(types.get("comment")!),
        description:
          "Writes the viewer's comment about another member, or changes it (one per member). Negative comments are checked " +
          "by the safety team and can't be changed afterwards. The member is mailed.",
        args: {
          toMemberId: { type: new GraphQLNonNull(GraphQLInt) },
          quality: { type: new GraphQLNonNull(CommentQualityEnum) },
          relations: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(CommentRelationEnum))) },
          text: { type: new GraphQLNonNull(GraphQLString) },
          newExperience: { type: GraphQLBoolean, description: "When changing it: about a new stay or meeting (moves its date)." },
        },
        resolve: (
          _r,
          a: { toMemberId: number; quality: CommentQuality; relations: CommentRelation[]; text: string; newExperience?: boolean },
          ctx,
        ) => writeComment(ctx.db, requireViewer(ctx), a),
      },
    }),
  };
}
