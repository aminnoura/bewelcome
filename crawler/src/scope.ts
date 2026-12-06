/**
 * Decides which URLs the crawler may fetch.
 *
 * Policy: public pages + community content (forums, groups, activities, news) + the
 * logged-in user's OWN pages. Never other members' profiles/photos, never state-changing
 * URLs. Paths mirror the rox Symfony routes (backend/src) and its access_control rules.
 */

export const ORIGIN = 'https://bewelcome.org';
const HOSTS = new Set(['bewelcome.org', 'www.bewelcome.org']);

export type Section = 'info' | 'faq' | 'news' | 'forums' | 'groups' | 'activities' | 'me';
export const ALL_SECTIONS: Section[] = ['info', 'faq', 'news', 'forums', 'groups', 'activities', 'me'];

export interface ScopeCtx {
  loggedIn: boolean;
  /** Logged-in username (lower-cased comparison). */
  self?: string;
  sections: Set<Section>;
  /** Newsletter translations to keep (/newsletters/{id}/{lang}); default ['en']. */
  langs?: string[];
}

export type Decision = { ok: true; section: Section } | { ok: false; reason: string };

/** Query keys worth keeping (pagination); everything else is dropped to avoid duplicates. */
const KEEP_QUERY = new Set(['page']);

/** Resolve, canonicalise and de-noise a link. Returns null for non-site / non-http links. */
export function normalize(raw: string, base: string = ORIGIN): URL | null {
  let u: URL;
  try {
    u = new URL(raw.trim(), base);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (!HOSTS.has(u.hostname)) return null;
  u.protocol = 'https:';
  u.hostname = 'bewelcome.org';
  u.port = '';
  u.hash = '';
  u.username = '';
  u.password = '';

  const keep = [...u.searchParams.entries()].filter(([k]) => KEEP_QUERY.has(k)).sort();
  u.search = keep.length ? '?' + new URLSearchParams(keep).toString() : '';
  if (u.searchParams.get('page') === '1') u.search = '';

  let path = u.pathname.replace(/\/{2,}/g, '/');
  // /forums/s123-some-title and /group/5/forum/s123-title → drop the slug (same page)
  path = path.replace(/\/s(\d+)-[^/]*/, '/s$1');
  if (path.length > 1) path = path.replace(/\/+$/, '');
  u.pathname = path;
  return u;
}

const BLOCKED_EXT = /\.(jpe?g|png|gif|webp|svg|ico|bmp|pdf|zip|gz|mp4|mp3|webm|css|js|map|woff2?|ttf|eot|ics)$/i;

/** Any path segment equal to (or starting with, for the prefixed ones) these is an action, not content. */
const ACTION_SEGMENTS = new Set([
  'edit', 'delete', 'join', 'leave', 'withdraw', 'subscribe', 'unsubscribe', 'report', 'reporttomod',
  'new', 'create', 'reply', 'answer', 'cancel', 'reactivate', 'remove', 'logout', 'login', 'login_check',
  'signup', 'resetpassword', 'deleteprofile', 'download', 'nospam', 'deleted', 'spam', 'translate',
  'modeditpost', 'modfulleditpost', 'enable', 'disable', 'subscriptions', 'reverse', 'search',
  'note', 'notes', 'realimg', 'thumbimg', 'avatar', 'gallery', 'password', 'account', 'preferences',
  'finalize', 'resend', 'attendees', 'members', 'invite', 'created', 'suggest', 'approval', 'notifications',
  'add', 'banmember',
]);
const ACTION_PREFIXES = [
  'accept', 'decline', 'addadmin', 'addrelatedgroup', 'deleterelatedgroup', 'friendship', 'modedit', 'modfulledit',
];

/** Whole areas that are never crawled. */
const BLOCKED_PREFIXES = [
  '/admin', '/api', '/search', '/suggest', '/rox', '/donate', '/donation', '/count', '/mydata',
  '/media', '/unsubscribe', '/newsletter/', '/conversations/with', '/forums/member', '/trips',
  '/new', '/messages', '/requests', '/widget',
];

/** Public (no login) prefixes, from security.yaml access_control. */
const PUBLIC: Array<[string, Section]> = [
  ['/about', 'info'], ['/safety', 'info'], ['/terms', 'info'], ['/privacy', 'info'],
  ['/datarights', 'info'], ['/impressum', 'info'], ['/press-information', 'info'],
  ['/volunteer', 'info'], ['/feedback', 'info'], ['/bod', 'info'], ['/bv', 'info'],
  ['/stats', 'info'], ['/newsletters', 'info'],
  ['/faq', 'faq'],
  ['/communitynews', 'news'],
];

/** Needs a session (everything else in rox is ROLE_USER). */
const MEMBERS_ONLY: Array<[string, Section]> = [
  ['/forums', 'forums'],
  ['/groups', 'groups'], ['/group', 'groups'],
  ['/activities', 'activities'], ['/activity', 'activities'],
  ['/community', 'news'],
  ['/conversations', 'me'], ['/conversation', 'me'],
];

/** Sub-pages of your own profile that are allowed. */
const OWN_PROFILE_SUBPAGES = new Set(['groups', 'posts', 'comments']);

function matchPrefix(path: string, table: Array<[string, Section]>): Section | null {
  for (const [p, s] of table) if (path === p || path.startsWith(p + '/')) return s;
  return null;
}

export function decide(u: URL, ctx: ScopeCtx): Decision {
  if (!HOSTS.has(u.hostname)) return { ok: false, reason: 'off-site' };
  const path = u.pathname;
  if (path === '/sitemap.xml') return { ok: true, section: 'info' };
  if (BLOCKED_EXT.test(path)) return { ok: false, reason: 'asset' };
  for (const p of BLOCKED_PREFIXES) {
    const bare = p.replace(/\/$/, '');
    if (path === bare || path.startsWith(bare + '/')) return { ok: false, reason: `blocked area ${bare}` };
  }

  const segs = path.split('/').filter(Boolean);

  // Member profiles: only your own, only while logged in.
  if (segs[0] === 'members') {
    if (!ctx.loggedIn || !ctx.self) return { ok: false, reason: 'member profile' };
    if (segs[1]?.toLowerCase() !== ctx.self.toLowerCase()) return { ok: false, reason: 'other member' };
    if (segs.length > 2 && !OWN_PROFILE_SUBPAGES.has(segs[2])) return { ok: false, reason: 'own profile sub-page' };
    return gate('me', ctx);
  }

  for (const seg of segs) {
    const s = seg.toLowerCase();
    if (ACTION_SEGMENTS.has(s)) return { ok: false, reason: `action /${seg}` };
    if (ACTION_PREFIXES.some((p) => s.startsWith(p))) return { ok: false, reason: `action /${seg}` };
  }

  const nl = path.match(/^\/newsletters\/\d+\/([^/]+)$/);
  if (nl && !(ctx.langs ?? ['en']).includes(nl[1].toLowerCase())) return { ok: false, reason: 'translation' };

  if (path === '/') return gate('info', ctx);
  const pub = matchPrefix(path, PUBLIC);
  if (pub) return gate(pub, ctx);
  const priv = matchPrefix(path, MEMBERS_ONLY);
  if (priv) return ctx.loggedIn ? gate(priv, ctx) : { ok: false, reason: 'needs login' };
  return { ok: false, reason: 'not in allow-list' };
}

function gate(section: Section, ctx: ScopeCtx): Decision {
  return ctx.sections.has(section) ? { ok: true, section } : { ok: false, reason: `section ${section} disabled` };
}

/** Starting points per section. */
export function seeds(ctx: ScopeCtx): string[] {
  const s: Record<Section, string[]> = {
    info: ['/', '/sitemap.xml', '/about', '/safety', '/volunteer', '/newsletters/1'],
    faq: ['/faq'],
    news: ['/communitynews'],
    forums: ['/forums', '/forums/bwforum'],
    groups: ['/groups/featured', '/groups/forums'],
    activities: ['/activities/upcoming', '/activities/past', '/activities/online'],
    me: ctx.self ? [`/members/${ctx.self}`, `/members/${ctx.self}/groups`, '/conversations'] : [],
  };
  const out: string[] = [];
  for (const sec of ctx.sections) {
    if (sec !== 'info' && sec !== 'faq' && sec !== 'news' && !ctx.loggedIn) continue;
    out.push(...s[sec]);
  }
  return out.map((p) => normalize(p)!.href);
}
