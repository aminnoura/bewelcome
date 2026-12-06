import {
  ActivityEvent,
  ChatMessage,
  CommunityGroup,
  Conversation,
  ForumPost,
  ForumThread,
  HostingStatus,
  LocationSuggestion,
  Member,
  RequestStatus,
  Trip,
  TripLeg,
  TrustComment,
} from '../types/models';
import { gql, gqlUpload, GraphqlError, hasToken, loadStoredToken, setGraphqlEndpoint, storeToken, type UploadFile } from './graphqlClient';

/**
 * Data access for the app, through the BeWelcome GraphQL API (../graphql), mapped onto the
 * app's own models. Two backend profiles:
 * - local: GraphQL at EXPO_PUBLIC_LOCAL_GRAPHQL_URL (default http://localhost:4000/graphql),
 *   images from the local rox site (http://localhost).
 * - bewelcome.org: GraphQL at EXPO_PUBLIC_GRAPHQL_URL (no default: bewelcome.org itself has
 *   no GraphQL API), images from bewelcome.org.
 */
export const PROD_API_URL = 'https://bewelcome.org';
export const LOCAL_API_URL = 'http://localhost';
const LOCAL_GRAPHQL_URL = process.env.EXPO_PUBLIC_LOCAL_GRAPHQL_URL || 'http://localhost:4000/graphql';
const PROD_GRAPHQL_URL = process.env.EXPO_PUBLIC_GRAPHQL_URL || '';

let siteUrl = '';
setApiBaseUrl(process.env.EXPO_PUBLIC_API_URL || (PROD_GRAPHQL_URL ? PROD_API_URL : LOCAL_API_URL));

/** The rox website the data belongs to (avatars and images are served from there). */
export function getApiBaseUrl(): string {
  return siteUrl;
}

export function setApiBaseUrl(url: string): void {
  siteUrl = url.replace(/\/+$/, '');
  setGraphqlEndpoint(siteUrl === LOCAL_API_URL ? LOCAL_GRAPHQL_URL : PROD_GRAPHQL_URL);
}

/** Kept for image URLs: images need no proxy, so this is the site itself. */
export function getEffectiveApiBaseUrl(): string {
  return siteUrl;
}

// ---------------------------------------------------------------- helpers

const PALETTE = ['#0EA5E9', '#10B981', '#8B5CF6', '#F59E0B', '#EC4899', '#F37000', '#14B8A6'];
export function colorFor(username: string): string {
  let h = 0;
  for (const c of username) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

export function initialsOf(nameOrUsername: string): string {
  const parts = nameOrUsername.trim().split(/[\s._-]+/).filter(Boolean);
  const letters = parts.length >= 2 ? parts[0][0] + parts[1][0] : nameOrUsername.slice(0, 2);
  return letters.toUpperCase();
}

/** rox stores message bodies as HTML. */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDate = (iso: string) => {
  const d = new Date(iso);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
};
const dateRange = (from?: string | null, to?: string | null) =>
  from ? (to && to !== from ? `${shortDate(from)} – ${shortDate(to)}` : shortDate(from)) : 'Dates open';

export function timeAgo(iso?: string | null): string {
  if (!iso) return '';
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return shortDate(iso);
}

const daysUntil = (iso?: string | null) =>
  iso ? Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000) : 0;

const LANGUAGE_LEVELS: Record<string, string> = {
  'mother.tongue': 'Native',
  expert: 'Expert',
  fluent: 'Fluent',
  intermediate: 'Intermediate',
  beginner: 'Beginner',
  hello_only: 'Hello only',
};
const languageLevel = (level: string) =>
  LANGUAGE_LEVELS[level] ?? level.split('.').pop()!.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

const REQUEST_STATUS: Record<number, RequestStatus> = {
  0: 'pending',
  1: 'cancelled',
  2: 'declined',
  4: 'tentative',
  8: 'accepted',
};

// ---------------------------------------------------------------- members

const MEMBER_FIELDS = `
  id username name status accommodation maxGuests hostingInterest standardOffers restrictions created lastActive
  avatarUrl(size: 128)
  memberTranslationList(where: { locale: { equals: "en" }, field: { in: ["AboutMe", "WhereYouSleep", "MaxLengthOfStay", "HouseRules"] } }, take: 10) { field content }
  addressList(take: 1) { latitude longitude location { name countryLocation { name } } }
  memberLanguageLevelList { level language { name } }
  commentListByToMember(take: 20, orderBy: [{ field: created, direction: DESC }]) {
    id quality relations comment created fromMember { username name }
  }
`;

interface ApiMember {
  id: number;
  username: string;
  name: string | null;
  status: string;
  accommodation: string | null;
  maxGuests: number;
  hostingInterest: number | null;
  standardOffers: string | null;
  restrictions: string | null;
  avatarUrl: string | null;
  memberTranslationList: { field: string; content: string | null }[];
  created: string;
  lastActive: string | null;
  addressList: { latitude: string | null; longitude: string | null; location: { name: string | null; countryLocation: { name: string | null } | null } | null }[];
  memberLanguageLevelList: { level: string; language: { name: string } | null }[];
  commentListByToMember: {
    id: number;
    quality: string;
    relations: string;
    comment: string;
    created: string;
    fromMember: { username: string; name: string | null } | null;
  }[];
}

