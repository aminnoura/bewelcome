import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import {
  ActivityEvent,
  CommunityGroup,
  Conversation,
  ForumPost,
  ForumThread,
  HostingStatus,
  Member,
  RequestStatus,
  ScreenKey,
  Trip,
} from '../types/models';
import {
  checkBackendHealth,
  errorMessage,
  fetchActivities,
  fetchConversation,
  fetchConversationMessages,
  fetchConversations,
  fetchGroups,
  fetchHosts,
  fetchMemberByUsername,
  fetchMyProfile,
  fetchMyTrips,
  fetchThreadPosts,
  fetchThreads,
  fetchVisitors,
  HostOffer,
  HostRestriction,
  LoginResult,
  markThreadRead,
  removeTrip,
  replyToThread,
  resetPasswordOnServer,
  signupToServer,
  loginToServer,
  logoutFromServer,
  markConversationRead,
  replyToConversation,
  respondToHostingRequest,
  restoreSession,
  sendHostingRequest,
  setActivityGoing,
  setGroupJoined,
  updateMyHosting,
  editForumPost,
} from '../api/bewelcomeApi';
import { disablePush, enablePush, isPushEnabled, onPushOpened, refreshPushRegistration } from '../services/push';

interface Me {
  id: number;
  username: string;
  name: string;
  initials: string;
  avatarUrl?: string;
  city: string;
  country: string;
  accommodation: HostingStatus;
  maxGuests: number;
  language: string;
  pushEnabled: boolean;
  /** rox's status: MailToConfirm and MailConfirmed haven't finished signing up. */
  status: string;
  locationId: number | null;
  hostingInterest: number;
  offers: HostOffer[];
  restrictions: HostRestriction[];
}

/** Statuses of accounts that still need the sign-up steps. */
export const SETUP_STATUSES = ['MailToConfirm', 'MailConfirmed'];

interface AppContextValue {
  isAuthenticated: boolean;
  backendOnline: boolean | null;
  currentScreen: ScreenKey;
  navigate: (screen: ScreenKey) => void;
  login: (username: string, password: string) => Promise<LoginResult>;
  logout: () => Promise<void>;
  signup: (params: { username: string; email: string; password: string; acceptTerms: boolean }) => Promise<LoginResult>;
  resetPassword: (username: string, token: string, password: string) => Promise<LoginResult>;
  /** Reloads the viewer's profile and lists (after sign-up steps or profile edits). */
  reload: () => Promise<void>;

  /** The last error the server returned for an action; shown as a banner. */
  apiError: string | null;
  dismissApiError: () => void;

  me: Me;
  visitorsCount: number;
  setHostingStatus: (status: HostingStatus) => void;
  setMaxGuests: (count: number) => void;
  /** Turns pushes to this phone on or off; resolves to an error message, or null. */
  togglePush: () => Promise<string | null>;

  hosts: Member[];
  selectedHost: Member | null;
  openHostProfile: (host: Member) => void;
  openHostProfileByUsername: (username: string) => Promise<void>;
  openRequestForHost: (host: Member) => void;

  trips: Trip[];
  conversations: Conversation[];
  selectedConversationId: number;
  setSelectedConversationId: (id: number) => void;
  updateRequestStatus: (conversationId: number, status: RequestStatus) => void;
  sendReply: (conversationId: number, body: string) => void;
  loadConversationMessages: (conversationId: number) => Promise<void>;
  /** Resolves to an error message, or null once the request is sent. */
  createHostingRequest: (params: {
    host: Member;
    arrival: string;
    departure: string;
    guests: number;
    flexible: boolean;
    message: string;
  }) => Promise<string | null>;

  activities: ActivityEvent[];
  toggleRsvp: (activityId: number) => void;

  deleteTrip: (tripId: number) => void;
  reloadTrips: () => Promise<void>;

  threads: ForumThread[];
  reloadThreads: () => Promise<void>;
  selectedThread: ForumThread | null;
  /** null while loading. */
  threadPosts: ForumPost[] | null;
  openThread: (thread: ForumThread) => void;
  /** Resolves to an error message, or null once the reply is posted. */
  postReply: (threadId: number, text: string) => Promise<string | null>;
  /** Changes one's own post; resolves to an error message, or null. */
  editPost: (threadId: number, postId: number, text: string) => Promise<string | null>;
  groups: CommunityGroup[];
  toggleGroup: (groupId: number) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

const EMPTY_ME: Me = {
  id: 0,
  username: '',
  name: '',
  initials: '',
  city: '',
  country: '',
  accommodation: 'maybe',
  maxGuests: 0,
  language: 'English',
  pushEnabled: false,
  status: '',
  locationId: null,
  hostingInterest: 5,
  offers: [],
  restrictions: [],
};

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [backendOnline, setBackendOnline] = useState<boolean | null>(null);
  const [currentScreen, setCurrentScreen] = useState<ScreenKey>('auth');
  const [apiError, setApiError] = useState<string | null>(null);

