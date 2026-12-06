/**
 * Nearby people and chat rooms (src/nearby/): queries, mutations, and the subscriptions the app
 * reads over SSE (Accept: text/event-stream on /graphql).
 */
import {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLFloat,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLString,
  type GraphQLFieldConfigMap,
  type GraphQLNullableOutputType,
} from "graphql";
import { badInput, requireViewer, type Context } from "../context.ts";
import { DateTimeScalar } from "./scalars.ts";
import { readScope, type ExtraFields } from "./build.ts";
import {
  NEARBY_TOPIC,
  Subscription,
  memberTopic,
  pipe,
  roomTopic,
  type NearbySignal,
  type RoomEvent,
  type ViewerEvent,
} from "../nearby/events.ts";
import { MAX_RADIUS_KM, distanceKm, freshPresence, nearbyPeople, updatePresence, type NearbyPersonRow } from "../nearby/presence.ts";
import {
  cancelRequest,
  createRoom,
  currentMembership,
  leaveRoom,
  myRoom,
  nearbyRooms,
  requestToJoin,
  respondToRequest,
  roomMessages,
  sendRoomMessage,
  type MyRoom,
  type RoomMessageRow,
  type RoomRequestRow,
  type RoomView,
} from "../nearby/rooms.ts";

/** nearbyChanged waits this long after a change, so a burst of changes is one signal. */
export const NEARBY_COALESCE_MS = 1000;

const nonNull = <T extends GraphQLNullableOutputType>(t: T) => new GraphQLNonNull(t);
const listOf = <T extends GraphQLNullableOutputType>(t: T) => new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(t)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A member as the viewer may see them, or null. */
function loadMember(ctx: Context, id: number) {
  const scope = readScope("member", requireViewer(ctx));
  return scope === false ? Promise.resolve(null) : ctx.loader.load("member", "id", id, scope);
}

async function loadMembers(ctx: Context, ids: number[]) {
  const rows = await Promise.all(ids.map((id) => loadMember(ctx, id)));
  return rows.filter((r) => r != null);
}

const RequestStatus = new GraphQLEnumType({
  name: "RoomRequestStatus",
  description: "The viewer's request to join a room: none, waiting for an answer, or declined (can't ask that room again).",
  values: { NONE: {}, PENDING: {}, DECLINED: {} },
});
const RoomEventType = new GraphQLEnumType({
  name: "RoomEventType",
  values: { MESSAGE: {}, MEMBER_JOINED: {}, MEMBER_LEFT: {}, REQUEST_CREATED: {}, REQUEST_REMOVED: {}, CLOSED: {} },
});
const ViewerEventType = new GraphQLEnumType({
  name: "ViewerEventType",
  values: { REQUEST_ACCEPTED: {}, REQUEST_DECLINED: {}, ROOM_CLOSED: {} },
});

