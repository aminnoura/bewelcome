import { parse, type HTMLElement } from 'node-html-parser';

export type Root = HTMLElement;

export function load(html: string): Root {
  return parse(html, { comment: false, blockTextElements: { script: false, style: false, noscript: false, pre: true } });
}

/** Collapse whitespace and decode the entities node-html-parser leaves in textContent. */
export function clean(s: string | undefined | null): string {
  if (!s) return '';
  return decodeEntities(s).replace(/\s+/g, ' ').trim();
}

export function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

/** Readable text of an element, keeping paragraph/line breaks. */
export function blockText(el: HTMLElement | null | undefined): string {
  if (!el) return '';
  const html = el.innerHTML
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|dd|dt|h[1-6]|tr|blockquote|section|article)>/gi, '\n');
  return decodeEntities(html.replace(/<[^>]+>/g, ''))
    .split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** The page's main content area with chrome (nav, toasts, pagination, forms, scripts) removed. */
export function mainContent(root: Root): HTMLElement {
  const main = root.querySelector('main') ?? root.querySelector('body') ?? root;
  const copy = load(main.outerHTML);
  for (const sel of ['script', 'style', 'noscript', 'nav', 'form', '#toasts', '.o-pagination', 'svg']) {
    for (const el of copy.querySelectorAll(sel)) el.remove();
  }
  return copy;
}

export function intFrom(re: RegExp, s: string | undefined | null): number | undefined {
  const m = s?.match(re);
  return m ? Number(m[1]) : undefined;
}

/** Username from a /members/{username} href (we keep the name, never follow the link). */
export function usernameFromHref(href: string | undefined): string | undefined {
  const m = href?.match(/\/members\/([^/?#]+)/);
  return m && m[1] !== 'avatar' ? decodeURIComponent(m[1]) : undefined;
}
