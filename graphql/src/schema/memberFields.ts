/**
 * What a member does in the app: inbox, messages, hosting requests, activities, groups,
 * hosting settings. Unlike the generic admin mutations, each one checks its own rules
 * (src/member/*).
 */
import {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLString,
  type GraphQLFieldConfigMap,
  type GraphQLNullableInputType,
  type GraphQLNullableOutputType,
} from "graphql";
import { config } from "../config.ts";
import { badInput, requireViewer, type Context } from "../context.ts";
import { DateTimeScalar } from "./scalars.ts";
import { readScope, type ExtraFields } from "./build.ts";
import {
  conversationMessages,
  listConversations,
  markConversationRead,
  replyToConversation,
  respondToHostingRequest,
  sendHostingRequest,
  sendMessage,
  type ConversationSummary,
} from "../member/messaging.ts";
import { answerActivity, joinGroup, leaveActivity, leaveGroup } from "../member/community.ts";

const nonNull = <T extends GraphQLNullableOutputType & GraphQLNullableInputType>(t: T) => new GraphQLNonNull(t);
const nonNullOut = (t: GraphQLObjectType) => new GraphQLNonNull(t);
const listOf = (t: GraphQLObjectType) => new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(t)));

const HostingRequestAction = new GraphQLEnumType({
  name: "HostingRequestAction",
  description: "The host (or invited member) accepts, answers maybe or declines; the member who asked cancels.",
  values: { ACCEPT: {}, TENTATIVE: {}, DECLINE: {}, CANCEL: {} },
});
const ActivityAnswer = new GraphQLEnumType({ name: "ActivityAnswer", values: { GOING: {}, MAYBE: {}, NOT_GOING: {} } });

