/**
 * Links that work without the Authorization header (images in <img> tags, links in mails): the
 * path carries an expiry and an HMAC of what it grants, made with JWT_SECRET. Expiries are rounded
 * up to the week, so a link (and the browser's cache of it) stays the same for a week.
 *
 * Also Symfony's UriSigner, for links to rox's own pages that rox checks with its APP_SECRET.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config.ts";

const WEEK = 7 * 86_400;

const hmac = (secret: string | Uint8Array, data: string) => createHmac("sha256", secret).update(data).digest("base64url");

/** `?e=<expires>&s=<signature>` for what `scope` names (e.g. "gallery:12:small"). */
export function signQuery(scope: string, weeks = 2): string {
  const expires = (Math.floor(Date.now() / 1000 / WEEK) + weeks) * WEEK;
  return `e=${expires}&s=${hmac(config.jwtSecret, `${scope}:${expires}`)}`;
}

/** Whether the url's e and s parameters sign `scope` and haven't expired. */
export function checkQuery(scope: string, url: URL): boolean {
  const expires = Number(url.searchParams.get("e"));
  if (!Number.isInteger(expires) || expires * 1000 < Date.now()) return false;
  const expected = Buffer.from(hmac(config.jwtSecret, `${scope}:${expires}`));
  const given = Buffer.from(url.searchParams.get("s") ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Symfony's UriSigner::sign (http-foundation 8): `_expiration` added, the query sorted by key, and
 * `_hash` = base64url(HMAC-SHA256(secret, url)) without padding. rox's controllers check it with
 * `$uriSigner->checkRequest()`, so the secret must be rox's APP_SECRET.
 */
export function symfonySign(uri: string, secret: string, expiresAt: Date): string {
  const url = new URL(uri);
  const params = [...url.searchParams.entries()];
  params.push(["_expiration", String(Math.floor(expiresAt.getTime() / 1000))]);
  const build = (list: [string, string][]) => {
    // PHP's ksort(SORT_STRING) and http_build_query (spaces as +, RFC 1738)
    const query = [...list]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${phpEncode(k)}=${phpEncode(v)}`)
      .join("&");
    return `${url.protocol}//${url.host}${url.pathname}${query ? `?${query}` : ""}${url.hash}`;
  };
  const hash = createHmac("sha256", secret).update(build(params)).digest("base64").replace(/=+$/, "").replace(/\//g, "_").replace(/\+/g, "-");
  return build([...params, ["_hash", hash]]);
}

/** PHP's urlencode: RFC 3986 unreserved stay, spaces become +, the rest %XX (upper case). */
function phpEncode(s: string): string {
  return encodeURIComponent(s)
    .replace(/[!'()*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, "+");
}
