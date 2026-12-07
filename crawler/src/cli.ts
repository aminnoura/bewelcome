import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { crawl } from './crawler.ts';
import { ALL_SECTIONS, type Section } from './scope.ts';

const HELP = `bewelcome crawler — snapshots bewelcome.org into JSON/NDJSON

usage: npm run crawl -- [options]

  --login              log in first (needs BW_USERNAME and BW_PASSWORD env vars;
                       optional BW_SELF=<username> if you log in with an e-mail)
  --sections a,b       limit to: ${ALL_SECTIONS.join(', ')}
                       (default: all; forums/groups/activities/me need --login)
  --max-pages N        stop after N pages (default 200, 0 = no limit)
  --delay-ms MS        pause between requests (default 2000, minimum 1000)
  --langs en,fr        newsletter translations to keep (default en)
  --resume             continue from out/state.json
  --out DIR            output directory (default ./out)
  -h, --help
`;

const { values } = parseArgs({
  options: {
    login: { type: 'boolean', default: false },
    sections: { type: 'string' },
    'max-pages': { type: 'string', default: '200' },
    'delay-ms': { type: 'string', default: '2000' },
    langs: { type: 'string', default: 'en' },
    resume: { type: 'boolean', default: false },
    out: { type: 'string', default: './out' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help) {
  console.log(HELP);
  process.exit(0);
}

const sections = new Set<Section>(
  values.sections ? (values.sections.split(',').map((s) => s.trim()) as Section[]) : ALL_SECTIONS,
);
for (const s of sections) {
  if (!ALL_SECTIONS.includes(s)) {
    console.error(`unknown section "${s}"\n\n${HELP}`);
    process.exit(2);
  }
}

let credentials: { username: string; password: string; self?: string } | undefined;
if (values.login) {
  const { BW_USERNAME, BW_PASSWORD, BW_SELF } = process.env;
  if (!BW_USERNAME || !BW_PASSWORD) {
    console.error('--login needs BW_USERNAME and BW_PASSWORD in the environment');
    process.exit(2);
  }
  credentials = { username: BW_USERNAME, password: BW_PASSWORD, self: BW_SELF };
}

const delayMs = Math.max(1000, Number(values['delay-ms']) || 2000);

crawl({
  outDir: resolve(values.out!),
  delayMs,
  maxPages: Number(values['max-pages']) || 0,
  resume: values.resume!,
  sections,
  langs: values.langs!.split(',').map((l) => l.trim().toLowerCase()).filter(Boolean),
  credentials,
  log: (m) => console.log(m),
}).catch((err) => {
  console.error(`error: ${(err as Error).message}`);
  process.exit(1);
});
