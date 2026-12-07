/**
 * Rebuild every out/<type>.ndjson from the saved raw HTML without hitting the network.
 * Use after improving a parser:  npm run reparse [-- --out ./out]
 */
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { parsePage } from './parsers/index.ts';
import { Store } from './store.ts';

const { values } = parseArgs({ options: { out: { type: 'string', default: './out' } } });
const store = new Store(resolve(values.out!));
const self = store.loadState()?.self;
const entries = store.readIndex().filter((e) => e.sha1);

store.clearParsed();
let records = 0;
const done = new Set<string>();
for (const e of entries) {
  if (done.has(e.finalUrl)) continue;
  done.add(e.finalUrl);
  const parsed = parsePage(store.readRaw(e.sha1!), e.contentType, { url: e.finalUrl, self });
  records += store.write(parsed.records, e.finalUrl, e.fetchedAt);
}
console.log(`reparsed ${done.size} pages → ${records} records in ${store.dir}`);
