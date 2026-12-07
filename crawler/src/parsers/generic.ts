import { blockText, clean, mainContent, type Root } from './util.ts';

export interface PageRecord {
  title: string;
  h1: string;
  headings: Array<{ level: number; text: string }>;
  text: string;
  lang?: string;
}

/** Every HTML page gets one of these, so nothing is lost even if no specific parser matches. */
export function parseGeneric(root: Root): PageRecord {
  const main = mainContent(root);
  return {
    title: clean(root.querySelector('title')?.textContent),
    h1: clean(main.querySelector('h1')?.textContent),
    headings: main
      .querySelectorAll('h1, h2, h3, h4')
      .map((h) => ({ level: Number(h.tagName[1]), text: clean(h.textContent) }))
      .filter((h) => h.text),
    text: blockText(main),
    lang: root.querySelector('html')?.getAttribute('lang') ?? undefined,
  };
}

/** All same-document links (raw hrefs; scope filtering happens in the crawler). */
export function extractLinks(root: Root): string[] {
  const out = new Set<string>();
  for (const a of root.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href');
    if (href && !href.startsWith('javascript:') && !href.startsWith('mailto:')) out.add(href);
  }
  return [...out];
}

/** <loc> entries of a sitemap.xml. */
export function parseSitemap(xml: string): string[] {
  return [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]);
}
