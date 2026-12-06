# BeWelcome GraphQL API

A standalone GraphQL server for the **rox (BeWelcome) MariaDB database**. It is independent of
the Symfony backend: it shares the database (and rox's data folder for profile pictures). Of the
schema, it only adds one table of its own, `api_push_device` (see [Its own table](#its-own-table)).

- **Stack:** Node.js, TypeScript, [GraphQL Yoga](https://the-guild.dev/graphql/yoga-server), Prisma 7 with the MariaDB driver adapter.
- **Schema:** generated from the database. Every table becomes a GraphQL type with queries, filters, sorting, pagination and relations; [schema.graphql](schema.graphql) is the full SDL.
- **Auth:** `login` mutation → JWT bearer token, checked against the members' rox passwords.

## Run it

Needs Node 20.19+, 22.12+ or 24+ (see `.nvmrc`), and the rox database. Locally that's the
`backend/` docker compose stack, with the MariaDB port published on `127.0.0.1:3307` (see
`backend/docker-compose.override.yml`).

```bash
cd graphql
cp .env.example .env        # set DATABASE_URL and JWT_SECRET (openssl rand -base64 48)
npm install                 # also runs `prisma generate`
npm run dev                 # http://localhost:4000/graphql (GraphiQL in development)
```

Production: `npm run build && NODE_ENV=production npm start`, or `docker build -t bewelcome-graphql .`
In production, introspection and GraphiQL are off unless `GRAPHQL_INTROSPECTION=true`.

| Script | What it does |
| --- | --- |
| `npm run dev` | Server with reload |
| `npm test` | Unit tests |
| `npm run test:db` | Unit tests plus end-to-end tests against the seeded dev database (`bwadmin`, `member-3`; password `password`) |
| `npm run db:pull` | Re-introspects the database after a rox migration and regenerates the client |
| `npm run schema:print` | Rewrites `schema.graphql` |
| `npm run typecheck` | TypeScript check |
| `npm run db:migrate` | Creates this service's own table ([sql/](sql/)); run once per database |
| `npm run jobs -- <job>` | Runs a scheduled job once (see [Scheduled jobs](#scheduled-jobs)) |

## Authentication

```graphql
mutation {
  login(username: "member-3", password: "password") {   # username or email address
    token
    expiresAt
    viewer { id username rights isAdmin }
  }
}
```

Send the token as `Authorization: Bearer <token>`. Every query except `login`, `me` and the
sign-up and password-reset mutations below needs it.
Login follows rox's rules:

- **Passwords:** bcrypt, argon2 and the legacy `*SHA1(SHA1())` hashes are all accepted.
- **Account status:** same checks as `UserChecker`. Banned, suspended, closed and unconfirmed accounts are refused.
- **Throttling:** same limits as rox. At most 10 attempts per member per 15 minutes, and `RATE_LIMIT_LOGIN_IP` per address per minute. The limits are kept in memory, so they are per instance.

A token stops working when:

- it expires (`JWT_TTL`, default 30 days),
- the member's password changes,
- or the member can no longer log in (banned, suspended, and so on).

## Accounts

The sign-up runs in rox's two steps, and passwords are stored as rox stores them (bcrypt, cost 13,
`$2y$`), so members can log in on either side ([src/member/account.ts](src/member/account.ts)).

| Operation | Rules |
| --- | --- |
| `signup(username, email, password, locale, acceptTerms)` | rox's username rule (4–20 characters, starting with a letter, no `retired_`), a password of 8+ characters, `RATE_LIMIT_SIGNUP_IP` sign-ups per address and hour. A taken username or address gets one message for both. Creates the member as `MailToConfirm` with a registration key, joins the BeWelcome group, adds bwadmin's welcome message and mails the confirmation link. Returns a token |
| `confirmEmail(key)` | The key from the mail: `MailConfirmed`, or `Active` once the setup is done |
| `resendConfirmationEmail` | At most 3 times an hour |
| `completeSignup(details)` | Name, birth date (18+), gender, mother tongues, home place (`geonameId`), hosting, newsletter and notification choices. `Active` with a confirmed address, otherwise `Activated` |
| `requestPasswordReset(usernameOrEmail)` | Mails a reset link. Always answers `true`, so it doesn't reveal who is a member. One mail per member an hour, as in rox; a new mail replaces the link sent before |
| `resetPassword(username, token, password)` | The token from the link, valid for 2 days and used once. Returns a token |
| `changePassword(currentPassword, newPassword)` | Every other token of the member stops working; use the returned one |
| `requestEmailChange(email, password)` | With the current password, an address no member uses (as `Email` or `NewEmail`), and not before the sign-up address is confirmed. The new address waits in `NewEmail` and gets a mail with a key (`newemail`) |
| `confirmEmailChange(key)` | The key from that mail makes the new address the member's. Returns it |
| `deleteMyAccount(password, feedback, removeDataNow)` | rox's profile deletion: status `AskToLeave`, which ends logins, and the app's push devices go. Feedback is mailed to `MAILER_ACCOUNT_FEEDBACK_ADDRESS`. The private data goes with the data-retention job a year after the last activity, or on its next run with `removeDataNow` |
| `uploadAvatar(file)`, `removeAvatar` | The profile picture, as a [GraphQL multipart upload](https://github.com/jaydenseric/graphql-multipart-request-spec) (JPEG, PNG, WebP, …; at most 10 MB). Stored where rox stores it, so the website shows it too |
| `uploadGalleryPicture(file, albumId, title, description)` | A picture for the viewer's gallery (JPEG, PNG or GIF, as rox accepts; at most 10 MB), kept where and as rox keeps it (`<data>/gallery/member<id>/`), so the website shows it too |
| `updateGalleryPicture(id, …)`, `moveGalleryPictures(ids, albumId)`, `deleteGalleryPictures(ids)` | Title, description and album of one's pictures; deleting removes the files with their smaller copies |
| `createGalleryAlbum(title)`, `renameGalleryAlbum(id, title)`, `deleteGalleryAlbum(id)` | Albums; deleting one keeps its pictures |
| `GalleryItems.url(size)` | A signed link to a picture: `ORIGINAL`, or rox's `THUMBNAIL` (100, square), `SMALL` (240), `MEDIUM` (500), `LARGE` (1600), made on first use. Pictures of members who left aren't served. Read the pictures with `galleryItemsList` / `galleryList` |
| `Member.avatarUrl(size)` | A link to a member's picture (`null` without one), signed and valid for one to two weeks, so `<img>` tags load it without the token. Served by this server at `/avatars/<id>/<size>`, square JPEG thumbnails in rox's sizes (24–800) |

Reset links lead to rox's `/resetpassword/{username}/{token}` page unless `PASSWORD_RESET_URL`
(with `{username}` and `{token}`) sends members to an app.

## Querying

Each table `forum_post` gets a type `ForumPost` with these root fields:

```graphql
forumPost(id: Int!): ForumPost                      # by primary key (all key columns if composite)
forumPostList(where, orderBy, take, skip): [ForumPost!]!
forumPostCount(where): Int!
```

Some examples:

```graphql
{
  me { member { username email addressList { location { name countryLocation { name } } } } }

  messageList(
    where: { firstRead: { isNull: true } }
    orderBy: [{ field: created, direction: DESC }]
    take: 20
  ) {
    id message created
    sender { username }
    subject { subject }
    replies: messageListByParent { id }
  }

  memberList(where: { OR: [{ username: { startsWith: "member" } }, { maxGuests: { gte: 2 } }] }) {
    username
    tripList(where: { deleted: { isNull: true } }) { summary legList { arrival location { name } } }
  }
}
```

- **Filters:** `equals`, `not`, `in`, `notIn`, `lt`, `lte`, `gt` and `gte`, plus `contains`, `startsWith` and `endsWith` on strings. Use `isNull` for NULL checks, and `AND`, `OR` and `NOT` to combine them.
- **Paging:** `take` defaults to 20 and can be at most 100. Results are always ordered, falling back to the primary key, so `skip` pages are stable.
- **Depth:** queries may nest at most 10 levels.
- **Scalars:** `DateTime` is ISO 8601. `Decimal`, `BigInt` and `Bytes` are strings; `Bytes` is base64.

### Naming

The raw column and table names are converted like this:

| Database | GraphQL |
| --- | --- |
| table `forum_post` | type `ForumPost`, fields `forumPost` / `forumPostList` / `forumPostCount` |
| column `IdMember`, `Username` | `idMember`, `username` |
| FK `receiver_id` | relation `receiver`, plus scalar `receiverId` |
| FK without `_id`, such as `address.location` | relation `location`, plus scalar `locationId` |
| back relations | `<type>List`, or `<type>ListBy<Fk>` when several FKs point to the same table (`messageListBySender`, `messageListByReceiver`) |

Each field's description gives its database column.

## Who sees what

All rules live in [src/policy.ts](src/policy.ts). They apply at every entry point, including
relations and counts. For example, `member { messageListBySender }` only returns messages that
the viewer sent or received.

| Rule | Tables / fields |
| --- | --- |
| Not exposed at all | `sessions`, `rememberme_token`, `passwordreset`, `browser_push_subscription`, `doctrine_migration_versions`; columns `member.PassWord`, `member.RegistrationKey`, unsubscribe keys, `message.spam_info`/`checker_comment` |
| Admins only | logs, moderation reports, newsletter/broadcast queues, notification queues, donations, feedback, flags, privileges, poll contact data, `params`, legacy `messages` |
| Own rows only | messages (sender/receiver), hosting requests (via their messages), profile notes (`mycontacts`), preferences, forum subscriptions, profile visits, friendships, poll votes, hidden legs |
| Partly visible | members: only active statuses (and yourself); comments: public ones or your own; trips and legs: not removed, and yours or not over and not all private; forum threads and posts: not deleted or moderator-only, group-only ones and members-only group forums for the group's members (moderators see all) |
| Owner/admin fields | `member.Email`/`NewEmail`/`BirthDate`, `address.StreetName`/`HouseNumber`/`Zip`. Others get `null`, and only admins can filter or sort on them |

## Member actions

These are what the app does as the logged-in member. Each one checks its own rules and writes
the same rows rox writes (logic in [src/member/](src/member/)):

| Operation | Rules |
| --- | --- |
| `myConversations(take, skip, unreadOnly)`, `conversation(messageId)`, `myUnreadMessageCount` | The inbox, grouped by subject as rox does it. Only the Normal folder, without messages the viewer deleted. A conversation's `id` is its first message's id, so it stays the same as replies come in |
| `sendMessage(toMemberId, subject, body)` | Active members only; not to yourself; only to visible members |
| `replyToConversation(messageId, body)` | Participants only. The reply points at the latest message and keeps the subject and initiator |
| `markConversationRead(messageId)` | Sets `first_read` on the viewer's unread messages |
| `sendHostingRequest(hostId, arrival, departure, numberOfTravellers, flexible, subject, body)` | Not to members whose accommodation is "no"; arrival not in the past; 1–20 travellers |
| `respondToHostingRequest(messageId, action, body)` | The host sends `ACCEPT` / `TENTATIVE` / `DECLINE`; the guest sends `CANCEL`. Requests that are declined, cancelled or past their arrival date are closed |
| `answerActivity(activityId, answer, comment)`, `leaveActivity(activityId)` | Not for cancelled or finished activities; organizers can't leave |
| `joinGroup(groupId, reason)`, `leaveGroup(groupId)` | Public groups: joined straight away. NeedAcceptance groups: an application. Invitation-only groups and kicked members are refused. Group admins can't leave |
| `updateMyHosting(accommodation, maxGuests, hostingInterest, offers, restrictions)` | The viewer's own hosting settings. Offers and restrictions are stored as rox's comma-separated sets |
| `profileTexts(memberId, language)`, `profileLanguages(memberId)` | A visible member's profile texts (about me, interests, travel, hosting texts) in one language, and the languages written |
| `updateMyProfileTexts(language, texts)`, `deleteMyProfileLanguage(language)` | Plain text per field, kept per language in `member_translation` as rox does. An empty text removes the field; a new written language is added to the profile. English can't be removed |
| `writeComment(toMemberId, quality, relations, text, newExperience)` | One comment per member, not about yourself, no email addresses or phone numbers, and not the same text over and over (rox's checks). Writing again changes it. Negative comments go to the safety team and are locked |
| `startForumThread(groupId, title, text, …)`, `replyToForumThread(threadId, text, …)` | Active members without the "not allowed to post" flag; in a group forum only its members. Members-only groups post group-only. The thread's last post and reply count are kept, the author follows the thread, and notifications are queued in `forum_post_notification` for the `forum-notifications` job |
| `editForumPost(postId, text, locale, title)` | The author while the post is open (until 30 minutes after it got a reply, `forum-lock-edit`), or a forum moderator. In the post's own language it's an edit; in another, a translation kept in `forum_post_translation`. `title` changes the thread's title when it's the first post. A change counts as an edit (time, editor, count) and notifies the followers |
| `registerPushDevice(token, platform)`, `unregisterPushDevice(token)` | The app's Expo push token, to get pushes on this phone (see [Push notifications](#push-notifications)) |
| `setForumThreadSubscription(threadId, subscribed)`, `markForumThreadRead(threadId)` | Follow a thread; note a visit |
| `addMyTrip(trip)`, `updateMyTrip(tripId, trip)`, `removeMyTrip(tripId)` | Summary, description, travellers, invitation radius and legs (place, dates, options; no overlaps). Only the creator changes a trip, until it is over. Removing sets `deleted` |
| `hideTripLeg(legId)` | Hides a visitor's leg from the viewer's list |

Message bodies are plain text and are stored as escaped HTML, as rox stores them. Members without a
positive comment have rox's new-member limits on new conversations and hosting requests
(`new_members_messages_per_hour` and the related settings, defaults 5 per hour and 10 per day).

The first message of a new conversation or hosting request goes through rox's blocked-word check
(e-mail addresses, "support", "verif" and the like, also when hidden with invisible or full-width
characters). A hit puts it in the Spam folder with status `ToCheck` for the checkers, as rox does,
and no notification goes out.

### Notification emails

The other member gets the same email rox sends, from the same sender, with the same subject and
in their language (texts from rox's `word` table; [src/mail/](src/mail/)):

| Action | Email |
| --- | --- |
| `sendMessage`, `replyToConversation` | "New message from …" to the receiver (`message`) |
| `writeComment` | "New profile comment" or "Profile comment updated" to the member (`comment.notification.*`) |
| `addMyTrip`, `updateMyTrip` | "… added a trip in your area" to hosts nearby who chose immediate trip notifications, once per leg (`trip.notification.new`) |
| `signup`, `resendConfirmationEmail`, `requestPasswordReset` | The confirmation link and key (`signup`, `resent`), the reset link (`reset.password`) |
| `sendHostingRequest` | "… would like to stay with you" to the host (`request`) |
| `respondToHostingRequest` by the host | `reply_from_host`, or `decline_from_host` when declining without a message. The subject gets "(accepted)", "(maybe)" or "(declined)" |
| `respondToHostingRequest` by the guest | `reply_from_guest`, "(cancelled)" when cancelling |
| `joinGroup` on a NeedAcceptance group | "… wants to join" to each group admin (`group/wantin`) |
| `startForumThread`, `replyToForumThread`, `editForumPost` | The post to the thread's followers and the group's members who want mail, from `forum@` or `group@`, sent by the `forum-notifications` job after 5 minutes. Mails of a thread carry `Message-ID`, `In-Reply-To` and `References`, so mail programs show them as one conversation (`notifications`). A new member's first agora mail says why it came, with a link that stops them without logging in: to rox's page, signed as rox signs it, with `ROX_APP_SECRET`; otherwise to this server (`/agora/notifications/off/<id>`) |
| Activities created on the website | Daily, weekly or monthly digests to members nearby who chose them (`activity.notification.digest`) |
| `addMyTrip` (hosts who chose a digest) | One mail a day, week or month about the new trips nearby, from the `trip-digests` job (`trip.notification.digest`) |
| `requestEmailChange`, `deleteMyAccount` | The key to the new address (`newemail`); the feedback to the account team (`profile.delete.feedback`) |

Mails go out after the database write. A failed mail is logged and doesn't fail the mutation.
Links in the mails point to the rox website (`SITE_URL`). The group mail links to the group's
member administration instead of rox's signed accept/decline links, which need rox's secret.

| Setting | Default | |
| --- | --- | --- |
| `SMTP_URL` | none | e.g. `smtp://127.0.0.1:1025` for the local MailPit. Without it, mails are only logged |
| `SITE_URL` | `https://www.bewelcome.org` (production), `http://localhost` | The rox website for links |
| `MAILER_MESSAGE_ADDRESS`, `MAILER_GROUP_ADDRESS`, … | as in rox | Sender addresses |

Locally, publish MailPit's SMTP port in `backend/docker-compose.override.yml` (`mailer` service,
`"127.0.0.1:1025:25"`) and read the mails at http://localhost:1080.

### Push notifications

New messages, hosting requests and forum posts in followed threads are pushed too, as rox pushes
them ([src/push/push.ts](src/push/push.ts)):

- **Browsers:** to the subscriptions members made on the website (`browser_push_subscription`),
  with rox's VAPID keys (`WEB_PUSH_VAPID_*`). The member's `PreferenceBrowserNotifications`
  decides, and every push is kept in `browser_push_notification` with a delivery per subscription.
  Subscriptions the browser dropped (404/410) are removed.
- **The app:** to the Expo push tokens it registered (`registerPushDevice`), through Expo's push
  service. Registering is the opt-in. Tokens of removed apps are dropped.

The text is rox's (`browser.notification.*` in the member's language), and the push carries the
rox page to open (`url`).

### Nearby people and chat rooms

Members near each other find each other and chat in rooms ([src/nearby/](src/nearby/),
[src/schema/nearbyFields.ts](src/schema/nearbyFields.ts)):

- **Position.** While the app's Nearby screen is open it sends the device's position every minute
  (`updateNearbyPresence`). It is rounded to ~100 m, counts for 15 minutes, and never leaves the
  server: clients only see distances. `visible` lists the member under `nearbyPeople`; any fresh
  position, visible or not, may open (`createRoom`) or ask to join (`requestToJoinRoom`) a room.
- **Rooms.** A room sits where its creator opened it; `nearbyRooms` shows who is in it. Any member
  of the room accepts or declines a request (`respondToRoomJoinRequest`); a declined member can't
  ask that room again while it is open. A member is in one room at a time, and isn't listed under
  `nearbyPeople` while in one. Joining or opening a room withdraws the member's other requests; the
  last member out (`leaveRoom`) closes the room.
- **Chat.** `sendRoomMessage`; `myRoom` has the last 50 messages, `roomMessages(before, take)`
  pages back (oldest first in both).
- **Realtime** over SSE (`Accept: text/event-stream` on `/graphql`, the same bearer token):
  `roomEvents` (the viewer's room; ends when they leave or are taken out, or the room closes),
  `myEvents` (their requests accepted or declined, a room they asked closed), `nearbyChanged` (fetch
  the lists again). The events go through an in-process hub
  ([src/nearby/events.ts](src/nearby/events.ts)): **with more than one server instance, swap it for
  a shared one (Redis)**, or subscribers miss changes made on another instance.
- The `nearby-cleanup` job takes out room members whose app hasn't sent a position for 2 hours.

### Search index

New and edited forum posts and new messages go into rox's Manticore indexes (`forum_rt`,
`message_rt`) right away, as rox puts them ([src/search/manticore.ts](src/search/manticore.ts)).
Set `MANTICORE_URL` to Manticore's HTTP API (port 9308). Without it nothing is indexed; failures
are logged and never fail the action.

### Scheduled jobs

Work that rox's cron does for what this service writes ([src/jobs/](src/jobs/)):

| Job | When | What |
| --- | --- | --- |
| `forum-notifications` | every 5 minutes | Mails the queued forum notifications older than 5 minutes, and pushes to followers (rox's `send:notifications`) |
| `forum-lock-edit` | every 5 minutes | Ends the author's editing of posts older than 30 minutes that got a reply (`forum:lock:edit`) |
| `trip-digests daily\|weekly\|monthly` | daily at 03:00 UTC, Mondays, the 1st | The trip digests (`trips:notifications:send`) |
| `activity-digests daily\|weekly\|monthly` | the same | The digests of new activities nearby (`activities:notifications:send`) |
| `browser-push-retention` | daily at 03:00 UTC | Browser push records older than 7 days, and subscriptions not seen for a year (`browser-push:retention`) |
| `data-retention` | daily at 03:00 UTC | Removes the private data of members who left a year ago, or asked for it right away: the member becomes `retired_<id>`, and their profile, addresses, pictures, gallery, preferences, notes, trips and conversations with retired members go (`data:retention`) |
| `nearby-cleanup` | every 10 minutes | Takes room members whose position is 2 hours old out of their rooms, closes empty rooms, removes positions older than a day and the requests of closed rooms |

Run them from cron with `npm run jobs -- <job>` (`dist/jobs/cli.js` in production), or set
`RUN_JOBS=true` and the server runs them on that schedule. Each job holds a database lock while
it runs, so several servers and cron never run one twice at once. rox's own cron does the same
work for the website's writes; running both is safe, since a notification is sent once.

### Its own tables

`api_push_device` (the app's push tokens) and the nearby tables (`api_nearby_presence`,
`api_room`, `api_room_member`, `api_room_request`, `api_room_message`) are the tables this service
adds. Create them with `npm run db:migrate` ([sql/](sql/)); they're dropped with their members
(foreign keys, cascade). rox's Doctrine migrations don't know them: tell Doctrine to leave them alone with
`schema_filter: ~^(?!api_)~` under `doctrine.dbal` in rox's `config/packages/doctrine.yaml`, or
`doctrine:migrations:diff` will suggest dropping them.

### Settings

| Setting | Default | |
| --- | --- | --- |
| `PUBLIC_URL` | `http://localhost:<PORT>` | This server's own address, for avatar links |
| `ROX_DATA_DIR` | `../backend/data` | rox's data folder (pictures, galleries) |
| `MANTICORE_URL` | `http://127.0.0.1:9308` (development), none (production) | rox's search |
| `WEB_PUSH_VAPID_SUBJECT`, `…_PUBLIC_KEY`, `…_PRIVATE_KEY` | none | rox's VAPID keys, for browser pushes |
| `EXPO_PUSH`, `EXPO_ACCESS_TOKEN` | on, none | Pushes to the app |
| `RUN_JOBS` | `false` | Run the scheduled jobs in the server |
| `ROX_APP_SECRET` | none | rox's `APP_SECRET`, to sign links to rox's own pages (the agora's "stop these mails") |
| `MAILER_FORUM_ADDRESS`, `MAILER_ACCOUNT_FEEDBACK_ADDRESS` | `forum@…`, `account@bewelcome.org` | Forum mails' sender, deletion feedback |

**Admins** are members holding the `Admin` right with a level above 0. They can read every
exposed row and field, and they are the only ones with the generic mutations:
`create<Type>(data)`, `update<Type>(<key>, data)` and `delete<Type>(<key>)`. These set columns
directly, including foreign keys. Constraint violations come back as `BAD_USER_INPUT` errors.

## How it works

The datamodel drives everything:

1. `npm run db:pull` runs `prisma db pull`, which writes [prisma/schema.prisma](prisma/schema.prisma).
2. `prisma generate` builds the client and runs [prisma/generators/datamodel.cjs](prisma/generators/datamodel.cjs), which writes `src/generated/datamodel.json`.
3. At startup, [src/schema/build.ts](src/schema/build.ts) turns that datamodel into the GraphQL schema.

After a rox migration, run `npm run db:pull` and `npm run schema:print`. New tables and columns
then appear automatically.

To-one relations are batched per request ([src/schema/loader.ts](src/schema/loader.ts)): a list
of 100 messages with their senders costs 2 queries, not 101. To-many relations still cost one
query per parent row. That's bounded by `take` and the depth limit.

One manual edit to `schema.prisma` survives re-introspection: `message.parent` / `message.replies`.
Without it, the self-relation's name would clash with the `message` column.

The schema follows rox's develop branch as of `b0578b2` (December 2026). That includes migration
`Version20261125100000`, which drops `group_membership.accept_mass_mail`. The column was taken out of
`schema.prisma` by hand, so the server works with that migration run or not. Pulling from a database
that hasn't run it yet brings the column back: run rox's migrations first.

## Known gaps

- **Activities:** they're read and answered here, not created, so only the digests are sent (members who chose "immediately" hear about new activities from rox when it creates them).
- **rox's other cron work** isn't ported, since it concerns what rox itself does: login reminders, removing unconfirmed sign-ups, suspensions, comment reminders, mass mails, statistics, geonames and sitemap updates, and rebuilding the search indexes.
- **Missing column:** `location.coordinates` (a MariaDB `POINT`) isn't supported by Prisma, so it isn't exposed. Use `address.latitude`/`longitude`.
- **Profile privacy settings:** rox's per-field settings (`member.HideAttribute`, translated profile texts in `member_translation`) are exposed as raw data and not applied. Only the fields listed above are guarded.
- **Rate limiting:** login rate limits are in memory, so they're per process.
