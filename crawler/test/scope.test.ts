import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALL_SECTIONS, decide, normalize, seeds, type ScopeCtx } from '../src/scope.ts';

const anon: ScopeCtx = { loggedIn: false, sections: new Set(ALL_SECTIONS) };
const me: ScopeCtx = { loggedIn: true, self: 'Alice', sections: new Set(ALL_SECTIONS) };
const ok = (p: string, c: ScopeCtx) => decide(normalize(p)!, c).ok;

test('normalize canonicalises host, slug, slash, query and hash', () => {
  assert.equal(normalize('http://www.bewelcome.org/forums/s123-Hello-world/#x')!.href, 'https://bewelcome.org/forums/s123');
  assert.equal(normalize('/communitynews?page=2&utm=x')!.href, 'https://bewelcome.org/communitynews?page=2');
  assert.equal(normalize('/communitynews?page=1')!.href, 'https://bewelcome.org/communitynews');
  assert.equal(normalize('/group/5/forum/s9-title/page2')!.href, 'https://bewelcome.org/group/5/forum/s9/page2');
  assert.equal(normalize('https://example.com/x'), null);
  assert.equal(normalize('mailto:a@b.c'), null);
});

test('public pages are allowed without login', () => {
  for (const p of ['/', '/faq', '/faq/2', '/about/thepeople', '/communitynews', '/safety/tips', '/sitemap.xml', '/newsletters/1'])
    assert.ok(ok(p, anon), p);
});

test('members-only sections need login', () => {
  for (const p of ['/forums', '/forums/s1', '/group/5', '/groups/featured', '/activities/12', '/conversation/3']) {
    assert.equal(ok(p, anon), false, p);
    assert.ok(ok(p, me), p);
  }
});

test('other members are never crawled; own profile is', () => {
  assert.equal(ok('/members/bob', me), false);
  assert.equal(ok('/members/bob/comments', me), false);
  assert.equal(ok('/members/alice', anon), false);
  assert.ok(ok('/members/alice', me));
  assert.ok(ok('/members/Alice/groups', me));
  assert.equal(ok('/members/alice/edit/en', me), false);
  assert.equal(ok('/members/alice/mydata', me), false);
  assert.equal(ok('/members/avatar/alice/72', me), false);
});

test('state-changing and sensitive URLs are blocked', () => {
  for (const p of [
    '/logout', '/login', '/forums/new', '/forums/s1/reply', '/group/5/join', '/activities/1/leave',
    '/activities/1/attendees/page/1', '/group/5/members', '/group/5/acceptmember/9', '/forums/subscriptions',
    '/conversation/3/report', '/conversations/with/bob', '/admin/groups/approval', '/mydata', '/trips/1',
    '/search/members', '/forums/member/bob', '/activity/4/download', '/img/x.png',
  ])
    assert.equal(ok(p, me), false, p);
});

test('newsletter translations limited to chosen languages', () => {
  assert.ok(ok('/newsletters/119/en', anon));
  assert.equal(ok('/newsletters/119/fr', anon), false);
  assert.ok(ok('/newsletters/119/fr', { ...anon, langs: ['en', 'fr'] }));
});

test('sections can be disabled', () => {
  const c: ScopeCtx = { ...me, sections: new Set(['faq']) };
  assert.ok(ok('/faq/2', c));
  assert.equal(ok('/forums', c), false);
});

test('seeds respect login', () => {
  assert.ok(seeds(anon).every((s) => !s.includes('/forums')));
  assert.ok(seeds(me).includes('https://bewelcome.org/forums'));
  assert.ok(seeds(me).includes('https://bewelcome.org/members/Alice'));
});
