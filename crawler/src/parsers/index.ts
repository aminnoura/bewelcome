import { parseActivityDetail, parseActivityList, parseConversation, parseGroupDetail, parseGroupLinks } from './community.ts';
import { parseFaq } from './faq.ts';
import { parseThreadList, parseThreadPage } from './forums.ts';
import { extractLinks, parseGeneric, parseSitemap } from './generic.ts';
import { parseNewsDetail, parseNewsList } from './news.ts';
import { load } from './util.ts';

/** One output line. `type` picks the file (out/<type>.ndjson); `key` de-duplicates within it. */
export interface Rec {
  type: string;
  key: string;
  data: Record<string, unknown>;
}

export interface ParseResult {
  records: Rec[];
  links: string[];
  parsers: string[];
}

export interface ParseCtx {
  url: string;
  self?: string;
}

export function parsePage(body: string, contentType: string, ctx: ParseCtx): ParseResult {
  const path = new URL(ctx.url).pathname;
  const records: Rec[] = [];
  const parsers: string[] = [];
  const add = (parser: string, type: string, key: string | number | undefined, data: object) => {
    if (!parsers.includes(parser)) parsers.push(parser);
    records.push({ type, key: `${key ?? ctx.url}`, data: data as Record<string, unknown> });
  };

  if (path === '/sitemap.xml' || /xml/.test(contentType)) {
    const links = parseSitemap(body);
    return { records: [], links, parsers: ['sitemap'] };
  }
  if (/json/.test(contentType)) {
    let json: unknown = body;
    try {
      json = JSON.parse(body);
    } catch {}
    add('json', 'json', ctx.url, { json });
    return { records, links: [], parsers };
  }

  const root = load(body);
  add('generic', 'pages', ctx.url, parseGeneric(root));

  if (path.startsWith('/faq')) for (const f of parseFaq(root, path)) add('faq', 'faq', f.questionId, f);

  if (path === '/communitynews') for (const n of parseNewsList(root)) add('news-list', 'news', `list:${n.id}`, n);
  const news = parseNewsDetail(root, path);
  if (news) add('news-detail', 'news', `detail:${news.id}`, news);

  const thread = parseThreadPage(root, path);
  if (thread) {
    add('thread', 'forum_thread_pages', `${thread.thread.threadId}:${thread.thread.page}`, thread.thread);
    thread.posts.forEach((p, i) =>
      add('thread', 'forum_posts', p.postId ?? `${thread.thread.threadId}:${thread.thread.page}:${i}`, p),
    );
  } else {
    for (const t of parseThreadList(root)) add('thread-list', 'forum_threads', t.threadId, t);
  }

  const group = parseGroupDetail(root, path);
  if (group) add('group-detail', 'groups', `detail:${group.groupId}`, group);
  if (path.startsWith('/group') || path.startsWith('/forums'))
    for (const g of parseGroupLinks(root)) add('group-links', 'groups', `link:${g.groupId}`, g);

  const activity = parseActivityDetail(root, path);
  if (activity) add('activity-detail', 'activities', `detail:${activity.activityId}`, activity);
  else if (path.startsWith('/activities'))
    for (const a of parseActivityList(root)) add('activity-list', 'activities', `list:${a.activityId}`, a);

  for (const m of parseConversation(root, path, ctx.self)) add('conversation', 'my_messages', `${m.conversationId}:${m.index}`, m);

  if (ctx.self && path.toLowerCase() === `/members/${ctx.self.toLowerCase()}`)
    add('own-profile', 'my_profile', 'self', parseGeneric(root));

  return { records, links: extractLinks(root), parsers };
}
