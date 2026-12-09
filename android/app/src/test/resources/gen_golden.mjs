// One-off generator for the Kotlin RunSummary golden files.
// Usage (from the repo root): node android/app/src/test/resources/gen_golden.mjs
// Feeds every fixtures/*.log through the dashboard's runSummary.js (the behaviour reference)
// and writes golden/<name>.json = { log: summarizeLog(text), run: { "0": ..., "2": ..., "130": ..., "null": ... } }.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunSummary, summarizeLog } from '../../../../../dashboard/server/src/runSummary.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures');
const golden = path.join(here, 'golden');
const START = 1700000000000;
fs.mkdirSync(golden, { recursive: true });
for (const file of fs.readdirSync(fixtures).filter((f) => f.endsWith('.log')).sort()) {
  const text = fs.readFileSync(path.join(fixtures, file), 'utf8');
  const run = {};
  for (const code of [0, 2, 130, null]) {
    const s = new RunSummary();
    s.start(START);
    for (const line of text.split('\n')) s.feed(line);
    s.finish(code);
    run[String(code)] = s.snapshot();
  }
  const out = { log: summarizeLog(text), run };
  fs.writeFileSync(path.join(golden, file.replace(/\.log$/, '.json')), JSON.stringify(out, null, 1) + '\n');
}