export function memberFields(): ExtraFields {
  let Conversation: GraphQLObjectType<ConversationSummary, Context> | null = null;

  const conversationType = (types: Map<string, GraphQLObjectType>) => {
    if (Conversation) return Conversation;
    const Message = types.get("message")!;
    const Member = types.get("member")!;
    const Request = types.get("request")!;
    Conversation = new GraphQLObjectType<ConversationSummary, Context>({
      name: "Conversation",
      description: "Messages sharing a subject, as rox's inbox groups them.",
      fields: {
        id: {
          type: nonNull(GraphQLInt),
          description: "Id of the first message: stays the same as the conversation grows. Any message id of the conversation works for the conversation mutations.",
          resolve: (c) => c.firstMessageId,
        },
        lastMessage: {
          type: nonNullOut(Message),
          resolve: (c, _a, ctx) => ctx.db.message.findUnique({ where: { id: c.lastMessageId } }),
        },
        messageCount: { type: nonNull(GraphQLInt) },
        unreadCount: { type: nonNull(GraphQLInt) },
        isHostingRequest: { type: nonNull(GraphQLBoolean), resolve: (c) => c.requestId != null },
        iAskedForHosting: {
          type: nonNull(GraphQLBoolean),
          description: "The viewer started the conversation (for a hosting request: the guest).",
          resolve: (c, _a, ctx) => c.initiatorId === requireViewer(ctx).id,
        },
        hostingRequest: {
          type: Request,
          description: "The request with its current status (0 open, 1 cancelled, 2 declined, 4 tentative, 8 accepted).",
          resolve: (c, _a, ctx) => (c.requestId == null ? null : ctx.db.request.findUnique({ where: { id: c.requestId } })),
        },
        otherMember: {
          type: Member,
          resolve: async (c, _a, ctx) => {
            const viewer = requireViewer(ctx);
            const last = await ctx.db.message.findUnique({ where: { id: c.lastMessageId } });
            if (!last) return null;
            const otherId = last.sender_id === viewer.id ? last.receiver_id : last.sender_id;
            const scope = readScope("member", viewer);
            return scope === false ? null : ctx.loader.load("member", "id", otherId, scope);
          },
        },
        messages: {
          type: listOf(Message),
          description: "Every message of the conversation, oldest first.",
          resolve: (c, _a, ctx) => conversationMessages(ctx.db, requireViewer(ctx), c.lastMessageId),
        },
      },
    });
    return Conversation;
  };

  const page = (take?: number | null, skip?: number | null) => {
    const t = take ?? config.defaultPageSize;
    const s = skip ?? 0;
    if (t < 0 || t > config.maxPageSize || s < 0) throw badInput(`take must be between 0 and ${config.maxPageSize}.`);
    return { take: t, skip: s };
  };

  return {
    query: (types): GraphQLFieldConfigMap<unknown, Context> => ({
      myConversations: {
        type: listOf(conversationType(types)),
        description: "The viewer's inbox: one entry per conversation, most recent first.",
        args: { take: { type: GraphQLInt }, skip: { type: GraphQLInt }, unreadOnly: { type: GraphQLBoolean } },
        resolve: (_r, a: { take?: number; skip?: number; unreadOnly?: boolean }, ctx) =>
          listConversations(ctx.db, requireViewer(ctx), { ...page(a.take, a.skip), unreadOnly: !!a.unreadOnly }),
      },
      myUnreadMessageCount: {
        type: nonNull(GraphQLInt),
        resolve: (_r, _a, ctx) => {
          const viewer = requireViewer(ctx);
          return ctx.db.message.count({
            where: {
              receiver_id: viewer.id,
              folder: "Normal",
              first_read: null,
              AND: [{ OR: [{ delete_request: null }, { NOT: { delete_request: { contains: "receiverdeleted" } } }] }],
            },
          });
        },
      },
      conversation: {
        type: conversationType(types),
        description: "The conversation a message belongs to.",
        args: { messageId: { type: nonNull(GraphQLInt) } },
        resolve: async (_r, a: { messageId: number }, ctx) => {
          const viewer = requireViewer(ctx);
          const messages = await conversationMessages(ctx.db, viewer, a.messageId);
          const last = messages[messages.length - 1]!;
          const requestId = [...messages].reverse().find((m) => m.request_id != null)?.request_id ?? null;
          return {
            firstMessageId: messages[0]!.id,
            lastMessageId: last.id,
            messageCount: messages.length,
            unreadCount: messages.filter((m) => m.receiver_id === viewer.id && m.first_read == null).length,
            requestId,
            initiatorId: last.initiator_id,
          } satisfies ConversationSummary;
        },
      },
    }),

    mutation: (types): GraphQLFieldConfigMap<unknown, Context> => {
      const Message = types.get("message")!;
      return {
        sendMessage: {
          type: nonNullOut(Message),
          description: "Starts a conversation. The body is plain text.",
          args: {
            toMemberId: { type: nonNull(GraphQLInt) },
            subject: { type: nonNull(GraphQLString) },
            body: { type: nonNull(GraphQLString) },
          },
          resolve: (_r, a: { toMemberId: number; subject: string; body: string }, ctx) => sendMessage(ctx.db, requireViewer(ctx), a),
        },
        replyToConversation: {
          type: nonNullOut(Message),
          args: { messageId: { type: nonNull(GraphQLInt) }, body: { type: nonNull(GraphQLString) } },
          resolve: (_r, a: { messageId: number; body: string }, ctx) => replyToConversation(ctx.db, requireViewer(ctx), a),
        },
        markConversationRead: {
          type: nonNull(GraphQLInt),
          description: "Marks the viewer's unread messages in the conversation as read; returns how many.",
          args: { messageId: { type: nonNull(GraphQLInt) } },
          resolve: (_r, a: { messageId: number }, ctx) => markConversationRead(ctx.db, requireViewer(ctx), a.messageId),
        },
        sendHostingRequest: {
          type: nonNullOut(Message),
          args: {
            hostId: { type: nonNull(GraphQLInt) },
            arrival: { type: nonNull(DateTimeScalar) },
            departure: { type: DateTimeScalar },
            numberOfTravellers: { type: nonNull(GraphQLInt) },
            flexible: { type: GraphQLBoolean },
            subject: { type: nonNull(GraphQLString) },
            body: { type: nonNull(GraphQLString) },
          },
          resolve: (_r, a, ctx) => sendHostingRequest(ctx.db, requireViewer(ctx), a as Parameters<typeof sendHostingRequest>[2]),
        },
        respondToHostingRequest: {
          type: nonNullOut(Message),
          args: {
            messageId: { type: nonNull(GraphQLInt) },
            action: { type: nonNull(HostingRequestAction) },
            body: { type: GraphQLString },
          },
          resolve: (_r, a, ctx) => respondToHostingRequest(ctx.db, requireViewer(ctx), a as Parameters<typeof respondToHostingRequest>[2]),
        },
        answerActivity: {
          type: nonNullOut(types.get("activity")!),
          args: {
            activityId: { type: nonNull(GraphQLInt) },
            answer: { type: nonNull(ActivityAnswer) },
            comment: { type: GraphQLString },
          },
          resolve: (_r, a, ctx) => answerActivity(ctx.db, requireViewer(ctx), a as Parameters<typeof answerActivity>[2]),
        },
        leaveActivity: {
          type: nonNull(GraphQLBoolean),
          args: { activityId: { type: nonNull(GraphQLInt) } },
          resolve: (_r, a: { activityId: number }, ctx) => leaveActivity(ctx.db, requireViewer(ctx), a.activityId),
        },
        joinGroup: {
          type: nonNullOut(types.get("group_membership")!),
          description: "Public groups: member straight away (status In). Others: an application (WantToBeIn).",
          args: { groupId: { type: nonNull(GraphQLInt) }, reason: { type: GraphQLString } },
          resolve: (_r, a: { groupId: number; reason?: string }, ctx) => joinGroup(ctx.db, requireViewer(ctx), a),
        },
        leaveGroup: {
          type: nonNull(GraphQLBoolean),
          args: { groupId: { type: nonNull(GraphQLInt) } },
          resolve: (_r, a: { groupId: number }, ctx) => leaveGroup(ctx.db, requireViewer(ctx), a.groupId),
        },
      };
    },
  };
}

