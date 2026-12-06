# bewelcome crawler

A standalone, polite crawler that saves bewelcome.org pages as JSON/NDJSON files. It doesn't import or depend on `app/`, `graphql/` or `backend/`.

```bash
cd crawler && npm install
npm run crawl                                   # public pages only, up to 200 pages
npm run crawl -- --max-pages 0                  # everything public, no page limit
BW_USERNAME=me BW_PASSWORD=… npm run crawl -- --login --sections forums,groups,activities,me
npm run crawl -- --resume                       # continue an interrupted crawl (Ctrl-C saves state)
npm run reparse                                 # rebuild parsed files from saved HTML, offline
npm test
```

Run `npm run crawl -- --help` for all options. The `--sections` values are `info, faq, news, forums, groups, activities, me`.

## What it crawls

The rules live in `src/scope.ts`. They follow rox's `access_control` and routes.

| Login | Content |
| --- | --- |
| Not needed | `/about*`, `/safety*`, `/faq*`, `/communitynews` (list), `/newsletters` (English by default; change with `--langs`), `/terms`, `/privacy`, `/datarights`, `/impressum`, `/stats*`, plus everything in `sitemap.xml` |
| `--login` | `/forums*`, `/group(s)*`, `/activities*`, `/communitynews/{id}`, **your own** profile (`/members/<you>`, `/groups`, `/posts`, `/comments`), and your own conversations |
| Never | other members' profiles, galleries and avatars; attendee and member lists; trips; member search; `/mydata`; `/admin`; and any URL that changes something (edit, join, leave, reply, report, subscribe, logout and so on). The only POST is the login itself |

Forum posts and news keep the author's **username** only. The crawler never follows the link to their profile.

Politeness:
- one request at a time, waiting `--delay-ms` between requests (default 2000 ms, minimum 1000 ms)
- backs off on 429 and 5xx responses, and honours `Retry-After`
- sends a generic User-Agent

robots.txt allows every path. At 2 s per page, a full forum crawl takes many hours, so use `--resume`.

## Output (`./out`, gitignored)

| File | Contents |
| --- | --- |
| `pages_index.ndjson` | one line per fetch: url, status, sha1, parsers used, notes such as `stopped: login required` |
| `raw/<sha1>.html` | the raw page bodies |
| `pages.ndjson` | every HTML page: title, h1, headings, main text |
| `faq.ndjson`, `news.ndjson` | structured FAQ and community news (checked against the live markup) |
| `forum_threads.ndjson`, `forum_thread_pages.ndjson`, `forum_posts.ndjson` | forums (login required) |
| `groups.ndjson`, `activities.ndjson` | groups and activities (login required) |
| `my_profile.ndjson`, `my_messages.ndjson` | your own data (login required) |

The parsers for login-only pages are best-effort. rox's page templates aren't in this repo, so their selectors haven't been checked against real pages yet. The raw HTML is always kept, so after fixing a parser in `src/parsers/` you can rebuild everything with `npm run reparse`, with no re-crawl.

The output contains your private messages and other people's usernames. Keep it local, and remember the Terms (§4.7 and §4.11) forbid republishing other members' personal data.
