/**
 * Translations from rox's `word` table (code + ShortCode = locale), formatted like rox's ICU
 * messages: `{username}`, `{count, plural, one {# night} other {# nights}}`, `{x, select, ...}`,
 * the legacy `%username%`, and `''` for a literal quote.
 */
import type { Db } from "../db.ts";

type Params = Record<string, string | number | null | undefined>;
export type Translate = (code: string, params?: Params, fallback?: string) => string;

const CACHE_MS = 10 * 60_000;
const cache = new Map<string, { sentence: string | null; at: number }>();

/** Loads `codes` for `locale` (falling back to English) and returns a formatter for them. */
export async function translator(db: Db, locale: string, codes: string[]): Promise<Translate> {
  const lang = (locale || "en").toLowerCase();
  const langs = lang === "en" ? ["en"] : [lang, "en"];
  const now = Date.now();
  const missing = new Set<string>();
  for (const l of langs) {
    for (const code of codes) {
      const hit = cache.get(`${l}\u0000${code}`);
      if (!hit || now - hit.at > CACHE_MS) missing.add(code);
    }
  }
  if (missing.size > 0) {
    const rows = await db.word.findMany({
      where: { code: { in: [...missing] }, ShortCode: { in: langs } },
      select: { code: true, ShortCode: true, Sentence: true },
    });
    for (const l of langs) for (const code of missing) cache.set(`${l}\u0000${code}`, { sentence: null, at: now });
    for (const r of rows) {
      if (r.Sentence.trim()) cache.set(`${r.ShortCode}\u0000${r.code}`, { sentence: r.Sentence, at: now });
    }
  }
  return (code, params = {}, fallback) => {
    const sentence =
      langs.map((l) => cache.get(`${l}\u0000${code}`)?.sentence).find((s) => s != null) ?? fallback ?? code;
    return formatMessage(sentence, params, lang);
  };
}

/** Clears the translation cache (tests). */
export function clearTranslations(): void {
  cache.clear();
}

/** A small ICU MessageFormat subset: arguments, plural (with #, =n and offset-free), select. */
export function formatMessage(pattern: string, params: Params, locale = "en"): string {
  const legacy = pattern.replace(/%([a-zA-Z_][\w]*)%/g, (whole, name: string) =>
    params[name] != null ? String(params[name]) : whole,
  );
  let plural: Intl.PluralRules;
  try {
    plural = new Intl.PluralRules(locale);
  } catch {
    plural = new Intl.PluralRules("en");
  }

  // Parses from `i` until an unmatched `}` (or the end); `hash` is the number # stands for.
  const parse = (s: string, start: number, hash: number | null): [string, number] => {
    let out = "";
    let i = start;
    while (i < s.length) {
      const c = s[i]!;
      if (c === "'") {
        if (s[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        if (s[i + 1] === "{" || s[i + 1] === "}" || (hash != null && s[i + 1] === "#")) {
          const end = s.indexOf("'", i + 1);
          out += s.slice(i + 1, end < 0 ? s.length : end);
          i = end < 0 ? s.length : end + 1;
          continue;
        }
        out += c;
        i++;
      } else if (c === "}") {
        return [out, i];
      } else if (c === "#" && hash != null) {
        out += new Intl.NumberFormat(locale).format(hash);
        i++;
      } else if (c === "{") {
        const [text, next] = argument(s, i + 1);
        out += text;
        i = next + 1;
      } else {
        out += c;
        i++;
      }
    }
    return [out, i];
  };

  // `{name}` or `{name, type, options}`, starting after `{`; returns [text, index of the closing `}`].
  const argument = (s: string, start: number): [string, number] => {
    const head = /^\s*([\w.]+)\s*(?:,\s*(\w+)\s*(?:,|(?=\})))?/.exec(s.slice(start));
    if (!head) return ["{", start - 1];
    const name = head[1]!;
    const type = head[2];
    let i = start + head[0].length;
    const value = params[name];
    if (!type || (type !== "plural" && type !== "select" && type !== "selectordinal")) {
      const close = s.indexOf("}", i);
      return [value == null ? `{${name}}` : String(value), close < 0 ? s.length : close];
    }
    // options: key {message} ...
    const options = new Map<string, number>();
    while (i < s.length) {
      while (/\s/.test(s[i] ?? "")) i++;
      if (s[i] === "}" || i >= s.length) break;
      const key = /^[^\s{]+/.exec(s.slice(i))?.[0] ?? "";
      i += key.length;
      while (/\s/.test(s[i] ?? "")) i++;
      if (s[i] !== "{") break;
      options.set(key, i + 1);
      // skip the nested message
      let depth = 0;
      for (; i < s.length; i++) {
        if (s[i] === "{") depth++;
        else if (s[i] === "}" && --depth === 0) break;
      }
      i++;
    }
    let chosen: number | undefined;
    let hash: number | null = null;
    if (type === "select") {
      chosen = options.get(String(value)) ?? options.get("other");
    } else {
      const n = Number(value ?? 0);
      hash = n;
      const rules = type === "selectordinal" ? new Intl.PluralRules(locale, { type: "ordinal" }) : plural;
      chosen = options.get(`=${n}`) ?? options.get(rules.select(n)) ?? options.get("other");
    }
    const text = chosen == null ? "" : parse(s, chosen, hash)[0];
    return [text, i];
  };

  return parse(legacy, 0, null)[0];
}
