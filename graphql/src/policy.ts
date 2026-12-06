/**
 * Who may see what. Every table of the rox database gets a GraphQL type unless it is
 * "hidden" here; this file is the single place that narrows that down.
 *
 * Model and field names are Prisma's (= the database's) names, not the GraphQL names.
 *
 * Rules for a member who is not an admin:
 * - access "hidden": no GraphQL type at all (secrets, framework tables).
 * - access "admin": root queries refuse; relations to it resolve to null / [].
 * - access "member" (the default): readable, narrowed by `scope` when given.
 * - hiddenFields: never in the schema, for anyone.
 * - privateFields: null unless `owner(row)` holds (admins only when there is no `owner`);
 *   only admins may filter or sort on them.
 * Admins (the "Admin" right) read every non-hidden row and field, and are the only ones
 * with the generic create/update/delete mutations.
 */
import type { Viewer } from "./auth/viewer.ts";
import { VISIBLE_MEMBER_STATUSES } from "./auth/memberStatus.ts";
import { groupScope, postScope, threadScope } from "./auth/forumAccess.ts";
import { tripScope } from "./member/trips.ts";
import { galleryScope } from "./member/gallery.ts";

export type Row = Record<string, unknown>;
export type Where = Record<string, unknown>;

export interface ModelPolicy {
  access?: "hidden" | "admin" | "member";
  /** Rows a member may read (Prisma where). Applied at every entry point: roots and relations. */
  scope?: (viewer: Viewer) => Where;
  hiddenFields?: string[];
  privateFields?: string[];
  owner?: (row: Row, viewer: Viewer) => boolean;
}

const mine = (column: string) => (v: Viewer): Where => ({ [column]: v.id });
const mineAny = (...columns: string[]) => (v: Viewer): Where => ({ OR: columns.map((c) => ({ [c]: v.id })) });
const ownedBy = (column: string) => (row: Row, v: Viewer) => row[column] === v.id;

export const policies: Record<string, ModelPolicy> = {
  // ---- never exposed: credentials, sessions, framework bookkeeping
  sessions: { access: "hidden" },
  rememberme_token: { access: "hidden" },
  passwordreset: { access: "hidden" },
  browser_push_subscription: { access: "hidden" },
  api_push_device: { access: "hidden" },
  api_nearby_presence: { access: "hidden" },
  api_room: { access: "hidden" },
  api_room_member: { access: "hidden" },
  api_room_request: { access: "hidden" },
  api_room_message: { access: "hidden" },
  doctrine_migration_versions: { access: "hidden" },

  // ---- volunteers only: logs, moderation, mailing queues, money, configuration
  log: { access: "admin" },
  logs: { access: "admin" },
  params: { access: "admin" },
  moderator_report: { access: "admin" },
  reports_to_moderators: { access: "admin" },
  comment_report: { access: "admin" },
  community_news_comment_report: { access: "admin" },
  broadcast: { access: "admin" },
  broadcastmessages: { access: "admin", hiddenFields: ["unsubscribe_key"] },
  broadcast_statistics: { access: "admin" },
  newsletter_recipient: { access: "admin", hiddenFields: ["unsubscribe_key"] },
  browser_push_notification: { access: "admin" },
  browser_push_notification_delivery: { access: "admin" },
  posts_notificationqueue: { access: "admin" },
  forum_post_notification: { access: "admin" },
  member_activity_notification_sent: { access: "admin" },
  member_leg_notification_sent: { access: "admin" },
  feedback: { access: "admin" },
  donation: { access: "admin" },
  donations: { access: "admin" },
  flagsmembers: { access: "admin" },
  privilegescopes: { access: "admin" },
  polls_contributions: { access: "admin" },
  polls_record_of_choices: { access: "admin" },
  login_messages_acknowledged: { access: "admin" },

  // ---- members: own rows only
  member: {
    scope: (v) => ({ OR: [{ id: v.id }, { Status: { in: [...VISIBLE_MEMBER_STATUSES] } }] }),
    hiddenFields: ["PassWord", "RegistrationKey"],
    privateFields: ["Email", "NewEmail", "BirthDate"],
    owner: ownedBy("id"),
  },
  address: {
    privateFields: ["StreetName", "HouseNumber", "Zip"],
    owner: ownedBy("member_id"),
  },
  message: {
    scope: mineAny("sender_id", "receiver_id"),
    hiddenFields: ["spam_info", "checker_comment"],
  },
  messages: { access: "admin" },
  request: {
    // Hosting requests travel inside messages.
    scope: (v) => ({ message: { some: { OR: [{ sender_id: v.id }, { receiver_id: v.id }] } } }),
  },
  mycontacts: { scope: mine("IdMember") }, // profile notes
  note_category: { access: "admin" },
  memberspreferences: { scope: mine("IdMember") },
  members_threads_subscribed: { scope: mine("IdSubscriber"), hiddenFields: ["UnSubscribeKey"] },
  member_leg_hidden: { scope: mine("member_id") },
  profilesvisits: { scope: mineAny("IdMember", "IdVisitor") },
  friend: { scope: mineAny("left_id", "right_id", "requester_id") },
  poll_vote: { scope: mine("member_id") },
  poll_vote_choice: { scope: (v) => ({ poll_vote: { member_id: v.id } }) },
  comment: { scope: (v) => ({ OR: [{ show_to_other_members: 1 }, { from_member_id: v.id }, { to_member_id: v.id }] }) },
  comments: { scope: (v) => ({ OR: [{ DisplayInPublic: 1 }, { IdFromMember: v.id }, { IdToMember: v.id }] }) },
  // forum: deleted, moderator-only and group-only posts as rox's ForumVoter (src/auth/forumAccess.ts)
  forum_thread: { scope: threadScope },
  forum_post: { scope: postScope },
  forum_thread_translation: { scope: (v) => ({ forum_thread: threadScope(v) }) },
  forum_post_translation: { scope: (v) => ({ forum_post: postScope(v) }) },
  // trips: rox's TRIP_VIEW (not removed; the creator's own, or not over and not all private)
  trip: { scope: tripScope },
  leg: { scope: (v) => ({ removed: null, trip: tripScope(v) }) },
  trips: { scope: (v) => ({ OR: [{ deleted: null }, { created_by: v.id }] }) },
  // galleries: rox's MEMBER_VIEW of the owner; the file name only through GalleryItems.url
  group: { scope: groupScope },
  gallery: { scope: galleryScope },
  gallery_items: { scope: galleryScope, hiddenFields: ["file"] },
  gallery_items_to_gallery: { scope: (v) => ({ gallery_items: galleryScope(v) }) },
  gallery_comments: { scope: (v) => ({ gallery_items: galleryScope(v) }) },

  // ---- internal addresses: admins only (privateFields without an owner)
  feedbackcategories: { privateFields: ["EmailToNotify"] },
};

export function policyFor(model: string): ModelPolicy {
  return policies[model] ?? {};
}
