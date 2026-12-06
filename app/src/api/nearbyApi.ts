import type {
  MyRoom,
  NearbyMember,
  NearbyPerson,
  Room,
  RoomEvent,
  RoomMessage,
  RoomRequest,
  ViewerEvent,
} from '../types/models';
import { gql, gqlSubscribe, type SubscriptionHandlers } from './graphqlClient';
import { colorFor, initialsOf } from './bewelcomeApi';

/**
 * Nearby people and chat rooms (the server's src/nearby/). Positions go up, distances come back:
 * the server never sends anyone's coordinates.
 */

const MEMBER = `id username name avatarUrl(size: 96)`;
const ROOM = `id name distanceKm createdAt memberCount viewerIsMember viewerRequestStatus members { ${MEMBER} }`;
const REQUEST = `id createdAt member { ${MEMBER} }`;
const MESSAGE = `id body createdAt author { ${MEMBER} }`;
const MY_ROOM = `room { ${ROOM} } requests { ${REQUEST} } messages { ${MESSAGE} }`;

interface ApiMember {
  id: number;
  username: string;
  name: string | null;
  avatarUrl: string | null;
}
type ApiRoom = Omit<Room, 'members'> & { members: ApiMember[] };
type ApiRequest = Omit<RoomRequest, 'member'> & { member: ApiMember | null };
type ApiMessage = Omit<RoomMessage, 'author'> & { author: ApiMember | null };
interface ApiMyRoom {
  room: ApiRoom;
  requests: ApiRequest[];
  messages: ApiMessage[];
}

function toMember(m: ApiMember): NearbyMember {
  const name = m.name?.trim() || m.username;
  return {
    id: m.id,
    username: m.username,
    name,
    initials: initialsOf(name),
    avatarColor: colorFor(m.username),
    avatarUrl: m.avatarUrl ?? undefined,
  };
}
const toRoom = (r: ApiRoom): Room => ({ ...r, members: r.members.map(toMember) });
const toRequest = (r: ApiRequest): RoomRequest => ({ ...r, member: r.member ? toMember(r.member) : null });
const toMessage = (m: ApiMessage): RoomMessage => ({ ...m, author: m.author ? toMember(m.author) : null });
const toMyRoom = (r: ApiMyRoom): MyRoom => ({
  room: toRoom(r.room),
  requests: r.requests.map(toRequest),
  messages: r.messages.map(toMessage),
});

// ---------------------------------------------------------------- reading

export async function updateNearbyPresence(lat: number, lng: number, visible: boolean): Promise<void> {
  await gql(`mutation P($lat: Float!, $lng: Float!, $v: Boolean!) { updateNearbyPresence(lat: $lat, lng: $lng, visible: $v) }`, {
    lat,
    lng,
    v: visible,
  });
}

export async function fetchNearbyPeople(search?: string): Promise<NearbyPerson[]> {
  const data = await gql<{ nearbyPeople: { member: ApiMember; distanceKm: number }[] }>(
    `query N($s: String) { nearbyPeople(search: $s) { distanceKm member { ${MEMBER} } } }`,
    { s: search?.trim() || null }
  );
  return data.nearbyPeople.map((p) => ({ member: toMember(p.member), distanceKm: p.distanceKm }));
}

export async function fetchNearbyRooms(): Promise<Room[]> {
  const data = await gql<{ nearbyRooms: ApiRoom[] }>(`query R { nearbyRooms { ${ROOM} } }`);
  return data.nearbyRooms.map(toRoom);
}

export async function fetchMyRoom(): Promise<MyRoom | null> {
  const data = await gql<{ myRoom: ApiMyRoom | null }>(`query M { myRoom { ${MY_ROOM} } }`);
  return data.myRoom ? toMyRoom(data.myRoom) : null;
}

