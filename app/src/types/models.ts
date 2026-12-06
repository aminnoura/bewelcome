export type HostingStatus = 'yes' | 'maybe' | 'no';
export type RequestStatus = 'pending' | 'accepted' | 'tentative' | 'declined' | 'cancelled';

export type ScreenKey =
  | 'auth'
  | 'home'
  | 'explore'
  | 'profile'
  | 'request'
  | 'messages'
  | 'trips'
  | 'activities'
  | 'community'
  | 'thread'
  | 'newThread'
  | 'newTrip'
  | 'editProfile'
  | 'settings';

export interface Member {
  id: number;
  username: string;
  name: string;
  initials: string;
  avatarColor: string;
  avatarUrl?: string;
  city: string;
  country: string;
  area: string;
  accommodation: HostingStatus;
  maxGuests: number;
  positiveComments: number;
  languages: string[];
  memberSince: string;
  lastActive: string;
  aboutMe: string;
  sleeping: string;
  maxStay: string;
  houseRules: string;
  latitude: number;
  longitude: number;
  comments: TrustComment[];
}

export interface TrustComment {
  id: number;
  fromName: string;
  fromInitials: string;
  fromColor: string;
  relation: string;
  quality: 'Positive' | 'Neutral' | 'Negative';
  text: string;
  date: string;
}

export interface TripLeg {
  id: number;
  city: string;
  country: string;
  dates: string;
  status: 'confirmed' | 'need_host' | 'meetup' | 'planned';
  detail: string;
  hostsAvailable?: number;
  hostUsername?: string;
}

export interface Trip {
  id: number;
  title: string;
  dateRange: string;
  startsInDays: number;
  travellers: number;
  isMine: boolean;
  travelerName?: string;
  travelerAvatarUrl?: string;
  legs: TripLeg[];
}

export interface ChatMessage {
  id: number;
  senderName: string;
  isMine: boolean;
  body: string;
  time: string;
}

export interface Conversation {
  id: number;
  isRequest: boolean;
  direction: 'incoming' | 'outgoing';
  otherUsername: string;
  otherName: string;
  otherInitials: string;
  otherColor: string;
  otherAvatarUrl?: string;
  otherCity: string;
  dates?: string;
  guests?: number;
  flexible?: boolean;
  status?: RequestStatus;
  unread: boolean;
  time: string;
  positiveRefs: number;
  messages: ChatMessage[];
}

export interface ActivityEvent {
  id: number;
  month: string;
  day: string;
  title: string;
  city: string;
  timeLabel: string;
  goingCount: number;
  isGoing: boolean;
  accent: string;
  description: string;
}

export interface ForumThread {
  id: number;
  groupName: string;
  title: string;
  author: string;
  replies: number;
  timeAgo: string;
  language: string;
}

export interface ForumPost {
  id: number;
  author: string;
  initials: string;
  color: string;
  avatarUrl?: string;
  body: string;
  time: string;
  writerId: number | null;
  /** The author may still change it (until it is locked, 30 minutes after a reply). */
  editable: boolean;
}

export interface CommunityGroup {
  id: number;
  name: string;
  members: string;
  joined: boolean;
}

export interface LocationSuggestion {
  id: number;
  name: string;
  latitude: number;
  longitude: number;
  countryCode: string;
}
