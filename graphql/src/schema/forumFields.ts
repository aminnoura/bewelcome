/**
 * Writing in the forums (src/member/forum.ts). Reading uses the generic `forumThreadList` /
 * `forumPostList` queries, narrowed by rox's forum rules (src/auth/forumAccess.ts).
 */
import { GraphQLBoolean, GraphQLEnumType, GraphQLInt, GraphQLNonNull, GraphQLString, type GraphQLFieldConfigMap } from "graphql";
import { requireViewer, type Context } from "../context.ts";
import type { ExtraFields } from "./build.ts";
import { editPost, markThreadRead, replyToThread, setThreadSubscription, startThread, type ForumVisibility } from "../member/forum.ts";

const Visibility = new GraphQLEnumType({
  name: "ForumVisibility",
  description: "Who reads a post in a group forum. Members-only groups always post GROUP_ONLY; the agora MEMBERS_ONLY.",
  values: { MEMBERS_ONLY: { value: "MembersOnly" }, GROUP_ONLY: { value: "GroupOnly" } },
});

export function forumFields(): ExtraFields {
  return {
    query: () => ({}),
    mutation: (types): GraphQLFieldConfigMap<unknown, Context> => ({
      startForumThread: {
        type: new GraphQLNonNull(types.get("forum_thread")!),
        description: "Starts a thread in a group's forum (members only) or the agora (no groupId). The text is plain text.",
        args: {
          groupId: { type: GraphQLInt },
          title: { type: new GraphQLNonNull(GraphQLString) },
          text: { type: new GraphQLNonNull(GraphQLString) },
          locale: { type: GraphQLString, description: "Language of the post (default en)." },
          visibility: { type: Visibility },
          subscribe: { type: GraphQLBoolean, description: "Follow the thread (default true)." },
        },
        resolve: (
          _r,
          a: { groupId?: number; title: string; text: string; locale?: string; visibility?: ForumVisibility; subscribe?: boolean },
          ctx,
        ) => startThread(ctx.db, requireViewer(ctx), a),
      },
      replyToForumThread: {
        type: new GraphQLNonNull(types.get("forum_post")!),
        description: "Replies in a thread. Following stays on unless subscribe is false, which stops it (as in rox).",
        args: {
          threadId: { type: new GraphQLNonNull(GraphQLInt) },
          text: { type: new GraphQLNonNull(GraphQLString) },
          locale: { type: GraphQLString },
          visibility: { type: Visibility },
          subscribe: { type: GraphQLBoolean },
        },
        resolve: (
          _r,
          a: { threadId: number; text: string; locale?: string; visibility?: ForumVisibility; subscribe?: boolean },
          ctx,
        ) => replyToThread(ctx.db, requireViewer(ctx), a),
      },
      editForumPost: {
        type: new GraphQLNonNull(types.get("forum_post")!),
        description:
          "Changes a post's text (plain text) in its own language, or adds it in another language (a translation). For a thread's first post, title sets the thread's title in that language too. Authors can edit until the post is locked (30 minutes after it got a reply); moderators always.",
        args: {
          postId: { type: new GraphQLNonNull(GraphQLInt) },
          text: { type: new GraphQLNonNull(GraphQLString) },
          locale: { type: GraphQLString, description: "Default: the post's own language." },
          title: { type: GraphQLString },
        },
        resolve: (_r, a: { postId: number; text: string; locale?: string; title?: string }, ctx) =>
          editPost(ctx.db, requireViewer(ctx), a),
      },
      setForumThreadSubscription: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description: "Follow (true) or stop following (false) a thread. Returns the new state.",
        args: { threadId: { type: new GraphQLNonNull(GraphQLInt) }, subscribed: { type: new GraphQLNonNull(GraphQLBoolean) } },
        resolve: (_r, a: { threadId: number; subscribed: boolean }, ctx) =>
          setThreadSubscription(ctx.db, requireViewer(ctx), a.threadId, a.subscribed),
      },
      markForumThreadRead: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description: "Notes that the viewer has read a thread they follow.",
        args: { threadId: { type: new GraphQLNonNull(GraphQLInt) } },
        resolve: async (_r, a: { threadId: number }, ctx) => {
          await markThreadRead(ctx.db, requireViewer(ctx), a.threadId);
          return true;
        },
      },
    }),
  };
}
