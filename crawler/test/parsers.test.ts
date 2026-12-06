import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parsePage } from '../src/parsers/index.ts';
import { threadPath } from '../src/parsers/forums.ts';

const fixture = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8');
const HTML = 'text/html; charset=UTF-8';

test('faq category page → one record per question', () => {
  const r = parsePage(fixture('faq2.html'), HTML, { url: 'https://bewelcome.org/faq/2' });
  const faq = r.records.filter((x) => x.type === 'faq');
  assert.ok(faq.length >= 3, `got ${faq.length}`);
  const q = faq.find((x) => x.data.questionId === 56)!;
  assert.equal(q.data.question, 'How can I contact another member?');
  assert.equal(q.data.categoryId, 2);
  assert.match(String(q.data.category), /Using the site/);
  assert.match(String(q.data.answerText), /Send message/);
  assert.ok(r.records.some((x) => x.type === 'pages'));
});

test('community news list → articles with id, title, author, body', () => {
  const r = parsePage(fixture('communitynews.html'), HTML, { url: 'https://bewelcome.org/communitynews' });
  const news = r.records.filter((x) => x.type === 'news');
  assert.ok(news.length >= 5, `got ${news.length}`);
  const first = news.find((x) => x.data.id === 239)!;
  assert.equal(first.data.title, 'New Board of Directers elected');
  assert.equal(first.data.author, 'duesseldorf');
  assert.match(String(first.data.bodyText), /Board of Directors/);
  assert.equal(first.data.commentCount, 1);
  assert.ok(r.links.some((l) => l.includes('/communitynews?page=2')));
});

test('generic page strips chrome and keeps headings', () => {
  const r = parsePage(fixture('faq2.html'), HTML, { url: 'https://bewelcome.org/faq/2' });
  const page = r.records.find((x) => x.type === 'pages')!.data;
  assert.equal(page.h1, 'Frequently asked questions');
  assert.doesNotMatch(String(page.text), /<script|function\(/);
});

test('forum thread list and thread page (synthetic markup)', () => {
  const list = `<main><table><tr><th><a href="/forums/s42-Hello">Hello there</a> <a href="/members/bob">bob</a></th>
    <td>x</td><td>7</td><td><a href="/group/9">Group: Hikers</a></td></tr></table></main>`;
  const r = parsePage(list, HTML, { url: 'https://bewelcome.org/forums' });
  const t = r.records.find((x) => x.type === 'forum_threads')!.data;
  assert.deepEqual([t.threadId, t.title, t.author, t.replies, t.groupId, t.groupName], [42, 'Hello there', 'bob', 7, 9, 'Hikers']);

  const page = `<main><h1>Hello there</h1><div id="post101"><a href="/members/bob">bob</a><time datetime="2026-01-02">Jan 2</time><p>First!</p></div>
    <div id="post102"><a href="/members/eve">eve</a><p>Second</p></div></main>`;
  const r2 = parsePage(page, HTML, { url: 'https://bewelcome.org/group/9/forum/s42/page2' });
  const posts = r2.records.filter((x) => x.type === 'forum_posts').map((x) => x.data);
  assert.deepEqual(posts.map((p) => [p.postId, p.author, p.threadId, p.groupId]), [[101, 'bob', 42, 9], [102, 'eve', 42, 9]]);
  assert.equal(posts[0].posted, '2026-01-02');
  assert.deepEqual(threadPath('/forums/s42'), { groupId: undefined, threadId: 42, page: 1 });
});

test('own profile is recorded only for self', () => {
  const html = '<main><h1>Alice</h1><p>Hi</p></main>';
  assert.ok(parsePage(html, HTML, { url: 'https://bewelcome.org/members/alice', self: 'Alice' }).records.some((r) => r.type === 'my_profile'));
  assert.ok(!parsePage(html, HTML, { url: 'https://bewelcome.org/members/bob', self: 'Alice' }).records.some((r) => r.type === 'my_profile'));
});

test('sitemap → links only', () => {
  const r = parsePage('<urlset><url><loc>https://bewelcome.org/faq</loc></url></urlset>', 'application/xml', { url: 'https://bewelcome.org/sitemap.xml' });
  assert.deepEqual(r.links, ['https://bewelcome.org/faq']);
  assert.equal(r.records.length, 0);
});