function toHostingStatus(accommodation: string | null): HostingStatus {
  return accommodation === 'no' ? 'no' : accommodation === 'yes' ? 'yes' : 'maybe';
}

function toMember(m: ApiMember): Member {
  const address = m.addressList[0];
  const text = (field: string) => htmlToText(m.memberTranslationList.find((t) => t.field.toLowerCase() === field.toLowerCase())?.content ?? '');
  const name = m.name?.trim() || m.username;
  const comments: TrustComment[] = m.commentListByToMember.map((c) => {
    const from = c.fromMember?.name?.trim() || c.fromMember?.username || 'Former member';
    return {
      id: c.id,
      fromName: from,
      fromInitials: initialsOf(from),
      fromColor: colorFor(c.fromMember?.username ?? from),
      relation: c.relations
        .split(',')
        .filter(Boolean)
        .map((r) => r.replace(/_/g, ' ').toLowerCase())
        .join(', '),
      quality: c.quality === 'positive' ? 'Positive' : c.quality === 'negative' ? 'Negative' : 'Neutral',
      text: c.comment,
      date: shortDate(c.created),
    };
  });
  return {
    id: m.id,
    username: m.username,
    name,
    initials: initialsOf(name),
    avatarColor: colorFor(m.username),
    avatarUrl: m.avatarUrl ?? undefined,
    city: address?.location?.name ?? '',
    country: address?.location?.countryLocation?.name ?? '',
    area: address?.location?.name ?? '',
    accommodation: toHostingStatus(m.accommodation),
    maxGuests: m.maxGuests,
    positiveComments: comments.filter((c) => c.quality === 'Positive').length,
    languages: m.memberLanguageLevelList
      .filter((l) => l.language)
      .map((l) => `${l.language!.name} · ${languageLevel(l.level)}`),
    memberSince: String(new Date(m.created).getUTCFullYear()),
    lastActive: m.lastActive ? timeAgo(m.lastActive) : 'Unknown',
    aboutMe: text('AboutMe'),
    sleeping: text('WhereYouSleep'),
    maxStay: text('MaxLengthOfStay'),
    houseRules: text('HouseRules'),
    latitude: Number(address?.latitude ?? 0),
    longitude: Number(address?.longitude ?? 0),
    comments,
  };
}

export interface MyProfile extends Member {
  locationId: number | null;
  /** rox's member status: MailToConfirm and MailConfirmed still need the sign-up steps. */
  status: string;
  hostingInterest: number;
  offers: HostOffer[];
  restrictions: HostRestriction[];
}

// ---------------------------------------------------------------- auth

export interface LoginResult {
  ok: boolean;
  error?: string;
  username?: string;
}

export async function loginToServer(username: string, password: string): Promise<LoginResult> {
  if (!username.trim() || !password) return { ok: false, error: 'Please enter your username and password.' };
  try {
    const data = await gql<{ login: { token: string; viewer: { username: string } } }>(
      `mutation Login($u: String!, $p: String!) { login(username: $u, password: $p) { token viewer { username } } }`,
      { u: username.trim(), p: password }
    );
    await storeToken(data.login.token);
    return { ok: true, username: data.login.viewer.username };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Login failed.' };
  }
}

