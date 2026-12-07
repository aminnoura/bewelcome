/**
 * Forum lists and threads (members only). List parsing is ported from the old app
 * parser (tested against the live site then); thread/post markup is not yet verified,
 * so posts are best-effort and raw HTML is always kept for `npm run reparse`.
 */
import { blockText, clean, intFrom, mainContent, usernameFromHref, type Root } from './util.ts';

export interface ThreadListRecord {
  threadId: number;
  title: string;
  groupId?: number;
  groupName?: string;
  author?: string;
  replies?: number;
  lastActivity?: string;
  href: string;
}

export interface ThreadRecord {
  threadId: number;
  groupId?: number;
  page: number;
  title: string;
  postCount: number;
}

export interface PostRecord {
  threadId: number;
  groupId?: number;
  postId?: number;
  author?: string;
  posted?: string;
  bodyText: string;
  bodyHtml: string;
}

const THREAD_HREF = /\/(?:forums|group\/\d+\/forum)\/s(\d+)/;

/** Thread page paths: /forums/s{id}[/page{n}] or /group/{g}/forum/s{id}[/page{n}] */
export function threadPath(path: string): { threadId: number; groupId?: number; page: number } | null {
  const m = path.match(/^\/(?:forums|group\/(\d+)\/forum)\/s(\d+)(?:\/page(\d+))?$/);
  if (!m) return null;
  return { groupId: m[1] ? Number(m[1]) : undefined, threadId: Number(m[2]), page: m[3] ? Number(m[3]) : 1 };
}

/** Table rows linking to threads (/forums, /forums/bwforum, /groups/forums, /group/{id}/forum). */
export function parseThreadList(root: Root): ThreadListRecord[] {
  const seen = new Map<number, ThreadListRecord>();
  for (const row of root.querySelectorAll('tr')) {
    const link = row.querySelectorAll('a[href]').find((a) => THREAD_HREF.test(a.getAttribute('href') ?? ''));
    if (!link) continue;
    const href = link.getAttribute('href')!;
    const threadId = Number(href.match(THREAD_HREF)![1]);
    if (seen.has(threadId)) continue;
    const groupLink = row.querySelector('a[href*="/group/"]');
    const tds = row.querySelectorAll('td');
    const replies = tds.length >= 2 ? Number.parseInt(clean(tds[1].textContent), 10) : NaN;
    seen.set(threadId, {
      threadId,
      title: clean(link.textContent),
      groupId: intFrom(/\/group\/(\d+)/, groupLink?.getAttribute('href')),
      groupName: clean(groupLink?.textContent).replace(/^Group:\s*/i, '') || undefined,
      author: usernameFromHref(row.querySelector('a[href*="/members/"]')?.getAttribute('href')),
      replies: Number.isNaN(replies) ? undefined : replies,
      lastActivity: clean((row.querySelector('span.gray') ?? row.querySelector('.text-nowrap small'))?.textContent) || undefined,
      href,
    });
  }
  return [...seen.values()];
}

/** Candidate post containers after the id-based ones, most specific first. */
const POST_SELECTORS = ['.forumpost', '.c-forum-post', '.forum-post', '.post', 'article'];

function findPosts(main: Root): Root[] {
  const byId = main.querySelectorAll('[id]').filter((el) => /^(post|m)_?\d+$/.test(el.getAttribute('id') ?? ''));
  if (byId.length) return byId;
  for (const sel of POST_SELECTORS) {
    const els = main.querySelectorAll(sel).filter((el) => clean(el.textContent).length > 0);
    if (els.length) return els;
  }
  return [];
}

export function parseThreadPage(root: Root, path: string): { thread: ThreadRecord; posts: PostRecord[] } | null {
  const tp = threadPath(path);
  if (!tp) return null;
  const main = mainContent(root);
  const posts = findPosts(main).map((el): PostRecord => {
    const body = el.querySelector('.forumpost-text, .post-text, .post__body, .c-forum-post__body, .card-body') ?? el;
    return {
      threadId: tp.threadId,
      groupId: tp.groupId,
      postId: intFrom(/(\d+)/, el.getAttribute('id')) ?? intFrom(/\/(?:post|edit)\/?m?(\d+)/, el.innerHTML),
      author: usernameFromHref(el.querySelector('a[href*="/members/"]')?.getAttribute('href')),
      posted: clean((el.querySelector('time') ?? el.querySelector('.small, small'))?.getAttribute('datetime') ??
        (el.querySelector('time') ?? el.querySelector('.small, small'))?.textContent) || undefined,
      bodyText: blockText(body),
      bodyHtml: body.innerHTML.trim(),
    };
  });
  return {
    thread: {
      ...tp,
      title: clean((main.querySelector('h1') ?? main.querySelector('h2'))?.textContent),
      postCount: posts.length,
    },
    posts,
  };
}
