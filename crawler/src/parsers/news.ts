import { blockText, clean, intFrom, mainContent, usernameFromHref, type Root } from './util.ts';

export interface NewsRecord {
  id?: number;
  title: string;
  author?: string;
  /** As displayed, e.g. "1 week ago" (the list does not show absolute dates). */
  published: string;
  bodyText: string;
  bodyHtml: string;
  commentCount?: number;
  source: 'list' | 'detail';
}

/** /communitynews (public list): one .community-news-wrapper per article. */
export function parseNewsList(root: Root): NewsRecord[] {
  return root.querySelectorAll('.community-news-wrapper').map((w) => {
    const titleLink = w.querySelector('p a[href*="/communitynews/"]');
    const body = w.querySelector('div.u-ml-8');
    return {
      id: intFrom(/communitynews\/(\d+)/, titleLink?.getAttribute('href')),
      title: clean(titleLink?.textContent),
      author: usernameFromHref(w.querySelector('a.o-avatar__name')?.getAttribute('href')),
      published: clean(w.querySelector('small')?.textContent),
      bodyText: blockText(body),
      bodyHtml: body?.innerHTML.trim() ?? '',
      commentCount: intFrom(/(\d+)\s+comments?/i, w.textContent),
      source: 'list' as const,
    };
  });
}

/** /communitynews/{id} (members only). Markup not verified yet: best effort, raw HTML is kept. */
export function parseNewsDetail(root: Root, path: string): NewsRecord | null {
  const id = intFrom(/^\/communitynews\/(\d+)$/, path);
  if (id === undefined) return null;
  const main = mainContent(root);
  const wrapper = main.querySelector('.community-news-wrapper') ?? main;
  const body = wrapper.querySelector('div.u-ml-8') ?? wrapper;
  return {
    id,
    title: clean((wrapper.querySelector('h1') ?? wrapper.querySelector('p.u-font-700') ?? main.querySelector('h1'))?.textContent),
    author: usernameFromHref(wrapper.querySelector('a.o-avatar__name, a[href*="/members/"]')?.getAttribute('href')),
    published: clean(wrapper.querySelector('small')?.textContent),
    bodyText: blockText(body),
    bodyHtml: body.innerHTML.trim(),
    commentCount: intFrom(/(\d+)\s+comments?/i, main.textContent),
    source: 'detail',
  };
}
