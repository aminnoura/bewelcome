/**
 * Polite HTTP client: one request at a time, fixed delay between requests,
 * exponential backoff on 429/5xx/network errors (honours Retry-After),
 * an in-memory cookie jar, and manual redirects so every hop is scope-checked.
 */

export const USER_AGENT = 'bw-local-crawler/0.1 (+personal research; polite, 1 req per few seconds)';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface FetchResult {
  /** URL that produced the final body (after allowed redirects). */
  url: string;
  status: number;
  contentType: string;
  body: string;
  /** Set when a redirect pointed somewhere we refuse to follow (e.g. /login). */
  stoppedAt?: { location: string; reason: string };
}

export interface HttpOptions {
  delayMs: number;
  maxRetries?: number;
  log?: (msg: string) => void;
}

const TEXTUAL = /^(text\/|application\/(json|xml|xhtml\+xml|rss\+xml|atom\+xml))/i;

export class Http {
  readonly cookies = new Map<string, string>();
  private lastRequestAt = 0;
  private readonly maxRetries: number;
  private readonly log: (msg: string) => void;
  requests = 0;

  constructor(private readonly opts: HttpOptions) {
    this.maxRetries = opts.maxRetries ?? 4;
    this.log = opts.log ?? (() => {});
  }

  private async throttle(): Promise<void> {
    const wait = this.lastRequestAt + this.opts.delayMs - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastRequestAt = Date.now();
  }

  private storeCookies(res: Response): void {
    for (const sc of res.headers.getSetCookie()) {
      const m = sc.match(/^\s*([^=;\s]+)=([^;]*)/);
      if (!m) continue;
      const [, name, value] = m;
      const expired = /max-age=0\b/i.test(sc) || /expires=thu, 01[- ]jan[- ]1970/i.test(sc);
      if (!value || value === 'deleted' || expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  private cookieHeader(): string | undefined {
    if (!this.cookies.size) return undefined;
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  /** One HTTP exchange (no redirect following), with throttling and retries. */
  async raw(url: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<Response> {
    let attempt = 0;
    for (;;) {
      await this.throttle();
      this.requests++;
      try {
        const headers: Record<string, string> = {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.5',
          'Accept-Language': 'en',
          ...init.headers,
        };
        const cookie = this.cookieHeader();
        if (cookie) headers.Cookie = cookie;
        const res = await fetch(url, {
          method: init.method ?? 'GET',
          body: init.body,
          headers,
          redirect: 'manual',
          signal: AbortSignal.timeout(30_000),
        });
        this.storeCookies(res);
        if ((res.status === 429 || res.status >= 500) && attempt < this.maxRetries) {
          const ra = Number(res.headers.get('retry-after'));
          const backoff = Number.isFinite(ra) && ra > 0 ? ra * 1000 : this.opts.delayMs * 2 ** (attempt + 1);
          this.log(`  ${res.status} on ${url}; retry ${attempt + 1}/${this.maxRetries} in ${Math.round(backoff / 1000)}s`);
          await res.body?.cancel();
          await sleep(backoff);
          attempt++;
          continue;
        }
        return res;
      } catch (err) {
        if (attempt >= this.maxRetries) throw err;
        const backoff = this.opts.delayMs * 2 ** (attempt + 1);
        this.log(`  network error on ${url} (${(err as Error).message}); retry in ${Math.round(backoff / 1000)}s`);
        await sleep(backoff);
        attempt++;
      }
    }
  }

  /**
   * GET with manual redirect following. `allow(url)` returns null to follow a hop,
   * or a reason string to stop there (the result then carries `stoppedAt`).
   */
  async get(url: string, allow: (next: URL) => string | null, maxRedirects = 5): Promise<FetchResult> {
    let current = url;
    for (let hop = 0; ; hop++) {
      const res = await this.raw(current);
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        const next = new URL(location, current);
        const refusal = hop >= maxRedirects ? 'too many redirects' : allow(next);
        if (refusal) {
          return { url: current, status: res.status, contentType: '', body: '', stoppedAt: { location: next.href, reason: refusal } };
        }
        current = next.href;
        continue;
      }
      const contentType = res.headers.get('content-type') ?? '';
      if (!TEXTUAL.test(contentType)) {
        await res.body?.cancel();
        return { url: current, status: res.status, contentType, body: '' };
      }
      return { url: current, status: res.status, contentType, body: await res.text() };
    }
  }
}