export function nearbyFields(): ExtraFields {
  let built: ReturnType<typeof buildTypes> | null = null;
  const typesOf = (types: Map<string, GraphQLObjectType>) => (built ??= buildTypes(types.get("member")!));

  function buildTypes(Member: GraphQLObjectType) {
    const NearbyPerson = new GraphQLObjectType<{ member: unknown; distanceKm: number }, Context>({
      name: "NearbyPerson",
      fields: {
        member: { type: nonNull(Member) },
        distanceKm: { type: nonNull(GraphQLFloat), description: "Rounded to 0.1 km." },
      },
    });
    const Room = new GraphQLObjectType<RoomView, Context>({
      name: "Room",
      description: "A chat room of members near each other. Shows who is in it before joining.",
      fields: {
        id: { type: nonNull(GraphQLInt) },
        name: { type: nonNull(GraphQLString) },
        createdAt: { type: nonNull(DateTimeScalar), resolve: (r) => r.created },
        distanceKm: { type: GraphQLFloat, description: "From the viewer, rounded to 0.1 km; null without a fresh position." },
        members: { type: listOf(Member), description: "Earliest first.", resolve: (r, _a, ctx) => loadMembers(ctx, r.memberIds) },
        memberCount: { type: nonNull(GraphQLInt), resolve: (r) => r.memberIds.length },
        viewerIsMember: { type: nonNull(GraphQLBoolean) },
        viewerRequestStatus: { type: nonNull(RequestStatus) },
      },
    });
    const RoomRequest = new GraphQLObjectType<RoomRequestRow, Context>({
      name: "RoomRequest",
      description: "A member asking to join; any member of the room answers.",
      fields: {
        id: { type: nonNull(GraphQLInt) },
        member: { type: Member, resolve: (r, _a, ctx) => loadMember(ctx, r.member_id) },
        createdAt: { type: nonNull(DateTimeScalar), resolve: (r) => r.created },
      },
    });
    const RoomMessage = new GraphQLObjectType<RoomMessageRow, Context>({
      name: "RoomMessage",
      fields: {
        id: { type: nonNull(GraphQLInt), description: "Grows with each message: the order, and the cursor for roomMessages." },
        author: { type: Member, resolve: (m, _a, ctx) => loadMember(ctx, m.author_id) },
        body: { type: nonNull(GraphQLString) },
        createdAt: { type: nonNull(DateTimeScalar), resolve: (m) => m.created },
      },
    });
    const MyRoomType = new GraphQLObjectType<MyRoom, Context>({
      name: "MyRoom",
      fields: {
        room: { type: nonNull(Room) },
        requests: { type: listOf(RoomRequest), description: "Open requests, oldest first." },
        messages: { type: listOf(RoomMessage), description: "The last 50, oldest first (ascending id)." },
      },
    });
    const RoomMessagePage = new GraphQLObjectType<{ messages: RoomMessageRow[]; hasMore: boolean }, Context>({
      name: "RoomMessagePage",
      fields: {
        messages: { type: listOf(RoomMessage), description: "Oldest first (ascending id)." },
        hasMore: { type: nonNull(GraphQLBoolean), description: "There are messages before these." },
      },
    });
    const RoomEventT = new GraphQLObjectType<RoomEvent, Context>({
      name: "RoomEvent",
      fields: {
        type: { type: nonNull(RoomEventType) },
        roomId: { type: nonNull(GraphQLInt) },
        member: {
          type: Member,
          description: "MEMBER_JOINED, MEMBER_LEFT: who.",
          resolve: (e, _a, ctx) => (e.memberId == null ? null : loadMember(ctx, e.memberId)),
        },
        message: {
          type: RoomMessage,
          description: "MESSAGE: the new message.",
          resolve: (e, _a, ctx) => (e.messageId == null ? null : ctx.db.api_room_message.findUnique({ where: { id: e.messageId } })),
        },
        requestId: { type: GraphQLInt, description: "REQUEST_CREATED, REQUEST_REMOVED: which request." },
        request: {
          type: RoomRequest,
          description: "REQUEST_CREATED: the request, while it is open.",
          resolve: (e, _a, ctx) =>
            e.requestId == null || e.type !== "REQUEST_CREATED"
              ? null
              : ctx.db.api_room_request.findFirst({ where: { id: e.requestId, status: "PENDING" } }),
        },
      },
    });
    const ViewerEventT = new GraphQLObjectType<ViewerEvent, Context>({
      name: "ViewerEvent",
      fields: { type: { type: nonNull(ViewerEventType) }, roomId: { type: nonNull(GraphQLInt) } },
    });
    const NearbyChange = new GraphQLObjectType<{ at: Date }, Context>({
      name: "NearbyChange",
      description: "Something changed near the viewer (a room or a person): fetch nearbyRooms and nearbyPeople again.",
      fields: { at: { type: nonNull(DateTimeScalar) } },
    });
    return { NearbyPerson, Room, MyRoomType, RoomMessage, RoomMessagePage, RoomEventT, ViewerEventT, NearbyChange };
  }

  const radiusArg = { type: GraphQLFloat, defaultValue: 5, description: "Kilometres, 0.5–25." };

  return {
    query: (types): GraphQLFieldConfigMap<unknown, Context> => {
      const t = typesOf(types);
      return {
        nearbyPeople: {
          type: listOf(t.NearbyPerson),
          description:
            "Members who chose to be visible, near the viewer's position, nearest first. Members in a room aren't listed: they show under their room.",
          args: { radiusKm: radiusArg, search: { type: GraphQLString, description: "Usernames starting with this." } },
          resolve: async (_r, a: { radiusKm?: number; search?: string }, ctx) => {
            const rows = await nearbyPeople(ctx.db, requireViewer(ctx), a.radiusKm, a.search);
            const members = await Promise.all(rows.map((r: NearbyPersonRow) => loadMember(ctx, r.memberId)));
            return rows.flatMap((r, i) => (members[i] ? [{ member: members[i], distanceKm: r.distanceKm }] : []));
          },
        },
        nearbyRooms: {
          type: listOf(t.Room),
          description: "Open rooms near the viewer's position, nearest first, with who is in them.",
          args: { radiusKm: radiusArg },
          resolve: (_r, a: { radiusKm?: number }, ctx) => nearbyRooms(ctx.db, requireViewer(ctx), a.radiusKm),
        },
        myRoom: {
          type: t.MyRoomType,
          description: "The room the viewer is in, or null.",
          resolve: (_r, _a, ctx) => myRoom(ctx.db, requireViewer(ctx)),
        },
        roomMessages: {
          type: nonNull(t.RoomMessagePage),
          description: "Earlier messages of the viewer's room: before message `before` (exclusive), oldest first, `take` 1–50.",
          args: { before: { type: GraphQLInt }, take: { type: GraphQLInt, defaultValue: 30 } },
          resolve: (_r, a: { before?: number | null; take?: number | null }, ctx) => roomMessages(ctx.db, requireViewer(ctx), a.before, a.take),
        },
      };
    },
    mutation: (types): GraphQLFieldConfigMap<unknown, Context> => {
      const t = typesOf(types);
      return {
        updateNearbyPresence: {
          type: nonNull(GraphQLBoolean),
          description:
            "The device's position, every minute while Nearby is open (kept for 15 minutes, rounded to ~100 m, never shown to others). `visible`: listed under People nearby.",
          args: {
            lat: { type: nonNull(GraphQLFloat) },
            lng: { type: nonNull(GraphQLFloat) },
            visible: { type: nonNull(GraphQLBoolean) },
          },
          resolve: (_r, a: { lat: number; lng: number; visible: boolean }, ctx) => updatePresence(ctx.db, requireViewer(ctx), a.lat, a.lng, a.visible),
        },
        createRoom: {
          type: nonNull(t.MyRoomType),
          description: "Opens a room where the viewer is, with the viewer in it (2–80 characters). Withdraws the viewer's open requests.",
          args: { name: { type: nonNull(GraphQLString) } },
          resolve: async (_r, a: { name: string }, ctx) => {
            const viewer = requireViewer(ctx);
            await createRoom(ctx.db, viewer, a.name);
            const room = await myRoom(ctx.db, viewer);
            if (!room) throw badInput("The room closed.");
            return room;
          },
        },
        requestToJoinRoom: {
          type: nonNull(GraphQLBoolean),
          description: "Asks to join a room near the viewer. Not after the room declined the viewer.",
          args: { roomId: { type: nonNull(GraphQLInt) } },
          resolve: (_r, a: { roomId: number }, ctx) => requestToJoin(ctx.db, requireViewer(ctx), a.roomId),
        },
        cancelRoomJoinRequest: {
          type: nonNull(GraphQLBoolean),
          description: "Withdraws the viewer's open request; false when there was none.",
          args: { roomId: { type: nonNull(GraphQLInt) } },
          resolve: (_r, a: { roomId: number }, ctx) => cancelRequest(ctx.db, requireViewer(ctx), a.roomId),
        },
        respondToRoomJoinRequest: {
          type: nonNull(GraphQLBoolean),
          description: "Any member of the room accepts (they join) or declines a request.",
          args: { requestId: { type: nonNull(GraphQLInt) }, accept: { type: nonNull(GraphQLBoolean) } },
          resolve: (_r, a: { requestId: number; accept: boolean }, ctx) => respondToRequest(ctx.db, requireViewer(ctx), a.requestId, a.accept),
        },
        leaveRoom: {
          type: nonNull(GraphQLBoolean),
          description: "Leaves the viewer's room; the last one out closes it.",
          resolve: (_r, _a, ctx) => leaveRoom(ctx.db, requireViewer(ctx)),
        },
        sendRoomMessage: {
          type: nonNull(t.RoomMessage),
          args: { body: { type: nonNull(GraphQLString), description: "At most 2000 characters." } },
          resolve: (_r, a: { body: string }, ctx) => sendRoomMessage(ctx.db, requireViewer(ctx), a.body),
        },
      };
    },
    subscription: (types): GraphQLFieldConfigMap<unknown, Context> => {
      const t = typesOf(types);
      return {
        roomEvents: {
          type: nonNull(t.RoomEventT),
          description:
            "What happens in the viewer's room. Ends after the viewer leaves (or is taken out) or the room closes: subscribe again after joining another.",
          subscribe: async (_r, _a, ctx) => {
            const viewer = requireViewer(ctx);
            const membership = await currentMembership(ctx.db, viewer.id);
            if (!membership) throw badInput("You're not in a room.");
            // listen first, then check again: no event between the two is lost
            const source = new Subscription<RoomEvent>(roomTopic(membership.room_id));
            if ((await currentMembership(ctx.db, viewer.id))?.room_id !== membership.room_id) source.close();
            return pipe(source, (e) => ({ value: e, last: e.type === "CLOSED" || (e.type === "MEMBER_LEFT" && e.memberId === viewer.id) }));
          },
          resolve: (e) => e,
        },
        myEvents: {
          type: nonNull(t.ViewerEventT),
          description: "The viewer's requests: accepted (load myRoom), declined, or the room closed.",
          subscribe: (_r, _a, ctx) => pipe(new Subscription<ViewerEvent>(memberTopic(requireViewer(ctx).id)), (e) => ({ value: e })),
          resolve: (e) => e,
        },
        nearbyChanged: {
          type: nonNull(t.NearbyChange),
          description:
            "Something changed near the viewer's current position (checked at each change, so it follows the viewer as they move).",
          subscribe: (_r, _a, ctx) => {
            const viewer = requireViewer(ctx);
            const source = new Subscription<NearbySignal>(NEARBY_TOPIC);
            return pipe(source, async (first) => {
              await sleep(NEARBY_COALESCE_MS);
              const batch = [first, ...source.drain()];
              const here = await freshPresence(ctx.db, viewer.id);
              if (!here || !batch.some((s) => distanceKm(here, s) <= MAX_RADIUS_KM)) return { skip: true };
              return { value: { at: new Date() } };
            });
          },
          resolve: (e) => e,
        },
      };
    },
  };
}