  const [me, setMe] = useState<Me>(EMPTY_ME);
  const meRef = useRef(me);
  meRef.current = me;

  const [visitorsCount, setVisitorsCount] = useState(0);
  const [hosts, setHosts] = useState<Member[]>([]);
  const [selectedHost, setSelectedHost] = useState<Member | null>(null);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selectedConversationId, setSelectedConversationId] = useState<number>(0);
  const [activities, setActivities] = useState<ActivityEvent[]>([]);
  const [threads, setThreads] = useState<ForumThread[]>([]);
  const [selectedThread, setSelectedThread] = useState<ForumThread | null>(null);
  const [threadPosts, setThreadPosts] = useState<ForumPost[] | null>(null);
  const [groups, setGroups] = useState<CommunityGroup[]>([]);

  const report = (e: unknown) => {
    console.log('[BW api]', e);
    setApiError(errorMessage(e));
  };

  /** Runs a list load; a failing section stays empty instead of failing the others. */
  const settle = async <T,>(load: Promise<T>, set: (value: T) => void) => {
    try {
      set(await load);
    } catch (e) {
      console.log('[BW load]', e);
    }
  };

  const loadUserData = async () => {
    const profile = await fetchMyProfile();
    setMe((prev) => ({
      ...prev,
      id: profile.id,
      username: profile.username,
      name: profile.name,
      initials: profile.initials,
      avatarUrl: profile.avatarUrl,
      city: profile.city,
      country: profile.country,
      accommodation: profile.accommodation,
      maxGuests: profile.maxGuests,
      language: profile.languages[0]?.split(' · ')[0] || 'English',
      status: profile.status,
      locationId: profile.locationId,
      hostingInterest: profile.hostingInterest,
      offers: profile.offers,
      restrictions: profile.restrictions,
    }));
    // Until the sign-up is finished the member can't use the rest.
    if (SETUP_STATUSES.includes(profile.status)) return;

    let myTrips: Trip[] = [];
    let visitors: Trip[] = [];
    await Promise.all([
      settle(fetchMyTrips(profile.id), (t) => (myTrips = t)),
      settle(fetchVisitors(profile.id, profile.locationId), (v) => (visitors = v)),
      settle(fetchConversations(), (c) => {
        setConversations(c);
        setSelectedConversationId(c[0]?.id ?? 0);
      }),
      settle(fetchActivities(profile.id), setActivities),
      settle(fetchThreads(), setThreads),
      settle(fetchGroups(profile.id), setGroups),
      settle(fetchHosts(profile.id), (h) => {
        setHosts(h);
        setSelectedHost((current) => current ?? h[0] ?? null);
      }),
    ]);
    setTrips([...myTrips, ...visitors]);
    setVisitorsCount(visitors.length);
  };

  const enterApp = async () => {
    await loadUserData();
    setBackendOnline(true);
    setIsAuthenticated(true);
    setCurrentScreen('home');
    // a phone that had pushes on registers again, for this member
    isPushEnabled().then((pushEnabled) => setMe((prev) => ({ ...prev, pushEnabled })));
    refreshPushRegistration();
  };

  useEffect(() => {
    checkBackendHealth().then(setBackendOnline);
    // Resume the session of a stored token.
    restoreSession().then(async (username) => {
      if (!username) return;
      try {
        await enterApp();
      } catch (e) {
        console.log('[BW session]', e);
      }
    });
  }, []);

  const navigate = (screen: ScreenKey) => setCurrentScreen(screen);

  // A tapped push opens what it is about (its url is the rox page: /conversation/12, /forums/s34)
  const threadsRef = useRef<ForumThread[]>([]);
  threadsRef.current = threads;
  useEffect(
    () =>
      onPushOpened((url) => {
        const conversation = /\/conversation\/(\d+)/.exec(url);
        const thread = /\/forum(?:s)?\/s(\d+)/.exec(url);
        if (conversation) {
          setSelectedConversationId(Number(conversation[1]));
          setCurrentScreen('messages');
        } else if (thread) {
          const known = threadsRef.current.find((t) => t.id === Number(thread[1]));
          if (known) openThread(known);
          else setCurrentScreen('community');
        }
      }),
    []
  );

  const reloadTrips = async () => {
    const { id, locationId } = meRef.current;
    const [mine, visitors] = await Promise.all([fetchMyTrips(id), fetchVisitors(id, locationId)]);
    setTrips([...mine, ...visitors]);
    setVisitorsCount(visitors.length);
  };

  const reloadThreads = async () => {
    await settle(fetchThreads(), setThreads);
  };

  const signup: AppContextValue['signup'] = async (params) => {
    const result = await signupToServer(params);
    if (!result.ok) return result;
    try {
      await enterApp();
      return result;
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  };

  const resetPassword: AppContextValue['resetPassword'] = async (username, token, password) => {
    const result = await resetPasswordOnServer(username, token, password);
    if (!result.ok) return result;
    try {
      await enterApp();
      return result;
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  };

  const deleteTrip = (tripId: number) => {
    const before = trips;
    setTrips((prev) => prev.filter((t) => t.id !== tripId));
    removeTrip(tripId).catch((e) => {
      setTrips(before);
      report(e);
    });
  };

  const openThread = (thread: ForumThread) => {
    setSelectedThread(thread);
    setThreadPosts(null);
    setCurrentScreen('thread');
    fetchThreadPosts(thread.id)
      .then((posts) => {
        setThreadPosts(posts);
        return markThreadRead(thread.id);
      })
      .catch((e) => {
        setThreadPosts([]);
        report(e);
      });
  };

  const postReply: AppContextValue['postReply'] = async (threadId, text) => {
    try {
      await replyToThread(threadId, text);
      setThreadPosts(await fetchThreadPosts(threadId));
      setThreads((prev) => prev.map((t) => (t.id === threadId ? { ...t, replies: t.replies + 1, timeAgo: 'Just now' } : t)));
      return null;
    } catch (e) {
      return errorMessage(e);
    }
  };

  const editPost: AppContextValue['editPost'] = async (threadId, postId, text) => {
    try {
      await editForumPost(postId, text);
      setThreadPosts(await fetchThreadPosts(threadId));
      return null;
    } catch (e) {
      return errorMessage(e);
    }
  };

  const login = async (username: string, password: string): Promise<LoginResult> => {
    const result = await loginToServer(username, password);
    if (!result.ok) return result;
    try {
      await enterApp();
      return result;
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  };

  const logout = async () => {
    // the next member on this phone doesn't get this one's pushes
    await disablePush();
    await logoutFromServer();
    setIsAuthenticated(false);
    setMe(EMPTY_ME);
    setConversations([]);
    setTrips([]);
    setHosts([]);
    setSelectedHost(null);
    setThreads([]);
    setGroups([]);
    setActivities([]);
    setCurrentScreen('auth');
  };

  const setHostingStatus = (accommodation: HostingStatus) => {
    const previous = meRef.current.accommodation;
    setMe((prev) => ({ ...prev, accommodation }));
    updateMyHosting({ accommodation }).catch((e) => {
      setMe((prev) => ({ ...prev, accommodation: previous }));
      report(e);
    });
  };

  const setMaxGuests = (maxGuests: number) => {
    const val = Math.max(0, Math.min(10, maxGuests));
    const previous = meRef.current.maxGuests;
    setMe((prev) => ({ ...prev, maxGuests: val }));
    updateMyHosting({ maxGuests: val }).catch((e) => {
      setMe((prev) => ({ ...prev, maxGuests: previous }));
      report(e);
    });
  };

  const togglePush = async (): Promise<string | null> => {
    if (meRef.current.pushEnabled) {
      await disablePush();
      setMe((prev) => ({ ...prev, pushEnabled: false }));
      return null;
    }
    try {
      const error = await enablePush();
      if (!error) setMe((prev) => ({ ...prev, pushEnabled: true }));
      return error;
    } catch (e) {
      return errorMessage(e);
    }
  };

  const openHostProfile = (host: Member) => {
    setSelectedHost(host);
    setCurrentScreen('profile');
  };

  const openHostProfileByUsername = async (username: string) => {
    try {
      const member = await fetchMemberByUsername(username);
      if (!member) {
        setApiError(`${username} is not an active member.`);
        return;
      }
      setSelectedHost(member);
      setCurrentScreen('profile');
    } catch (e) {
      report(e);
    }
  };

  const openRequestForHost = (host: Member) => {
    setSelectedHost(host);
    setCurrentScreen('request');
  };

  /** Reloads one conversation's summary and messages after a change. */
  const refreshConversation = async (conversationId: number) => {
    const [summary, messages] = await Promise.all([
      fetchConversation(conversationId),
      fetchConversationMessages(conversationId, meRef.current.id),
    ]);
    if (!summary) return;
    setConversations((prev) => {
      const updated = { ...summary, messages };
      const rest = prev.filter((c) => c.id !== conversationId);
      return [updated, ...rest];
    });
  };

  const loadConversationMessages = async (conversationId: number) => {
    try {
      const messages = await fetchConversationMessages(conversationId, meRef.current.id);
      setConversations((prev) => prev.map((c) => (c.id === conversationId ? { ...c, messages } : c)));
      const conv = conversations.find((c) => c.id === conversationId);
      if (conv?.unread) {
        await markConversationRead(conversationId);
        setConversations((prev) => prev.map((c) => (c.id === conversationId ? { ...c, unread: false } : c)));
      }
    } catch (e) {
      report(e);
    }
  };

  const updateRequestStatus = (conversationId: number, status: RequestStatus) => {
    const before = conversations.find((c) => c.id === conversationId);
    setConversations((prev) => prev.map((c) => (c.id === conversationId ? { ...c, status, unread: false } : c)));
    respondToHostingRequest(conversationId, status)
      .then(() => refreshConversation(conversationId))
      .catch((e) => {
        if (before) setConversations((prev) => prev.map((c) => (c.id === conversationId ? before : c)));
        report(e);
      });
  };

  const sendReply = (conversationId: number, body: string) => {
    const text = body.trim();
    if (!text) return;
    const pendingId = -Date.now();
    setConversations((prev) =>
      prev.map((c) =>
        c.id === conversationId
          ? {
              ...c,
              unread: false,
              time: 'Just now',
              messages: [...c.messages, { id: pendingId, senderName: 'You', isMine: true, body: text, time: 'Sending…' }],
            }
          : c
      )
    );
    replyToConversation(conversationId, text)
      .then(() => refreshConversation(conversationId))
      .catch((e) => {
        setConversations((prev) =>
          prev.map((c) => (c.id === conversationId ? { ...c, messages: c.messages.filter((m) => m.id !== pendingId) } : c))
        );
        report(e);
      });
  };

  const createHostingRequest: AppContextValue['createHostingRequest'] = async ({
    host,
    arrival,
    departure,
    guests,
    flexible,
    message,
  }) => {
    try {
      const conversationId = await sendHostingRequest({ hostId: host.id, arrival, departure, guests, flexible, message });
      await refreshConversation(conversationId);
      setSelectedConversationId(conversationId);
      setCurrentScreen('messages');
      return null;
    } catch (e) {
      return errorMessage(e);
    }
  };

  const toggleRsvp = (activityId: number) => {
    const activity = activities.find((a) => a.id === activityId);
    if (!activity) return;
    const going = !activity.isGoing;
    const apply = (isGoing: boolean) =>
      setActivities((prev) =>
        prev.map((a) =>
          a.id === activityId
            ? { ...a, isGoing, goingCount: a.goingCount + (isGoing === a.isGoing ? 0 : isGoing ? 1 : -1) }
            : a
        )
      );
    apply(going);
    setActivityGoing(activityId, going).catch((e) => {
      apply(!going);
      report(e);
    });
  };

  const toggleGroup = (groupId: number) => {
    const group = groups.find((g) => g.id === groupId);
    if (!group) return;
    const joined = !group.joined;
    setGroups((prev) => prev.map((g) => (g.id === groupId ? { ...g, joined } : g)));
    setGroupJoined(groupId, joined).catch((e) => {
      setGroups((prev) => prev.map((g) => (g.id === groupId ? { ...g, joined: !joined } : g)));
      report(e);
    });
  };

  return (
    <AppContext.Provider
      value={{
        isAuthenticated,
        backendOnline,
        currentScreen,
        navigate,
        login,
        logout,
        signup,
        resetPassword,
        reload: loadUserData,
        apiError,
        dismissApiError: () => setApiError(null),
        me,
        visitorsCount,
        setHostingStatus,
        setMaxGuests,
        togglePush,
        hosts,
        selectedHost,
        openHostProfile,
        openHostProfileByUsername,
        openRequestForHost,
        trips,
        conversations,
        selectedConversationId,
        setSelectedConversationId,
        updateRequestStatus,
        sendReply,
        loadConversationMessages,
        createHostingRequest,
        activities,
        toggleRsvp,
        deleteTrip,
        reloadTrips,
        threads,
        reloadThreads,
        selectedThread,
        threadPosts,
        openThread,
        postReply,
        editPost,
        groups,
        toggleGroup,
      }}
    >
      {children}
    </AppContext.Provider>
  );
}

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside AppProvider');
  return ctx;
}
