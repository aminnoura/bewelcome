import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  type ScrollViewInstance,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { MapPin, MessageCircle, Send, Users } from 'lucide-react-native';
import { Avatar, Badge, Button, Card, SegmentedTabs } from '../components/UI';
import { Field, FormMessage } from '../components/Form';
import { useApp } from '../context/AppContext';
import { errorMessage } from '../api/bewelcomeApi';
import {
  cancelRoomJoinRequest,
  createRoom,
  fetchEarlierMessages,
  fetchMyRoom,
  fetchNearbyPeople,
  fetchNearbyRooms,
  leaveRoom,
  mergeMessages,
  requestToJoinRoom,
  respondToRoomJoinRequest,
  sendRoomMessage,
  subscribeMyEvents,
  subscribeNearbyChanged,
  subscribeRoomEvents,
  updateNearbyPresence,
} from '../api/nearbyApi';
import { getCurrentPosition, LocationError } from '../services/location';
import { colors, radii } from '../theme/tokens';
import type { MyRoom, NearbyMember, NearbyPerson, Room, RoomEvent } from '../types/models';

const VISIBLE_KEY = 'bw.nearby.visible';
/** The position goes up this often while the screen is open, in every view (rooms included). */
const HEARTBEAT_MS = 60_000;
const MESSAGE_PAGE = 50;

type Phase = 'loading' | 'discover' | 'room';

