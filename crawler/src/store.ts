import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Rec } from './parsers/index.ts';

export interface IndexEntry {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  sha1?: string;
  bytes: number;
  section?: string;
  parsers: string[];
  records: number;
  fetchedAt: string;
  note?: string;
}

export interface CrawlState {
  queue: string[];
  seen: string[];
  startedAt: string;
  self?: string;
}

/**
 * Output layout:
 *   out/raw/<sha1>.html      raw bodies (content-addressed)
 *   out/pages_index.ndjson   one line per fetch (url, status, sha1, parsers used, …)
 *   out/<type>.ndjson        parsed records, de-duplicated by (type, key) across runs
 *   out/state.json           frontier for --resume
 */
export class Store {
  private keys = new Set<string>();

  constructor(readonly dir: string) {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    this.loadKeys();
  }

  private loadKeys(): void {
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.ndjson') || f === 'pages_index.ndjson') continue;
      const type = f.slice(0, -'.ndjson'.length);
      for (const line of readFileSync(join(this.dir, f), 'utf8').split('\n')) {
        if (!line) continue;
        try {
          this.keys.add(`${type}\0${JSON.parse(line).key}`);
        } catch {}
      }
    }
  }

  saveRaw(body: string): string {
    const sha1 = createHash('sha1').update(body).digest('hex');
    const file = join(this.dir, 'raw', `${sha1}.html`);
    if (!existsSync(file)) writeFileSync(file, body);
    return sha1;
  }

  readRaw(sha1: string): string {
    return readFileSync(join(this.dir, 'raw', `${sha1}.html`), 'utf8');
  }

  index(entry: IndexEntry): void {
    appendFileSync(join(this.dir, 'pages_index.ndjson'), JSON.stringify(entry) + '\n');
  }

  /** Append records not seen before; returns how many were new. */
  write(records: Rec[], url: string, fetchedAt: string): number {
    let n = 0;
    for (const r of records) {
      const k = `${r.type}\0${r.key}`;
      if (this.keys.has(k)) continue;
      this.keys.add(k);
      const line = { key: r.key, url, fetchedAt, ...r.data };
      appendFileSync(join(this.dir, `${r.type}.ndjson`), JSON.stringify(line) + '\n');
      n++;
    }
    return n;
  }

  /** Remove parsed outputs (keeps raw/ and pages_index) — used by reparse. */
  clearParsed(): void {
    for (const f of readdirSync(this.dir)) {
      if (f.endsWith('.ndjson') && f !== 'pages_index.ndjson') rmSync(join(this.dir, f));
    }
    this.keys.clear();
  }

  readIndex(): IndexEntry[] {
    const p = join(this.dir, 'pages_index.ndjson');
    if (!existsSync(p)) return [];
    return readFileSync(p, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as IndexEntry);
  }

  loadState(): CrawlState | null {
    const p = join(this.dir, 'state.json');
    return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as CrawlState) : null;
  }

  saveState(state: CrawlState): void {
    const p = join(this.dir, 'state.json');
    writeFileSync(p + '.tmp', JSON.stringify(state));
    renameSync(p + '.tmp', p);
  }
}