/** Creates the account and logs the new member in (status MailToConfirm). */
export async function signupToServer(params: {
  username: string;
  email: string;
  password: string;
  acceptTerms: boolean;
}): Promise<LoginResult> {
  try {
    const data = await gql<{ signup: { token: string; viewer: { username: string } } }>(
      `mutation S($u: String!, $e: String!, $p: String!, $t: Boolean!) {
        signup(username: $u, email: $e, password: $p, acceptTerms: $t) { token viewer { username } }
      }`,
      { u: params.username.trim(), e: params.email.trim(), p: params.password, t: params.acceptTerms }
    );
    await storeToken(data.signup.token);
    return { ok: true, username: data.signup.viewer.username };
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
}

/** Returns the member's new status. */
export async function confirmEmail(key: string): Promise<string> {
  const data = await gql<{ confirmEmail: string }>(`mutation C($k: String!) { confirmEmail(key: $k) }`, { k: key.trim() });
  return data.confirmEmail;
}

export async function resendConfirmation(): Promise<void> {
  await gql(`mutation { resendConfirmationEmail }`);
}

export type Gender = 'FEMALE' | 'MALE' | 'OTHER';
export type NotificationFrequency = 'NEVER' | 'IMMEDIATELY' | 'DAILY' | 'WEEKLY' | 'MONTHLY';
export interface SignupDetails {
  name: string;
  birthDate: string; // YYYY-MM-DD
  gender: Gender;
  geonameId: number;
  motherTongues: string[];
  accommodation: 'yes' | 'no';
  hostingInterest?: number;
  newsletters: boolean;
  localEvents: boolean;
  tripNotifications?: NotificationFrequency;
  registrationKey?: string;
}

/** The second sign-up step. Returns the new status (Active, or Activated until the email is confirmed). */
export async function completeSignup(details: SignupDetails): Promise<string> {
  const data = await gql<{ completeSignup: string }>(
    `mutation D($d: SignupDetailsInput!) { completeSignup(details: $d) }`,
    { d: { ...details, birthDate: `${details.birthDate}T00:00:00Z` } }
  );
  return data.completeSignup;
}

/** Always succeeds, so nobody learns which accounts exist. */
export async function requestPasswordReset(usernameOrEmail: string): Promise<void> {
  await gql(`mutation R($u: String!) { requestPasswordReset(usernameOrEmail: $u) }`, { u: usernameOrEmail.trim() });
}

/** Sets a new password with the token from the reset mail, and logs in. */
export async function resetPasswordOnServer(username: string, token: string, password: string): Promise<LoginResult> {
  try {
    const data = await gql<{ resetPassword: { token: string; viewer: { username: string } } }>(
      `mutation R($u: String!, $t: String!, $p: String!) { resetPassword(username: $u, token: $t, password: $p) { token viewer { username } } }`,
      { u: username.trim(), t: token.trim(), p: password }
    );
    await storeToken(data.resetPassword.token);
    return { ok: true, username: data.resetPassword.viewer.username };
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
}

/** Changes the password; the server hands out a fresh token. */
export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  const data = await gql<{ changePassword: { token: string } }>(
    `mutation P($c: String!, $n: String!) { changePassword(currentPassword: $c, newPassword: $n) { token } }`,
    { c: currentPassword, n: newPassword }
  );
  await storeToken(data.changePassword.token);
}

/** Starts a change of the email address: the new one gets a mail with a key. */
export async function requestEmailChange(email: string, password: string): Promise<void> {
  await gql(`mutation C($e: String!, $p: String!) { requestEmailChange(email: $e, password: $p) }`, { e: email, p: password });
}

/** The key from that mail; returns the new address. */
export async function confirmEmailChange(key: string): Promise<string> {
  const data = await gql<{ confirmEmailChange: string }>(`mutation C($k: String!) { confirmEmailChange(key: $k) }`, { k: key });
  return data.confirmEmailChange;
}

/** Ends the account. The private data goes a year later, or right away with removeDataNow. */
export async function deleteMyAccount(password: string, feedback: string, removeDataNow: boolean): Promise<void> {
  await gql(`mutation D($p: String!, $f: String, $r: Boolean) { deleteMyAccount(password: $p, feedback: $f, removeDataNow: $r) }`, {
    p: password,
    f: feedback.trim() || null,
    r: removeDataNow,
  });
}

/** Sets the profile picture; returns its link. */
export async function uploadAvatar(file: UploadFile): Promise<string> {
  const data = await gqlUpload<{ uploadAvatar: string }>(`mutation U($f: File!) { uploadAvatar(file: $f) }`, 'f', file);
  return data.uploadAvatar;
}

export async function removeAvatar(): Promise<void> {
  await gql(`mutation { removeAvatar }`);
}

export interface GalleryPicture {
  id: number;
  title: string;
  description: string;
  thumbnailUrl: string;
  mediumUrl: string;
}

/** A member's gallery, newest first (links work for one to two weeks). */
export async function fetchGallery(memberId: number): Promise<GalleryPicture[]> {
  const data = await gql<{ galleryItemsList: { id: number; title: string; description: string; thumbnailUrl: string; mediumUrl: string }[] }>(
    `query G($m: Int!) {
      galleryItemsList(where: { userIdForeign: { equals: $m } }, orderBy: [{ field: created, direction: DESC }, { field: id, direction: DESC }], take: 60) {
        id title description thumbnailUrl: url(size: THUMBNAIL) mediumUrl: url(size: MEDIUM)
      }
    }`,
    { m: memberId }
  );
  return data.galleryItemsList;
}

export async function uploadGalleryPicture(file: UploadFile, title?: string): Promise<void> {
  await gqlUpload(`mutation U($f: File!, $t: String) { uploadGalleryPicture(file: $f, title: $t) { id } }`, 'f', file, { t: title ?? null });
}

export async function deleteGalleryPicture(id: number): Promise<void> {
  await gql(`mutation D($i: [Int!]!) { deleteGalleryPictures(ids: $i) }`, { i: [id] });
}

/** The phone's Expo push token, so the server pushes to it. */
export async function registerPushDevice(token: string, platform: 'IOS' | 'ANDROID' | 'WEB'): Promise<void> {
  await gql(`mutation R($t: String!, $p: PushPlatform!) { registerPushDevice(token: $t, platform: $p) }`, { t: token, p: platform });
}

export async function unregisterPushDevice(token: string): Promise<void> {
  await gql(`mutation U($t: String!) { unregisterPushDevice(token: $t) }`, { t: token });
}

export async function logoutFromServer(): Promise<void> {
  await storeToken(null);
}

/** The member behind a stored token, or null (no token, expired, or refused). */
export async function restoreSession(): Promise<string | null> {
  await loadStoredToken();
  if (!hasToken()) return null;
  try {
    const data = await gql<{ me: { username: string } | null }>(`{ me { username } }`);
    if (!data.me) await storeToken(null);
    return data.me?.username ?? null;
  } catch (e) {
    if (e instanceof GraphqlError && e.code === 'NETWORK') return null;
    await storeToken(null);
    return null;
  }
}

export async function checkBackendHealth(): Promise<boolean> {
  try {
    await gql(`{ __typename }`);
    return true;
  } catch (e) {
    return !(e instanceof GraphqlError) || (e.code !== 'NETWORK' && e.code !== 'NO_ENDPOINT' && e.code !== 'BAD_RESPONSE');
  }
}

// ---------------------------------------------------------------- profile

export async function fetchMyProfile(): Promise<MyProfile> {
  const data = await gql<{ me: { member: (ApiMember & { addressList: { locationId: number | null }[] }) | null } | null }>(
    `{ me { member { ${MEMBER_FIELDS} addressList(take: 1) { locationId } } } }`
  );
  const member = data.me?.member;
  if (!member) throw new GraphqlError('Your session has ended. Please log in again.', 'UNAUTHENTICATED');
  const split = (v: string | null) => (v ?? '').split(',').filter(Boolean);
  return {
    ...toMember(member),
    locationId: member.addressList[0]?.locationId ?? null,
    status: member.status,
    hostingInterest: member.hostingInterest ?? 5,
    offers: (Object.keys(HOST_OFFERS) as HostOffer[]).filter((k) => split(member.standardOffers).includes(HOST_OFFERS[k])),
    restrictions: (Object.keys(HOST_RESTRICTIONS) as HostRestriction[]).filter((k) =>
      split(member.restrictions).includes(HOST_RESTRICTIONS[k])
    ),
  };
}

export async function fetchMemberByUsername(username: string): Promise<Member | null> {
  const data = await gql<{ memberList: ApiMember[] }>(
    `query M($u: String!) { memberList(where: { username: { equals: $u } }, take: 1) { ${MEMBER_FIELDS} } }`,
    { u: username }
  );
  return data.memberList[0] ? toMember(data.memberList[0]) : null;
}

/** Members who host, most recently active first (the viewer excluded). */
export async function fetchHosts(myId: number, take = 30): Promise<Member[]> {
  const data = await gql<{ memberList: ApiMember[] }>(
    `query Hosts($me: Int!, $take: Int!) {
      memberList(
        where: { accommodation: { equals: "yes" }, NOT: { id: { equals: $me } } }
        orderBy: [{ field: lastActive, direction: DESC }]
        take: $take
      ) { ${MEMBER_FIELDS} }
    }`,
    { me: myId, take }
  );
  return data.memberList.map(toMember);
}

export type HostOffer = 'DINNER' | 'GUIDED_TOUR';
export type HostRestriction = 'NO_ALCOHOL' | 'NO_SMOKING' | 'NO_DRUGS';
const HOST_OFFERS: Record<HostOffer, string> = { DINNER: 'dinner', GUIDED_TOUR: 'guidedtour' };
const HOST_RESTRICTIONS: Record<HostRestriction, string> = { NO_ALCOHOL: 'no.alcohol', NO_SMOKING: 'no.smoking', NO_DRUGS: 'no.drugs' };

export async function updateMyHosting(changes: {
  accommodation?: HostingStatus;
  maxGuests?: number;
  hostingInterest?: number;
  offers?: HostOffer[];
  restrictions?: HostRestriction[];
}): Promise<void> {
  // rox knows "yes" and "no" only; "maybe" counts as hosting.
  const accommodation = changes.accommodation == null ? null : changes.accommodation === 'no' ? 'NO' : 'YES';
  await gql(
    `mutation H($a: Accommodation, $g: Int, $i: Int, $o: [HostOffer!], $r: [HostRestriction!]) {
      updateMyHosting(accommodation: $a, maxGuests: $g, hostingInterest: $i, offers: $o, restrictions: $r) { id }
    }`,
    {
      a: accommodation,
      g: changes.maxGuests ?? null,
      i: changes.hostingInterest ?? null,
      o: changes.offers ?? null,
      r: changes.restrictions ?? null,
    }
  );
}

/** The editable profile texts, as plain text. */
export const PROFILE_TEXTS = [
  { key: 'aboutMe', label: 'About me' },
  { key: 'occupation', label: 'Occupation' },
  { key: 'hobbies', label: 'Hobbies' },
  { key: 'whereYouSleep', label: 'Where guests sleep' },
  { key: 'maxLengthOfStay', label: 'Maximum length of stay' },
  { key: 'houseRules', label: 'House rules' },
  { key: 'iLiveWith', label: 'I live with' },
  { key: 'pleaseBring', label: 'Please bring' },
  { key: 'offerGuests', label: 'What I offer guests' },
  { key: 'gettingThere', label: 'Getting there' },
] as const;
export type ProfileTextKey = (typeof PROFILE_TEXTS)[number]['key'];
export type ProfileTexts = Record<ProfileTextKey, string>;

export async function fetchProfileTexts(memberId: number, language = 'en'): Promise<ProfileTexts> {
  const fields = PROFILE_TEXTS.map((t) => t.key).join(' ');
  const data = await gql<{ profileTexts: Record<ProfileTextKey, string | null> | null }>(
    `query T($id: Int!, $l: String) { profileTexts(memberId: $id, language: $l) { ${fields} } }`,
    { id: memberId, l: language }
  );
  return Object.fromEntries(
    PROFILE_TEXTS.map(({ key }) => [key, htmlToText(data.profileTexts?.[key] ?? '')])
  ) as ProfileTexts;
}

/** Saves the texts; an empty text removes it. The server turns the plain text into HTML. */
export async function saveMyProfileTexts(texts: ProfileTexts, language = 'en'): Promise<void> {
  await gql(`mutation T($l: String, $t: ProfileTextsInput!) { updateMyProfileTexts(language: $l, texts: $t) { language } }`, {
    l: language,
    t: texts,
  });
}

export type CommentQuality = 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE';
export const COMMENT_RELATIONS = [
  { key: 'HOSTED_ME', label: 'Hosted me' },
  { key: 'WAS_MY_GUEST', label: 'Was my guest' },
  { key: 'TRAVELLED_TOGETHER', label: 'Travelled together' },
  { key: 'FRIENDS', label: 'Friends' },
  { key: 'CLOSE_FRIEND', label: 'Close friend' },
  { key: 'FAMILY', label: 'Family' },
  { key: 'CHATTED', label: 'Chatted' },
  { key: 'ONLY_ONCE', label: 'Met once' },
] as const;
export type CommentRelation = (typeof COMMENT_RELATIONS)[number]['key'];

/** Writes the viewer's comment about a member, or changes the one they wrote before. */
export async function writeComment(params: {
  toMemberId: number;
  quality: CommentQuality;
  relations: CommentRelation[];
  text: string;
}): Promise<void> {
  await gql(
    `mutation C($to: Int!, $q: CommentQuality!, $r: [CommentRelation!]!, $t: String!) {
      writeComment(toMemberId: $to, quality: $q, relations: $r, text: $t) { id }
    }`,
    { to: params.toMemberId, q: params.quality, r: params.relations, t: params.text }
  );
}

// ---------------------------------------------------------------- trips

interface ApiLeg {
  id: number;
  arrival: string;
  departure: string;
  options: string | null;
  location: { name: string | null; countryLocation: { name: string | null } | null } | null;
}
const LEG_FIELDS = `id arrival departure options location { name countryLocation { name } }`;

function toLeg(leg: ApiLeg): TripLeg {
  const options = leg.options ?? '';
  const status: TripLeg['status'] = options.includes('LookingForHosts')
    ? 'need_host'
    : options.includes('MeetLocals')
      ? 'meetup'
      : 'planned';
  return {
    id: leg.id,
    city: leg.location?.name ?? '',
    country: leg.location?.countryLocation?.name ?? '',
    dates: dateRange(leg.arrival, leg.departure),
    status,
    detail:
      status === 'need_host' ? 'Looking for a host' : status === 'meetup' ? 'Wants to meet locals' : 'Planned stop',
  };
}

export async function fetchMyTrips(myId: number): Promise<Trip[]> {
  const data = await gql<{
    tripList: { id: number; summary: string; countOfTravellers: number; legList: ApiLeg[] }[];
  }>(
    `query Trips($me: Int!) {
      tripList(where: { creatorId: { equals: $me }, deleted: { isNull: true } }, orderBy: [{ field: created, direction: DESC }]) {
        id summary countOfTravellers
        legList(where: { removed: { isNull: true } }, orderBy: [{ field: arrival }]) { ${LEG_FIELDS} }
      }
    }`,
    { me: myId }
  );
  return data.tripList.map((t) => {
    const first = t.legList[0];
    const last = t.legList[t.legList.length - 1];
    return {
      id: t.id,
      title: t.summary,
      dateRange: dateRange(first?.arrival, last?.departure),
      startsInDays: daysUntil(first?.arrival),
      travellers: t.countOfTravellers,
      isMine: true,
      legs: t.legList.map(toLeg),
    };
  });
}

/** Other members' upcoming trip stops in the viewer's place (rox's "visitors" widget). */
export type LegOption = 'LOOKING_FOR_HOSTS' | 'MEET_LOCALS' | 'PRIVATE';
export interface NewLeg {
  geonameId: number;
  arrival: string; // YYYY-MM-DD
  departure: string;
  options: LegOption[];
}

export async function addTrip(trip: {
  summary: string;
  description: string;
  countOfTravellers: number;
  invitationRadius: number;
  legs: NewLeg[];
}): Promise<number> {
  const data = await gql<{ addMyTrip: { id: number } }>(`mutation A($t: TripInput!) { addMyTrip(trip: $t) { id } }`, {
    t: {
      ...trip,
      legs: trip.legs.map((l) => ({ ...l, arrival: `${l.arrival}T00:00:00Z`, departure: `${l.departure}T00:00:00Z` })),
    },
  });
  return data.addMyTrip.id;
}

export async function removeTrip(tripId: number): Promise<void> {
  await gql(`mutation R($id: Int!) { removeMyTrip(tripId: $id) }`, { id: tripId });
}

export async function hideLeg(legId: number): Promise<void> {
  await gql(`mutation H($id: Int!) { hideTripLeg(legId: $id) }`, { id: legId });
}

export async function fetchVisitors(myId: number, locationId: number | null): Promise<Trip[]> {
  if (locationId == null) return [];
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const data = await gql<{
    legList: (ApiLeg & {
      trip: { id: number; summary: string; countOfTravellers: number; deleted: string | null; creator: { id: number; username: string; avatarUrl: string | null } | null } | null;
    })[];
  }>(
    `query Visitors($loc: Int!, $today: DateTime!) {
      legList(
        where: { locationId: { equals: $loc }, arrival: { gte: $today }, removed: { isNull: true } }
        orderBy: [{ field: arrival }, { field: id }]
        take: 50
      ) { ${LEG_FIELDS} trip { id summary countOfTravellers deleted creator { id username avatarUrl(size: 96) } } }
    }`,
    { loc: locationId, today: today.toISOString() }
  );
  return data.legList
    .filter((l) => l.trip && !l.trip.deleted && l.trip.creator && l.trip.creator.id !== myId)
    .map((l) => ({
      id: l.id,
      title: l.trip!.summary,
      dateRange: dateRange(l.arrival, l.departure),
      startsInDays: daysUntil(l.arrival),
      travellers: l.trip!.countOfTravellers,
      isMine: false,
      travelerName: l.trip!.creator!.username,
      travelerAvatarUrl: l.trip!.creator!.avatarUrl ?? undefined,
      legs: [toLeg(l)],
    }));
}

// ---------------------------------------------------------------- messages

interface ApiConversation {
  id: number;
  messageCount: number;
  unreadCount: number;
  isHostingRequest: boolean;
  iAskedForHosting: boolean;
  hostingRequest: { arrival: string; departure: string | null; numberOfTravellers: number; flexible: number | null; status: number } | null;
  otherMember: {
    username: string;
    name: string | null;
    addressList: { location: { name: string | null; countryLocation: { name: string | null } | null } | null }[];
    commentListByToMember: { id: number }[];
    avatarUrl: string | null;
  } | null;
  lastMessage: { created: string };
}

const CONVERSATION_FIELDS = `
  id messageCount unreadCount isHostingRequest iAskedForHosting
  hostingRequest { arrival departure numberOfTravellers flexible status }
  otherMember {
    username name avatarUrl(size: 96)
    addressList(take: 1) { location { name countryLocation { name } } }
    commentListByToMember(where: { quality: { equals: "positive" } }, take: 100) { id }
  }
  lastMessage { created }
`;

function toConversation(c: ApiConversation): Conversation {
  const other = c.otherMember;
  const username = other?.username ?? 'former-member';
  const name = other?.name?.trim() || username;
  const location = other?.addressList[0]?.location;
  const request = c.hostingRequest;
  return {
    id: c.id,
    isRequest: c.isHostingRequest,
    direction: c.iAskedForHosting ? 'outgoing' : 'incoming',
    otherUsername: username,
    otherName: name,
    otherInitials: initialsOf(name),
    otherColor: colorFor(username),
    otherAvatarUrl: other?.avatarUrl ?? undefined,
    otherCity: [location?.name, location?.countryLocation?.name].filter(Boolean).join(', '),
    dates: request ? dateRange(request.arrival, request.departure) : undefined,
    guests: request?.numberOfTravellers,
    flexible: request ? !!request.flexible : undefined,
    status: request ? REQUEST_STATUS[request.status] ?? 'pending' : undefined,
    unread: c.unreadCount > 0,
    time: timeAgo(c.lastMessage.created),
    positiveRefs: other?.commentListByToMember.length ?? 0,
    messages: [],
  };
}

export async function fetchConversations(take = 50): Promise<Conversation[]> {
  const data = await gql<{ myConversations: ApiConversation[] }>(
    `query Inbox($take: Int!) { myConversations(take: $take) { ${CONVERSATION_FIELDS} } }`,
    { take }
  );
  return data.myConversations.map(toConversation);
}

export async function fetchConversation(conversationId: number): Promise<Conversation | null> {
  const data = await gql<{ conversation: ApiConversation | null }>(
    `query C($id: Int!) { conversation(messageId: $id) { ${CONVERSATION_FIELDS} } }`,
    { id: conversationId }
  );
  return data.conversation ? toConversation(data.conversation) : null;
}

export async function fetchConversationMessages(conversationId: number, myId: number): Promise<ChatMessage[]> {
  const data = await gql<{
    conversation: {
      messages: { id: number; senderId: number; requestId: number | null; created: string; message: string; sender: { username: string; name: string | null } | null }[];
    } | null;
  }>(
    `query Thread($id: Int!) { conversation(messageId: $id) { messages { id senderId requestId created message sender { username name } } } }`,
    { id: conversationId }
  );
  return (data.conversation?.messages ?? []).map((m) => ({
    id: m.id,
    senderName: m.senderId === myId ? 'You' : m.sender?.name?.trim() || m.sender?.username || 'Former member',
    isMine: m.senderId === myId,
    // Answers to a request may come without text. rox keeps one request row per conversation,
    // so which status an old answer set isn't recorded.
    body: htmlToText(m.message) || (m.requestId != null ? 'Updated the hosting request' : ''),
    time: timeAgo(m.created),
  }));
}

export async function markConversationRead(conversationId: number): Promise<void> {
  await gql(`mutation R($id: Int!) { markConversationRead(messageId: $id) }`, { id: conversationId });
}

export async function replyToConversation(conversationId: number, body: string): Promise<void> {
  await gql(`mutation Reply($id: Int!, $b: String!) { replyToConversation(messageId: $id, body: $b) { id } }`, {
    id: conversationId,
    b: body,
  });
}

const ACTIONS: Partial<Record<RequestStatus, string>> = {
  accepted: 'ACCEPT',
  tentative: 'TENTATIVE',
  declined: 'DECLINE',
  cancelled: 'CANCEL',
};

export async function respondToHostingRequest(conversationId: number, status: RequestStatus, body?: string): Promise<void> {
  const action = ACTIONS[status];
  if (!action) throw new GraphqlError('A request can only be accepted, answered maybe, declined or cancelled.');
  await gql(
    `mutation Respond($id: Int!, $a: HostingRequestAction!, $b: String) { respondToHostingRequest(messageId: $id, action: $a, body: $b) { id } }`,
    { id: conversationId, a: action, b: body ?? null }
  );
}

/** Returns the id of the new conversation. Dates are YYYY-MM-DD. */
export async function sendHostingRequest(params: {
  hostId: number;
  arrival: string;
  departure: string;
  guests: number;
  flexible: boolean;
  message: string;
}): Promise<number> {
  const data = await gql<{ sendHostingRequest: { id: number } }>(
    `mutation Request($host: Int!, $a: DateTime!, $d: DateTime, $n: Int!, $f: Boolean, $s: String!, $b: String!) {
      sendHostingRequest(hostId: $host, arrival: $a, departure: $d, numberOfTravellers: $n, flexible: $f, subject: $s, body: $b) { id }
    }`,
    {
      host: params.hostId,
      a: `${params.arrival}T00:00:00Z`,
      d: params.departure ? `${params.departure}T00:00:00Z` : null,
      n: params.guests,
      f: params.flexible,
      s: `Hosting request ${dateRange(params.arrival, params.departure)}`,
      b: params.message,
    }
  );
  return data.sendHostingRequest.id;
}

// ---------------------------------------------------------------- activities

const ACCENTS = ['#F37000', '#0EA5E9', '#10B981', '#8B5CF6', '#EC4899'];

export async function fetchActivities(myId: number): Promise<ActivityEvent[]> {
  const data = await gql<{
    activityList: {
      id: number;
      title: string;
      description: string;
      starts: string;
      online: number | null;
      address: string | null;
      location: { name: string | null } | null;
      activityAttendeeList: { attendeeId: number; status: number }[];
    }[];
  }>(
    `query Activities($now: DateTime!) {
      activityList(where: { status: { equals: 0 }, ends: { gte: $now } }, orderBy: [{ field: starts }, { field: id }], take: 30) {
        id title description starts online address location { name }
        activityAttendeeList(take: 100) { attendeeId status }
      }
    }`,
    { now: new Date().toISOString() }
  );
  return data.activityList.map((a, i) => {
    const starts = new Date(a.starts);
    const going = a.activityAttendeeList.filter((x) => x.status === 1);
    return {
      id: a.id,
      month: MONTHS[starts.getUTCMonth()].toUpperCase(),
      day: String(starts.getUTCDate()),
      title: a.title,
      city: a.online ? 'Online' : a.location?.name ?? '',
      timeLabel: `${String(starts.getUTCHours()).padStart(2, '0')}:${String(starts.getUTCMinutes()).padStart(2, '0')}`,
      goingCount: going.length,
      isGoing: going.some((x) => x.attendeeId === myId),
      accent: ACCENTS[i % ACCENTS.length],
      description: htmlToText(a.description),
    };
  });
}

export async function setActivityGoing(activityId: number, going: boolean): Promise<void> {
  if (going) {
    await gql(`mutation Go($id: Int!) { answerActivity(activityId: $id, answer: GOING) { id } }`, { id: activityId });
  } else {
    await gql(`mutation Leave($id: Int!) { leaveActivity(activityId: $id) }`, { id: activityId });
  }
}

// ---------------------------------------------------------------- community

export async function fetchThreads(): Promise<ForumThread[]> {
  const data = await gql<{
    forumThreadList: {
      id: number;
      title: string;
      replies: number;
      shortCodeId: string | null;
      group: { name: string } | null;
      firstPostid: { writer: { username: string } | null } | null;
      lastPostid: { createTime: string } | null;
    }[];
  }>(
    `{
      forumThreadList(where: { threadDeleted: { equals: "NotDeleted" } }, orderBy: [{ field: id, direction: DESC }], take: 20) {
        id title replies shortCodeId group { name }
        firstPostid { writer { username } }
        lastPostid { createTime }
      }
    }`
  );
  return data.forumThreadList.map((t) => ({
    id: t.id,
    groupName: t.group?.name ?? 'Agora',
    title: t.title,
    author: t.firstPostid?.writer?.username ?? '',
    replies: t.replies,
    timeAgo: timeAgo(t.lastPostid?.createTime),
    language: (t.shortCodeId ?? 'en').toUpperCase(),
  }));
}

export async function fetchThreadPosts(threadId: number): Promise<ForumPost[]> {
  const data = await gql<{
    forumPostList: {
      id: number;
      message: string;
      createTime: string;
      idWriter: number | null;
      ownerCanStillEdit: string;
      writer: { username: string; name: string | null; avatarUrl: string | null } | null;
    }[];
  }>(
    `query P($t: Int!) {
      forumPostList(where: { threadidId: { equals: $t } }, orderBy: [{ field: createTime }], take: 100) {
        id message createTime idWriter ownerCanStillEdit writer { username name avatarUrl(size: 64) }
      }
    }`,
    { t: threadId }
  );
  return data.forumPostList.map((p) => {
    const username = p.writer?.username ?? 'Former member';
    return {
      id: p.id,
      author: username,
      initials: initialsOf(p.writer?.name?.trim() || username),
      color: colorFor(username),
      avatarUrl: p.writer?.avatarUrl ?? undefined,
      body: htmlToText(p.message),
      time: timeAgo(p.createTime),
      writerId: p.idWriter,
      editable: p.ownerCanStillEdit === 'Yes',
    };
  });
}

export async function replyToThread(threadId: number, text: string): Promise<void> {
  await gql(`mutation R($t: Int!, $x: String!) { replyToForumThread(threadId: $t, text: $x) { id } }`, { t: threadId, x: text });
}

/** Starts a thread in a group's forum, or the agora without a group. Returns its id. */
export async function startThread(title: string, text: string, groupId?: number): Promise<number> {
  const data = await gql<{ startForumThread: { id: number } }>(
    `mutation S($g: Int, $t: String!, $x: String!) { startForumThread(groupId: $g, title: $t, text: $x) { id } }`,
    { g: groupId ?? null, t: title, x: text }
  );
  return data.startForumThread.id;
}

/** Changes the text of one's own post (the server checks the author may still edit it). */
export async function editForumPost(postId: number, text: string): Promise<void> {
  await gql(`mutation E($p: Int!, $x: String!) { editForumPost(postId: $p, text: $x) { id } }`, { p: postId, x: text });
}

export async function markThreadRead(threadId: number): Promise<void> {
  await gql(`mutation M($t: Int!) { markForumThreadRead(threadId: $t) }`, { t: threadId });
}

export async function fetchGroups(myId: number): Promise<CommunityGroup[]> {
  const data = await gql<{
    groupList: { id: number; name: string; groupMembershipList: { memberId: number }[] }[];
    mine: { groupId: number; status: string }[];
  }>(
    `query Groups($me: Int!) {
      groupList(where: { approved: { equals: 1 } }, orderBy: [{ field: name }], take: 50) {
        id name groupMembershipList(where: { status: { equals: "In" } }, take: 100) { memberId }
      }
      mine: groupMembershipList(where: { memberId: { equals: $me } }, take: 100) { groupId status }
    }`,
    { me: myId }
  );
  const joined = new Set(data.mine.filter((m) => m.status === 'In' || m.status === 'WantToBeIn').map((m) => m.groupId));
  return data.groupList.map((g) => {
    const count = g.groupMembershipList.length;
    return {
      id: g.id,
      name: g.name,
      members: `${count >= 100 ? '100+' : count} member${count === 1 ? '' : 's'}`,
      joined: joined.has(g.id),
    };
  });
}

export async function setGroupJoined(groupId: number, joined: boolean): Promise<void> {
  if (joined) {
    await gql(`mutation Join($id: Int!) { joinGroup(groupId: $id) { id } }`, { id: groupId });
  } else {
    await gql(`mutation Leave($id: Int!) { leaveGroup(groupId: $id) }`, { id: groupId });
  }
}

// ---------------------------------------------------------------- search

export async function searchMembersLive(term: string): Promise<string[]> {
  const q = term.trim();
  if (q.length < 2) return [];
  try {
    const data = await gql<{ memberList: { username: string }[] }>(
      `query S($q: String!) { memberList(where: { username: { startsWith: $q } }, orderBy: [{ field: username }], take: 8) { username } }`,
      { q }
    );
    return data.memberList.map((m) => m.username);
  } catch {
    return [];
  }
}

/** Places by name. The database keeps coordinates in a column the API can't read, so they're 0. */
export async function searchLocationsLive(term: string): Promise<LocationSuggestion[]> {
  const q = term.trim();
  if (q.length < 2) return [];
  try {
    const data = await gql<{
      locationList: { geonameId: number; name: string | null; countryId: string | null; countryLocation: { name: string | null } | null }[];
    }>(
      `query L($q: String!) {
        locationList(where: { name: { startsWith: $q }, featureClass: { equals: "P" } }, orderBy: [{ field: population, direction: DESC }], take: 8) {
          geonameId name countryId countryLocation { name }
        }
      }`,
      { q }
    );
    return data.locationList.map((l) => ({
      id: l.geonameId,
      name: [l.name, l.countryLocation?.name].filter(Boolean).join(', '),
      latitude: 0,
      longitude: 0,
      countryCode: l.countryId ?? '',
    }));
  } catch {
    return [];
  }
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : 'Something went wrong.';
}