/** Messages before `before` (a message id), oldest first. */
export async function fetchEarlierMessages(before: number, take = 30): Promise<{ messages: RoomMessage[]; hasMore: boolean }> {
  const data = await gql<{ roomMessages: { messages: ApiMessage[]; hasMore: boolean } }>(
    `query E($b: Int, $t: Int) { roomMessages(before: $b, take: $t) { hasMore messages { ${MESSAGE} } } }`,
    { b: before, t: take }
  );
  return { messages: data.roomMessages.messages.map(toMessage), hasMore: data.roomMessages.hasMore };
}

// ---------------------------------------------------------------- changing

export async function createRoom(name: string): Promise<MyRoom> {
  const data = await gql<{ createRoom: ApiMyRoom }>(`mutation C($n: String!) { createRoom(name: $n) { ${MY_ROOM} } }`, { n: name });
  return toMyRoom(data.createRoom);
}

export async function requestToJoinRoom(roomId: number): Promise<void> {
  await gql(`mutation J($r: Int!) { requestToJoinRoom(roomId: $r) }`, { r: roomId });
}

export async function cancelRoomJoinRequest(roomId: number): Promise<void> {
  await gql(`mutation X($r: Int!) { cancelRoomJoinRequest(roomId: $r) }`, { r: roomId });
}

export async function respondToRoomJoinRequest(requestId: number, accept: boolean): Promise<void> {
  await gql(`mutation A($q: Int!, $a: Boolean!) { respondToRoomJoinRequest(requestId: $q, accept: $a) }`, { q: requestId, a: accept });
}

export async function leaveRoom(): Promise<void> {
  await gql(`mutation L { leaveRoom }`);
}

export async function sendRoomMessage(body: string): Promise<RoomMessage> {
  const data = await gql<{ sendRoomMessage: ApiMessage }>(`mutation S($b: String!) { sendRoomMessage(body: $b) { ${MESSAGE} } }`, { b: body });
  return toMessage(data.sendRoomMessage);
}

// ---------------------------------------------------------------- live

type Handlers<T> = Omit<SubscriptionHandlers<T>, 'onData'> & { onData: (event: T) => void };

/** The viewer's room, until they leave or it closes (then onComplete). */
export function subscribeRoomEvents(handlers: Handlers<RoomEvent>): () => void {
  return gqlSubscribe<{ roomEvents: Omit<RoomEvent, 'member' | 'message' | 'request'> & { member: ApiMember | null; message: ApiMessage | null; request: ApiRequest | null } }>(
    `subscription RE { roomEvents { type roomId requestId member { ${MEMBER} } message { ${MESSAGE} } request { ${REQUEST} } } }`,
    {},
    {
      ...handlers,
      onData: ({ roomEvents: e }) =>
        handlers.onData({
          ...e,
          member: e.member ? toMember(e.member) : null,
          message: e.message ? toMessage(e.message) : null,
          request: e.request ? toRequest(e.request) : null,
        }),
    }
  );
}

/** The viewer's requests: accepted, declined, or the room closed. */
export function subscribeMyEvents(handlers: Handlers<ViewerEvent>): () => void {
  return gqlSubscribe<{ myEvents: ViewerEvent }>(`subscription ME { myEvents { type roomId } }`, {}, {
    ...handlers,
    onData: (d) => handlers.onData(d.myEvents),
  });
}

/** Something changed near the viewer: fetch the lists again. */
export function subscribeNearbyChanged(handlers: Handlers<void>): () => void {
  return gqlSubscribe<{ nearbyChanged: { at: string } }>(`subscription NC { nearbyChanged { at } }`, {}, {
    ...handlers,
    onData: () => handlers.onData(),
  });
}

/** Messages by id, each once, oldest first: live events, resyncs and earlier pages all go through here. */
export function mergeMessages(existing: RoomMessage[], incoming: RoomMessage[]): RoomMessage[] {
  const byId = new Map<number, RoomMessage>();
  for (const m of existing) byId.set(m.id, m);
  for (const m of incoming) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}
