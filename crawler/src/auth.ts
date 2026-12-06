/**
 * Logs in the same way the website's form does (ported from the old app scraper):
 *   GET /login → session cookie + _csrf_token,  POST /login_check (form-encoded).
 * Failure = redirect back to /login. Credentials come only from env vars.
 */
import type { Http } from './http.ts';
import { ORIGIN } from './scope.ts';

const isLoginPath = (u: string) => /^\/login\/?$/.test(new URL(u, ORIGIN).pathname);

export function extractCsrf(html: string): string | null {
  const m =
    html.match(/name="_csrf_token"[^>]*value="([^"]+)"/) ?? html.match(/value="([^"]+)"[^>]*name="_csrf_token"/);
  return m?.[1] ?? null;
}

export function looksLikeLoginPage(html: string): boolean {
  return /name="_csrf_token"/.test(html) && /name="_username"/.test(html);
}

function serverError(html: string): string | null {
  const known = html.match(
    /(Invalid credentials\.|Invalid CSRF token\.|Too many failed login attempts[^<]*|Your account[^<]*|Account is[^<]*)/i,
  );
  return known?.[1]?.trim() ?? null;
}

export async function login(http: Http, username: string, password: string): Promise<string> {
  const page = await http.raw(`${ORIGIN}/login`);
  const html = await page.text();
  const csrf = extractCsrf(html);
  if (!csrf) throw new Error(`login form not found (GET /login → ${page.status})`);

  const body = new URLSearchParams({
    _username: username,
    _password: password,
    _csrf_token: csrf,
    _remember_me: '1',
  }).toString();
  const res = await http.raw(`${ORIGIN}/login_check`, {
    method: 'POST',
    body,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: ORIGIN,
      Referer: `${ORIGIN}/login`,
    },
  });
  const location = res.headers.get('location');
  const resHtml = await res.text();
  if ((location && isLoginPath(location)) || (res.status === 200 && looksLikeLoginPage(resHtml))) {
    let msg = serverError(resHtml);
    if (!msg && location) {
      const back = await http.raw(new URL(location, ORIGIN).href);
      msg = serverError(await back.text());
    }
    throw new Error(`login rejected: ${msg ?? 'invalid username or password'}`);
  }
  return detectSelf(http, username);
}

/**
 * The username as rox spells it. /mydata redirects to /members/{username}/mydata;
 * we only read the Location header (that page itself is never crawled).
 */
async function detectSelf(http: Http, fallback: string): Promise<string> {
  const res = await http.raw(`${ORIGIN}/mydata`);
  await res.body?.cancel();
  const loc = res.headers.get('location') ?? '';
  const m = new URL(loc || '/', ORIGIN).pathname.match(/^\/members\/([^/]+)/);
  if (m) return decodeURIComponent(m[1]);
  if (fallback.includes('@')) throw new Error('logged in, but could not detect your username; set BW_SELF=<username>');
  return fallback;
}
