# BeWelcome — Mobile & Web App + Backend API

Modern cross-platform BeWelcome client (React Native for iOS, Android, and Web) backed by the BeWelcome Symfony API (`backend/`).

## Repository Structure

- `backend/` — Symfony 8.2 / PHP 8.5 API backend (extracted from `BeWelcome/rox` with legacy Twig/Webpack frontend removed; email templates retained in `backend/templates/emails/`).
- `graphql/` — Standalone GraphQL API (Node/TypeScript, Prisma) on the rox MariaDB database, independent of the Symfony backend. See [graphql/README.md](graphql/README.md).
- `design/brand/` — Official BeWelcome 2025 SVG logo assets.

## Running the App Locally

The app reads and writes through the GraphQL API in `graphql/`. That needs the backend's
database running (below), with MariaDB published on `127.0.0.1:3307`: add a `db` service with
`ports: ["127.0.0.1:3307:3306"]` to `backend/docker-compose.override.yml`. For the notification
emails, also publish MailPit's SMTP port there (`mailer` service: `"127.0.0.1:1025:25"`) and set
`SMTP_URL="smtp://127.0.0.1:1025"` in `graphql/.env`. Then:

```bash
cd graphql && npm install && npm run dev   # http://localhost:4000/graphql
cd app && npx expo start                   # pick "Local" on the login screen
```

| App setting | Default | What it's for |
| --- | --- | --- |
| `EXPO_PUBLIC_LOCAL_GRAPHQL_URL` | `http://localhost:4000/graphql` | The "Local" option on the login screen. On an Android emulator or a phone, use your computer's address instead of `localhost` |
| `EXPO_PUBLIC_GRAPHQL_URL` | none | The "bewelcome.org" option. bewelcome.org has no GraphQL API, so this only works once one is deployed |
| `EXPO_PUBLIC_API_URL` | depends on the profile | The rox site the login screen's choice of server refers to (profile pictures now come from the GraphQL server) |

What the app does with the API, besides reading:

- **Accounts:** create an account, then finish the sign-up (confirm the email with the link from
  the mail, fill in name, birth date, place and languages). Forgot-password sends a mail, and
  pasting its link sets a new password. You can change your password under Settings → Edit Profile.
  Under Settings: change your email address (confirmed with a key mailed to the new one), and
  delete your account.
- **Profile picture:** Settings → Change Photo uploads one from the phone or computer; the
  website shows the same picture.
- **Photos:** a Photos tab on every profile shows the member's gallery; on your own you can add
  and delete photos. They're the same pictures as on the website.
- **Profile:** edit your profile texts (in English) and hosting offers and restrictions. Write or
  change a reference on another member's profile.
- **Community:** open a thread to read and reply; start a discussion in the agora or a group;
  edit your own posts until they're locked (30 minutes after someone replied).
- **Trips:** add a trip with one or more stops (nearby hosts get a mail), and remove it.
- **Messages and hosting requests**, group membership and event RSVPs, as before.
- **Push notifications** (phone app only): Settings → Push Notifications registers the phone for
  new messages, hosting requests and replies in threads you follow; tapping one opens it. This
  needs a development or release build (`npx expo run:ios|android` or `eas build`), not Expo Go,
  and an EAS project id in `app.json` (`eas init`). The server sends the pushes through Expo.

Mails sent locally land in MailPit: http://localhost:1080 with the backend's docker setup.

## Running the Backend Locally

```bash
cd backend
cp docker-compose.override.yml.dist docker-compose.override.yml
docker compose up -d --build
```

- API / Backend: `http://localhost`
- MailPit (local email viewer): `http://localhost:1080`
- Seeded test users: `bwadmin`, `admin`, `member-3`, `member-6` (password: `password`)

## Live Demo (Render, free)

[render.yaml](render.yaml) deploys one free Render web service, built from
[graphql/deploy/Dockerfile](graphql/deploy/Dockerfile): the GraphQL API at `/graphql`, the app's web
version at `/`, and a MariaDB seeded with the backend's fixture data
([graphql/deploy/seed.sql.gz](graphql/deploy/seed.sql.gz); log in as `member-3` / `password`).

- Deploy: Render dashboard → New → Blueprint → this repository.
- Phone: `EXPO_PUBLIC_GRAPHQL_URL=https://<service>.onrender.com/graphql npx expo start`, then pick "Live".
- The free service sleeps after 15 minutes without requests (the next one takes about a minute), and
  the database starts over from the seed on every start. Mails are only logged.
- New mock data: dump the local database again
  (`docker exec backend-db-1 mariadb-dump -ubewelcome -pbewelcome --single-transaction --skip-dump-date bewelcome | gzip -9 > graphql/deploy/seed.sql.gz`).
