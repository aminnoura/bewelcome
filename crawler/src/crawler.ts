import { login, looksLikeLoginPage } from './auth.ts';
import { Http } from './http.ts';
import { parsePage } from './parsers/index.ts';
import { decide, normalize, seeds, type ScopeCtx, type Section } from './scope.ts';
import { Store } from './store.ts';

export interface CrawlOptions {
  outDir: string;
  delayMs: number;
  maxPages: number; // 0 = unlimited
  resume: boolean;
  sections: Set<Section>;
  langs: string[];
  credentials?: { username: string; password: string; self?: string };
  log: (msg: string) => void;
}

const isLoginUrl = (u: URL) => /^\/login\/?$/.test(u.pathname);

export async function crawl(opts: CrawlOptions): Promise<void> {
  const { log } = opts;
  const store = new Store(opts.outDir);
  const http = new Http({ delayMs: opts.delayMs, log });
  const ctx: ScopeCtx = { loggedIn: false, sections: opts.sections, langs: opts.langs };

  const doLogin = async () => {
    const c = opts.credentials!;
    const self = await login(http, c.username, c.password);
    ctx.loggedIn = true;
    ctx.self = c.self ?? self;
    log(`logged in as ${ctx.self}`);
  };
  if (opts.credentials) await doLogin();

  const prev = opts.resume ? store.loadState() : null;
  const queue: string[] = prev?.queue ?? [];
  const seen = new Set<string>(prev?.seen ?? []);
  const enqueue = (raw: string, base: string, front = false): void => {
    const u = normalize(raw, base);
    if (!u || seen.has(u.href)) return;
    if (!decide(u, ctx).ok) return;
    seen.add(u.href);
    if (front) queue.unshift(u.href);
    else queue.push(u.href);
  };
  if (prev) log(`resuming: ${queue.length} queued, ${seen.size} seen`);
  for (const s of seeds(ctx)) enqueue(s, s);

  const state = () => ({ queue, seen: [...seen], startedAt: prev?.startedAt ?? new Date().toISOString(), self: ctx.self });
  let stopping = false;
  const onSigint = () => {
    if (stopping) process.exit(130);
    stopping = true;
    log('\nstopping after the current request (Ctrl-C again to abort)…');
  };
  process.on('SIGINT', onSigint);

  let pages = 0;
  let relogins = 0;
  try {
    while (queue.length && !stopping && (opts.maxPages === 0 || pages < opts.maxPages)) {
      const url = queue.shift()!;
      const d = decide(new URL(url), ctx);
      if (!d.ok) continue; // e.g. section disabled on resume
      pages++;
      const fetchedAt = new Date().toISOString();
      const res = await http.get(url, (next) => {
        const n = normalize(next.href);
        if (!n) return 'off-site redirect';
        if (isLoginUrl(n)) return 'login required';
        const nd = decide(n, ctx);
        return nd.ok ? null : nd.reason;
      });

      if (res.stoppedAt) {
        const toLogin = res.stoppedAt.reason === 'login required';
        if (toLogin && ctx.loggedIn && opts.credentials && relogins < 3) {
          relogins++;
          log(`session expired? re-logging in (${relogins}/3)`);
          await doLogin();
          queue.unshift(url);
          pages--;
          continue;
        }
        // Redirect to another in-scope page we already know about, or out of scope: record and move on.
        const target = normalize(res.stoppedAt.location);
        if (target && !toLogin && decide(target, ctx).ok) enqueue(target.href, url, true);
        store.index({ url, finalUrl: res.stoppedAt.location, status: res.status, contentType: '', bytes: 0, section: d.section, parsers: [], records: 0, fetchedAt, note: `stopped: ${res.stoppedAt.reason}` });
        log(`[${pages}] ${res.status} ${url} → ${res.stoppedAt.location} (${res.stoppedAt.reason})`);
        continue;
      }

      if (res.status !== 200 || !res.body) {
        store.index({ url, finalUrl: res.url, status: res.status, contentType: res.contentType, bytes: 0, section: d.section, parsers: [], records: 0, fetchedAt, note: res.body ? undefined : 'non-text or empty' });
        log(`[${pages}] ${res.status} ${url}`);
        continue;
      }

      if (/html/.test(res.contentType) && looksLikeLoginPage(res.body) && !/^\/$/.test(new URL(res.url).pathname)) {
        store.index({ url, finalUrl: res.url, status: res.status, contentType: res.contentType, bytes: res.body.length, section: d.section, parsers: [], records: 0, fetchedAt, note: 'login form served' });
        log(`[${pages}] ${url} served a login form; skipped`);
        continue;
      }

      const sha1 = store.saveRaw(res.body);
      const parsed = parsePage(res.body, res.contentType, { url: res.url, self: ctx.self });
      const added = store.write(parsed.records, res.url, fetchedAt);
      for (const link of parsed.links) enqueue(link, res.url);
      store.index({ url, finalUrl: res.url, status: res.status, contentType: res.contentType, sha1, bytes: res.body.length, section: d.section, parsers: parsed.parsers, records: added, fetchedAt });
      log(`[${pages}] 200 ${url}  +${added} records  (queue ${queue.length})`);
      if (pages % 20 === 0) store.saveState(state());
    }
  } finally {
    store.saveState(state());
    process.off('SIGINT', onSigint);
    log(`done: ${pages} pages, ${http.requests} HTTP requests, ${queue.length} still queued → ${opts.outDir}`);
    if (queue.length) log('continue later with --resume');
  }
}
