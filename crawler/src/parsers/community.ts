/**
 * Groups, activities and your own conversations (members only).
 * Markup for detail pages is unverified: fields are best-effort, raw HTML is kept.
 */
import { blockText, clean, intFrom, mainContent, usernameFromHref, type Root } from './util.ts';

export interface GroupRecord {
  groupId: number;
  name: string;
  descriptionText?: string;
  memberCount?: number;
  source: 'link' | 'detail';
}

/** Any page: group links → id + name (ported from old parseGroupsFromForums). */
export function parseGroupLinks(root: Root): GroupRecord[] {
  const map = new Map<number, GroupRecord>();
  for (const a of root.querySelectorAll('a[href*="group"]')) {
    const id = intFrom(/\/groups?\/(\d+)(?:$|[/?#])/, a.getAttribute('href'));
    const name = clean(a.textContent).replace(/^Group:\s*/i, '');
    if (id !== undefined && name.length > 1 && !map.has(id)) map.set(id, { groupId: id, name, source: 'link' });
  }
  return [...map.values()];
}

/** /group/{id} or /groups/{id} */
export function parseGroupDetail(root: Root, path: string): GroupRecord | null {
  const groupId = intFrom(/^\/groups?\/(\d+)$/, path);
  if (groupId === undefined) return null;
  const main = mainContent(root);
  const desc = main.querySelector('.groupdescription, .c-group__description, .o-text, .description, p');
  return {
    groupId,
    name: clean(main.querySelector('h1, h2')?.textContent),
    descriptionText: blockText(desc) || undefined,
    memberCount: intFrom(/(\d[\d,.]*)\s+members?\b/i, main.textContent.replace(/[,.](?=\d{3}\b)/g, '')),
    source: 'detail',
  };
}

export interface ActivityRecord {
  activityId: number;
  title: string;
  when?: string;
  where?: string;
  organizer?: string;
  attendingCount?: number;
  descriptionText?: string;
  online?: boolean;
  source: 'list' | 'detail';
}

/** Activity list pages: links to /activities/{id} with surrounding card text. */
export function parseActivityList(root: Root): ActivityRecord[] {
  const map = new Map<number, ActivityRecord>();
  for (const a of root.querySelectorAll('a[href*="/activities/"]')) {
    const activityId = intFrom(/\/activities\/(\d+)$/, a.getAttribute('href'));
    const title = clean(a.textContent);
    if (activityId === undefined || !title || map.has(activityId)) continue;
    const card = a.closest('.c-dashboard__item, .card, li, tr, article') ?? a.parentNode;
    const ps = card?.querySelectorAll('p.u-ellipsis') ?? [];
    map.set(activityId, {
      activityId,
      title,
      where: clean(ps[1]?.textContent) || undefined,
      attendingCount: intFrom(/(\d+)\s*(?:yes|going|attending|attendees)/i, card?.textContent),
      online: /\bonline\b/i.test(card?.textContent ?? '') || undefined,
      source: 'list',
    });
  }
  return [...map.values()];
}

/** /activities/{id} */
export function parseActivityDetail(root: Root, path: string): ActivityRecord | null {
  const activityId = intFrom(/^\/activities\/(\d+)$/, path);
  if (activityId === undefined) return null;
  const main = mainContent(root);
  const text = blockText(main);
  const time = main.querySelector('time');
  return {
    activityId,
    title: clean(main.querySelector('h1, h2')?.textContent),
    when: clean(time?.getAttribute('datetime') ?? time?.textContent) || undefined,
    where: clean(main.querySelector('.activity-location, address, [itemprop="location"]')?.textContent) || undefined,
    organizer: usernameFromHref(main.querySelector('a[href*="/members/"]')?.getAttribute('href')),
    attendingCount: intFrom(/(\d+)\s*(?:yes|going|attending|attendees)/i, text),
    descriptionText: blockText(main.querySelector('.activity-description, .o-text, .description')) || undefined,
    online: /\bonline\b/i.test(text) || undefined,
    source: 'detail',
  };
}

export interface MessageRecord {
  conversationId: number;
  index: number;
  sender?: string;
  mine: boolean;
  sent?: string;
  bodyText: string;
}

/** /conversation/{id} — your own inbox (ported from old parseConversationThreadMessages). */
export function parseConversation(root: Root, path: string, self: string | undefined): MessageRecord[] {
  const conversationId = intFrom(/^\/conversation\/(\d+)$/, path);
  if (conversationId === undefined) return [];
  const blocks = root.querySelectorAll('.c-message, .message, .o-chat-bubble, [id^="message_"]');
  return blocks
    .map((b, index): MessageRecord => {
      const sender = usernameFromHref(b.querySelector('a[href*="/members/"]')?.getAttribute('href'));
      const body = b.querySelector('.message__body, .c-message__content') ?? b.querySelector('p');
      const time = b.querySelector('time') ?? b.querySelector('.time, .u-font-300');
      return {
        conversationId,
        index,
        sender,
        mine: (!!self && sender?.toLowerCase() === self.toLowerCase()) || b.classList.contains('message--mine'),
        sent: clean(time?.getAttribute('datetime') ?? time?.textContent) || undefined,
        bodyText: blockText(body),
      };
    })
    .filter((m) => m.bodyText);
}
