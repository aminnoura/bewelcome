/**
 * The realtime side of nearby rooms: an in-process event hub the GraphQL subscriptions read
 * (served over SSE by Yoga). Three kinds of topics:
 *
 * - room:<id>   RoomEvent, to the members of a room (roomEvents)
 * - member:<id> ViewerEvent, to one member (myEvents): their request was accepted or declined, or
 *               a room they asked to join closed
 * - nearby      NearbySignal, "something changed at (lat, lng)": a room opened, closed or changed
 *               members, or someone became visible or moved (nearbyChanged)
 *
 * Not yoga's createPubSub: its Repeater registers the listener only on the first next(), and an
 * async generator waiting on an event can't be closed until one arrives. A Subscription here
 * listens from the moment it is made, and return() ends it right away, so a client that goes away
 * leaves nothing behind.
 *
 * In-process only: with more than one server instance, events published on one don't reach
 * subscribers on another. Swap the Hub for a Redis-backed one before scaling out.
 */

export type RoomEventType = "MESSAGE" | "MEMBER_JOINED" | "MEMBER_LEFT" | "REQUEST_CREATED" | "REQUEST_REMOVED" | "CLOSED";
export interface RoomEvent {
  type: RoomEventType;
  roomId: number;
  /** MEMBER_JOINED, MEMBER_LEFT */
  memberId?: number;
  /** MESSAGE */
  messageId?: number;
  /** REQUEST_CREATED, REQUEST_REMOVED */
  requestId?: number;
}

export type ViewerEventType = "REQUEST_ACCEPTED" | "REQUEST_DECLINED" | "ROOM_CLOSED";
export interface ViewerEvent {
  type: ViewerEventType;
  roomId: number;
}

/** Where something changed; server-internal, never sent to clients. */
export interface NearbySignal {
  lat: number;
  lng: number;
}

type Listener = (event: unknown) => void;

class Hub {
  private readonly topics = new Map<string, Set<Listener>>();

  on(topic: string, listener: Listener): () => void {
    let set = this.topics.get(topic);
    if (!set) this.topics.set(topic, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.topics.delete(topic);
    };
  }

  emit(topic: string, event: unknown): void {
    for (const listener of [...(this.topics.get(topic) ?? [])]) listener(event);
  }

  /** Listeners on a topic (tests: nothing leaks once a stream ends). */
  listenerCount(topic: string): number {
    return this.topics.get(topic)?.size ?? 0;
  }
}

export const hub = new Hub();

export const roomTopic = (roomId: number) => `room:${roomId}`;
export const memberTopic = (memberId: number) => `member:${memberId}`;
export const NEARBY_TOPIC = "nearby";

/** Events of one topic, queued from the moment it is made until close() or return(). */
export class Subscription<T> implements AsyncIterableIterator<T> {
  private queue: T[] = [];
  private waiting: ((r: IteratorResult<T>) => void) | null = null;
  private closed = false;
  private readonly off: () => void;

  constructor(topic: string) {
    this.off = hub.on(topic, (e) => this.push(e as T));
  }

  private push(event: T): void {
    if (this.closed) return;
    const waiting = this.waiting;
    if (waiting) {
      this.waiting = null;
      waiting({ value: event, done: false });
    } else this.queue.push(event);
  }

  next(): Promise<IteratorResult<T>> {
    if (this.queue.length) return Promise.resolve({ value: this.queue.shift()!, done: false });
    if (this.closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => (this.waiting = resolve));
  }

  /** What has queued up since the last next() (to coalesce a burst). */
  drain(): T[] {
    return this.queue.splice(0);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.off();
    this.queue = [];
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.({ value: undefined, done: true });
  }

  return(): Promise<IteratorResult<T>> {
    this.close();
    return Promise.resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    return this;
  }
}

export type Step<U> = { skip: true } | { value: U; last?: boolean };

/**
 * A subscription's events through `step`: skipped, passed on, or passed on as the last one (the
 * stream then ends). return() closes the source at once, even while `step` or next() waits.
 */
export function pipe<T, U>(source: Subscription<T>, step: (event: T) => Promise<Step<U>> | Step<U>): AsyncIterableIterator<U> {
  let finished = false;
  const done = (): IteratorResult<U> => ({ value: undefined, done: true });
  const iterator: AsyncIterableIterator<U> = {
    async next() {
      while (!finished) {
        const r = await source.next();
        if (r.done) break;
        const out = await step(r.value);
        if (finished) break;
        if ("skip" in out) continue;
        if (out.last) {
          finished = true;
          source.close();
        }
        return { value: out.value, done: false };
      }
      finished = true;
      source.close();
      return done();
    },
    async return() {
      finished = true;
      source.close();
      return done();
    },
    [Symbol.asyncIterator]() {
      return iterator;
    },
  };
  return iterator;
}

/**
 * Events a change will publish, held until its transaction has committed (a rolled-back change
 * publishes nothing).
 */
export class Outbox {
  private readonly items: [string, unknown][] = [];

  room(event: RoomEvent): this {
    this.items.push([roomTopic(event.roomId), event]);
    return this;
  }

  member(memberId: number, event: ViewerEvent): this {
    this.items.push([memberTopic(memberId), event]);
    return this;
  }

  nearby(lat: number, lng: number): this {
    this.items.push([NEARBY_TOPIC, { lat, lng } satisfies NearbySignal]);
    return this;
  }

  publish(): void {
    for (const [topic, event] of this.items.splice(0)) hub.emit(topic, event);
  }
}