const km = (d: number | null) => (d == null ? '' : d < 1 ? `${Math.round(d * 1000)} m away` : `${d.toFixed(1)} km away`);
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function NearbyScreen() {
  const { me, openHostProfileByUsername } = useApp();

  const [phase, setPhase] = useState<Phase>('loading');
  const [room, setRoom] = useState<MyRoom | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [visible, setVisible] = useState(false);
  const [locError, setLocError] = useState<string | null>(null);
  const [located, setLocated] = useState(false);
  const [tab, setTab] = useState<'rooms' | 'people'>('rooms');
  const [people, setPeople] = useState<NearbyPerson[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newRoomName, setNewRoomName] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [draft, setDraft] = useState('');

  // what the long-lived callbacks (subscriptions, timers) need to read now, not when they were made
  const phaseRef = useRef<Phase>('loading');
  const roomRef = useRef<MyRoom | null>(null);
  const visibleRef = useRef(false);
  const searchRef = useRef('');
  const presenceSent = useRef(false);
  const stickToEnd = useRef(true);
  const resyncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const messagesScroll = useRef<ScrollViewInstance>(null);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);
  useEffect(() => {
    roomRef.current = room;
  }, [room]);
  useEffect(() => {
    visibleRef.current = visible;
  }, [visible]);
  useEffect(() => {
    searchRef.current = search;
  }, [search]);

  // ---------------------------------------------------------------- loading

  /** Sends where we are (and whether to be listed). False when there is no position. */
  const sendPresence = useCallback(async (vis: boolean) => {
    try {
      const pos = await getCurrentPosition();
      await updateNearbyPresence(pos.lat, pos.lng, vis);
      presenceSent.current = true;
      setLocated(true);
      setLocError(null);
      return true;
    } catch (e) {
      if (e instanceof LocationError) setLocError(e.message);
      else setError(errorMessage(e));
      return false;
    }
  }, []);

  const loadLists = useCallback(async () => {
    if (!presenceSent.current) return;
    try {
      const [p, r] = await Promise.all([fetchNearbyPeople(searchRef.current), fetchNearbyRooms()]);
      setPeople(p);
      setRooms(r);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  const showRoom = useCallback((next: MyRoom) => {
    const prev = roomRef.current;
    const same = prev?.room.id === next.room.id;
    const merged = same && prev ? { ...next, messages: mergeMessages(prev.messages, next.messages) } : next;
    if (!same) {
      setHasMore(next.messages.length >= MESSAGE_PAGE);
      stickToEnd.current = true;
    }
    roomRef.current = merged;
    phaseRef.current = 'room';
    setRoom(merged);
    setPhase('room');
  }, []);

  const showDiscover = useCallback(() => {
    roomRef.current = null;
    phaseRef.current = 'discover';
    setRoom(null);
    setPhase('discover');
    void loadLists();
  }, [loadLists]);

  /** Back in step with the server: our room if we're in one (maybe joined or taken out meanwhile), else the lists. */
  const resync = useCallback(async () => {
    try {
      const mine = await fetchMyRoom();
      if (mine) showRoom(mine);
      else if (phaseRef.current === 'room') showDiscover();
      else await loadLists();
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [showRoom, showDiscover, loadLists]);

  /** Several streams reconnecting at once make one resync. */
  const scheduleResync = useCallback(() => {
    if (resyncTimer.current) clearTimeout(resyncTimer.current);
    resyncTimer.current = setTimeout(() => {
      resyncTimer.current = null;
      void resync();
    }, 300);
  }, [resync]);

  // first: are we in a room already? then the position, then the lists
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const stored = await AsyncStorage.getItem(VISIBLE_KEY).catch(() => null);
      const vis = stored === '1';
      visibleRef.current = vis;
      setVisible(vis);
      let mine: MyRoom | null = null;
      try {
        mine = await fetchMyRoom();
      } catch (e) {
        setError(errorMessage(e));
      }
      if (cancelled) return;
      if (mine) showRoom(mine);
      else {
        phaseRef.current = 'discover';
        setPhase('discover');
      }
      if ((await sendPresence(vis)) && !cancelled && !mine) await loadLists();
    })();
    return () => {
      cancelled = true;
      if (resyncTimer.current) clearTimeout(resyncTimer.current);
    };
  }, [showRoom, sendPresence, loadLists]);

  // the heartbeat, in every view: a member chatting in a room stays in it
  useEffect(() => {
    const timer = setInterval(() => void sendPresence(visibleRef.current), HEARTBEAT_MS);
    return () => clearInterval(timer);
  }, [sendPresence]);

  // back from the background: position, then whatever we missed
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void sendPresence(visibleRef.current).then(() => resync());
    });
    return () => sub.remove();
  }, [sendPresence, resync]);

  // ---------------------------------------------------------------- live

  const applyRoomEvent = useCallback((e: RoomEvent) => {
    const prev = roomRef.current;
    if (!prev || prev.room.id !== e.roomId) return;
    const withMembers = (members: NearbyMember[]): MyRoom => ({ ...prev, room: { ...prev.room, members, memberCount: members.length } });
    let next: MyRoom = prev;
    switch (e.type) {
      case 'MESSAGE':
        if (e.message) next = { ...prev, messages: mergeMessages(prev.messages, [e.message]) };
        break;
      case 'MEMBER_JOINED':
        if (e.member && !prev.room.members.some((m) => m.id === e.member!.id)) next = withMembers([...prev.room.members, e.member]);
        break;
      case 'MEMBER_LEFT':
        if (e.member) next = withMembers(prev.room.members.filter((m) => m.id !== e.member!.id));
        break;
      case 'REQUEST_CREATED':
        if (e.request && !prev.requests.some((r) => r.id === e.request!.id)) next = { ...prev, requests: [...prev.requests, e.request] };
        break;
      case 'REQUEST_REMOVED':
        next = { ...prev, requests: prev.requests.filter((r) => r.id !== e.requestId) };
        break;
      case 'CLOSED':
        break; // the stream ends; onComplete resyncs
    }
    if (next !== prev) {
      roomRef.current = next;
      setRoom(next);
    }
  }, []);

  // our requests: always, in both views (one stream for the screen's life)
  const ready = phase !== 'loading';
  useEffect(() => {
    if (!ready) return;
    return subscribeMyEvents({
      onOpen: scheduleResync,
      onData: (e) => {
        if (e.type === 'REQUEST_ACCEPTED') {
          setNotice('You were let into the room.');
          scheduleResync();
        } else {
          setNotice(e.type === 'REQUEST_DECLINED' ? 'A room declined your request.' : 'A room you asked to join has closed.');
          void loadLists();
        }
      },
      onError: (e) => setError(e.message),
    });
  }, [ready, scheduleResync, loadLists]);

  // around us: while discovering
  useEffect(() => {
    if (phase !== 'discover') return;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    const stop = subscribeNearbyChanged({
      onOpen: scheduleResync,
      onData: () => {
        clearTimeout(debounce);
        debounce = setTimeout(() => void loadLists(), 400);
      },
      onError: (e) => setError(e.message),
    });
    return () => {
      clearTimeout(debounce);
      stop();
    };
  }, [phase, scheduleResync, loadLists]);

  // our room: until we leave, are taken out, or it closes (the server ends the stream)
  const roomId = room?.room.id;
  useEffect(() => {
    if (phase !== 'room' || roomId == null) return;
    return subscribeRoomEvents({
      onOpen: scheduleResync,
      onData: applyRoomEvent,
      onComplete: scheduleResync,
      onError: (e) => (e.code === 'BAD_USER_INPUT' ? scheduleResync() : setError(e.message)),
    });
  }, [phase, roomId, scheduleResync, applyRoomEvent]);

  // the people list follows the search box
  useEffect(() => {
    if (phase !== 'discover') return;
    const t = setTimeout(() => void loadLists(), 300);
    return () => clearTimeout(t);
  }, [search, phase, loadLists]);

  // ---------------------------------------------------------------- actions

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleVisible = (v: boolean) => {
    visibleRef.current = v;
    setVisible(v);
    void AsyncStorage.setItem(VISIBLE_KEY, v ? '1' : '0');
    void sendPresence(v).then(async (ok) => {
      if (ok) await loadLists();
    });
  };

  const retryLocation = () =>
    run(async () => {
      if (await sendPresence(visibleRef.current)) await loadLists();
    });

  const onCreate = () =>
    run(async () => {
      const mine = await createRoom(newRoomName);
      setNewRoomName('');
      setShowCreate(false);
      showRoom(mine);
    });

  const onRequest = (r: Room) =>
    run(async () => {
      await requestToJoinRoom(r.id);
      setRooms((list) => list.map((x) => (x.id === r.id ? { ...x, viewerRequestStatus: 'PENDING' } : x)));
    });

  const onCancel = (r: Room) =>
    run(async () => {
      await cancelRoomJoinRequest(r.id);
      setRooms((list) => list.map((x) => (x.id === r.id ? { ...x, viewerRequestStatus: 'NONE' } : x)));
    });

  const onRespond = (requestId: number, accept: boolean) =>
    run(async () => {
      try {
        await respondToRoomJoinRequest(requestId, accept);
      } finally {
        await resync();
      }
    });

  const onLeave = () =>
    run(async () => {
      await leaveRoom();
      showDiscover();
    });

  const onSend = () => {
    const body = draft.trim();
    if (!body) return;
    void run(async () => {
      const message = await sendRoomMessage(body);
      setDraft('');
      stickToEnd.current = true;
      applyRoomEvent({ type: 'MESSAGE', roomId: roomRef.current?.room.id ?? 0, requestId: null, member: null, message, request: null });
    });
  };

  const onLoadEarlier = () =>
    run(async () => {
      const current = roomRef.current;
      if (!current?.messages.length) return;
      const page = await fetchEarlierMessages(current.messages[0].id);
      stickToEnd.current = false;
      const next = { ...current, messages: mergeMessages(current.messages, page.messages) };
      roomRef.current = next;
      setRoom(next);
      setHasMore(page.hasMore);
    });

  // ---------------------------------------------------------------- views

  if (phase === 'loading') {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={colors.brand} />
      </View>
    );
  }

  const memberChips = (members: NearbyMember[]) => (
    <View style={styles.memberChips}>
      {members.map((m) => (
        <Pressable key={m.id} onPress={() => openHostProfileByUsername(m.username)} style={styles.memberChip}>
          <Avatar initials={m.initials} color={m.avatarColor} uri={m.avatarUrl} size={24} />
          <Text style={styles.memberChipText}>{m.id === me.id ? 'You' : m.name}</Text>
        </Pressable>
      ))}
    </View>
  );

  if (phase === 'room' && room) {
    const r = room.room;
    return (
      <View style={styles.roomWrap}>
        <View style={styles.roomHeader}>
          <View style={styles.rowBetween}>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>{r.name}</Text>
              <Text style={styles.sub}>
                {r.memberCount} {r.memberCount === 1 ? 'member' : 'members'}
                {r.distanceKm != null ? ` · ${km(r.distanceKm)}` : ''}
              </Text>
            </View>
            <Button label="Leave room" variant="outline" size="sm" onPress={onLeave} disabled={busy} />
          </View>
          {memberChips(r.members)}
          {room.requests.length > 0 && (
            <View style={styles.requests}>
              <Text style={styles.sectionLabel}>Asking to join</Text>
              {room.requests.map((q) => (
                <View key={q.id} style={styles.requestRow}>
                  <Avatar initials={q.member?.initials ?? '?'} color={q.member?.avatarColor} uri={q.member?.avatarUrl} size={30} />
                  <Pressable style={{ flex: 1 }} onPress={() => q.member && openHostProfileByUsername(q.member.username)}>
                    <Text style={styles.personName}>{q.member?.name ?? 'A member'}</Text>
                    {q.member && <Text style={styles.personSub}>@{q.member.username} · View profile</Text>}
                  </Pressable>
                  <Button label="Accept" variant="green" size="sm" onPress={() => onRespond(q.id, true)} disabled={busy} />
                  <Button label="Decline" variant="ghost" size="sm" onPress={() => onRespond(q.id, false)} disabled={busy} />
                </View>
              ))}
            </View>
          )}
          <FormMessage text={error} />
          <FormMessage text={notice} tone="success" />
        </View>

        <ScrollView
          ref={messagesScroll}
          contentContainerStyle={styles.messages}
          onContentSizeChange={() => stickToEnd.current && messagesScroll.current?.scrollToEnd({ animated: true })}
        >
          {hasMore && (
            <Pressable onPress={onLoadEarlier} style={styles.loadEarlier}>
              <Text style={styles.loadEarlierText}>Load earlier messages</Text>
            </Pressable>
          )}
          {room.messages.length === 0 && <Text style={styles.empty}>No messages yet. Say hello!</Text>}
          {room.messages.map((m) => {
            const mine = m.author?.id === me.id;
            return (
              <View key={m.id} style={[styles.bubble, mine ? styles.bubbleMine : styles.bubbleTheirs]}>
                {!mine && <Text style={styles.bubbleAuthor}>{m.author?.name ?? 'Former member'}</Text>}
                <Text style={[styles.bubbleText, mine && { color: colors.white }]}>{m.body}</Text>
                <Text style={[styles.bubbleTime, mine && { color: '#CBD5E1' }]}>{clock(m.createdAt)}</Text>
              </View>
            );
          })}
        </ScrollView>

        <View style={styles.composer}>
          <TextInput
            value={draft}
            onChangeText={setDraft}
            placeholder="Message the room..."
            placeholderTextColor={colors.subtle}
            onSubmitEditing={onSend}
            maxLength={2000}
            style={styles.composerInput}
          />
          <Pressable onPress={onSend} disabled={busy || !draft.trim()} style={[styles.sendBtn, (busy || !draft.trim()) && { opacity: 0.5 }]}>
            <Send size={15} color={colors.white} />
            <Text style={styles.sendText}>Send</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.scroll}>
      <View style={styles.page}>
        <View>
          <Text style={styles.title}>Nearby</Text>
          <Text style={styles.sub}>Members and chat rooms within 5 km of you.</Text>
        </View>

        <Card style={styles.visibilityCard}>
          <View style={styles.rowBetween}>
            <View style={{ flex: 1, paddingRight: 12 }}>
              <Text style={styles.personName}>Visible nearby</Text>
              <Text style={styles.note}>
                {visible
                  ? "While this screen is open, members within 5 km can see you. You're hidden automatically 15 minutes after you leave it, or right away if you turn this off."
                  : 'Turn on to appear under People. You can still see rooms and ask to join without it.'}
              </Text>
            </View>
            <Switch
              value={visible}
              onValueChange={toggleVisible}
              trackColor={{ true: colors.brand, false: colors.borderStrong }}
              thumbColor={colors.white}
            />
          </View>
          <Text style={styles.privacy}>Others see how far away you are, never where you are.</Text>
        </Card>

        {locError && (
          <Card style={styles.locCard}>
            <View style={styles.rowGap}>
              <MapPin size={16} color={colors.redText} />
              <Text style={[styles.note, { flex: 1, color: colors.redText }]}>{locError}</Text>
            </View>
            <Button label="Try again" variant="outline" size="sm" onPress={retryLocation} disabled={busy} />
          </Card>
        )}
        <FormMessage text={error} />
        <FormMessage text={notice} tone="success" />

        {located && (
          <>
            <SegmentedTabs
              options={[
                { key: 'rooms', label: `Rooms (${rooms.length})` },
                { key: 'people', label: `People (${people.length})` },
              ]}
              value={tab}
              onChange={setTab}
            />

            {tab === 'rooms' ? (
              <View style={styles.list}>
                {showCreate ? (
                  <Card style={styles.createCard}>
                    <Field
                      label="Room name"
                      value={newRoomName}
                      onChangeText={setNewRoomName}
                      placeholder="e.g. Coffee near the station"
                      maxLength={80}
                      hint="2–80 characters. People within 5 km will see it."
                      onSubmitEditing={onCreate}
                    />
                    <View style={styles.rowGap}>
                      <Button label="Open room" onPress={onCreate} disabled={busy || newRoomName.trim().length < 2} />
                      <Button label="Cancel" variant="ghost" onPress={() => setShowCreate(false)} />
                    </View>
                  </Card>
                ) : (
                  <Button label="+ Open a room" onPress={() => setShowCreate(true)} />
                )}
                {rooms.length === 0 && <Text style={styles.empty}>No rooms nearby yet. Open one and see who drops in.</Text>}
                {rooms.map((r) => (
                  <Card key={r.id} style={styles.roomCard}>
                    <View style={styles.rowBetween}>
                      <View style={[styles.rowGap, { flex: 1 }]}>
                        <MessageCircle size={16} color={colors.brand} />
                        <Text style={styles.personName} numberOfLines={1}>
                          {r.name}
                        </Text>
                      </View>
                      <Text style={styles.personSub}>{km(r.distanceKm)}</Text>
                    </View>
                    <View style={styles.rowGap}>
                      <Users size={13} color={colors.muted} />
                      <Text style={styles.personSub}>
                        {r.memberCount} {r.memberCount === 1 ? 'member' : 'members'}
                      </Text>
                    </View>
                    {memberChips(r.members)}
                    <View style={styles.rowGap}>
                      {r.viewerRequestStatus === 'NONE' && <Button label="Ask to join" size="sm" onPress={() => onRequest(r)} disabled={busy} />}
                      {r.viewerRequestStatus === 'PENDING' && (
                        <>
                          <Badge label="Asked · waiting" tone="amber" />
                          <Button label="Cancel" variant="ghost" size="sm" onPress={() => onCancel(r)} disabled={busy} />
                        </>
                      )}
                      {r.viewerRequestStatus === 'DECLINED' && <Badge label="Declined" tone="neutral" />}
                    </View>
                  </Card>
                ))}
              </View>
            ) : (
              <View style={styles.list}>
                <TextInput
                  value={search}
                  onChangeText={setSearch}
                  placeholder="Search by username"
                  placeholderTextColor={colors.subtle}
                  autoCapitalize="none"
                  style={styles.search}
                />
                {people.length === 0 && (
                  <Text style={styles.empty}>Nobody visible nearby right now. Members in a room show up under Rooms.</Text>
                )}
                {people.map((p) => (
                  <Pressable key={p.member.id} onPress={() => openHostProfileByUsername(p.member.username)} style={styles.personRow}>
                    <Avatar initials={p.member.initials} color={p.member.avatarColor} uri={p.member.avatarUrl} size={40} />
                    <View style={{ flex: 1 }}>
                      <Text style={styles.personName}>{p.member.name}</Text>
                      <Text style={styles.personSub}>@{p.member.username}</Text>
                    </View>
                    <Text style={styles.personSub}>{km(p.distanceKm)}</Text>
                  </Pressable>
                ))}
              </View>
            )}
          </>
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  scroll: { padding: 16, paddingBottom: 40 },
  page: { width: '100%', maxWidth: 760, alignSelf: 'center', gap: 14 },
  title: { fontSize: 20, fontWeight: '800', color: colors.ink },
  sub: { fontSize: 13, color: colors.muted, marginTop: 2 },
  note: { fontSize: 12, color: colors.muted, marginTop: 3, lineHeight: 17 },
  privacy: { fontSize: 11, color: colors.subtle, marginTop: 10 },
  visibilityCard: { padding: 14 },
  locCard: { gap: 10, padding: 14, borderColor: '#FECACA' },
  createCard: { gap: 12 },
  list: { gap: 10 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  rowGap: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  roomCard: { gap: 10, padding: 14 },
  memberChips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  memberChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 3,
    paddingLeft: 3,
    paddingRight: 10,
    borderRadius: radii.full,
    backgroundColor: colors.surfaceAlt,
  },
  memberChipText: { fontSize: 12, fontWeight: '600', color: colors.inkSecondary },
  personRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 12,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  personName: { fontSize: 14, fontWeight: '700', color: colors.ink },
  personSub: { fontSize: 12, color: colors.muted },
  search: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radii.md,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 14,
    color: colors.ink,
  },
  empty: { fontSize: 13, color: colors.muted, textAlign: 'center', paddingVertical: 18 },

  roomWrap: { flex: 1, backgroundColor: colors.canvas },
  roomHeader: {
    padding: 16,
    gap: 12,
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  sectionLabel: { fontSize: 12, fontWeight: '700', color: colors.inkSecondary },
  requests: { gap: 8 },
  requestRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  messages: { padding: 16, gap: 8, width: '100%', maxWidth: 760, alignSelf: 'center' },
  loadEarlier: { alignSelf: 'center', paddingVertical: 6, paddingHorizontal: 12 },
  loadEarlierText: { fontSize: 12, fontWeight: '700', color: colors.brand },
  bubble: { maxWidth: '80%', borderRadius: radii.md, paddingHorizontal: 12, paddingVertical: 8 },
  bubbleMine: { alignSelf: 'flex-end', backgroundColor: colors.ink },
  bubbleTheirs: { alignSelf: 'flex-start', backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  bubbleAuthor: { fontSize: 11, fontWeight: '700', color: colors.brandSoftText, marginBottom: 2 },
  bubbleText: { fontSize: 14, color: colors.ink },
  bubbleTime: { fontSize: 10, color: colors.subtle, marginTop: 3, alignSelf: 'flex-end' },
  composer: {
    flexDirection: 'row',
    gap: 8,
    padding: 12,
    backgroundColor: colors.surface,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  composerInput: {
    flex: 1,
    backgroundColor: colors.canvas,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radii.md,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 14,
    color: colors.ink,
  },
  sendBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: colors.brand,
    borderRadius: radii.md,
    paddingHorizontal: 14,
  },
  sendText: { color: colors.white, fontWeight: '700', fontSize: 13 },
});
