/**
 * Contract check: every flag buildArgv can send is accepted by the Python
 * engine's own parse_cli (no network; a one-line python subprocess).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { buildArgv } from '../src/run.js';
import { PYTHON_BIN, ENGINE_DIR } from '../src/config.js';

const PREFIX = 6; // PYTHON_BIN -u -X utf8 -m srivani_booking
const engineReady = fs.existsSync(`${ENGINE_DIR}/srivani_booking/srivani_booking.py`);

function parse(flags) {
  const code =
    'import json,sys;from srivani_booking.srivani_booking import parse_cli;' +
    'print(json.dumps(vars(parse_cli(sys.argv[1:]))))';
  const r = spawnSync(PYTHON_BIN, ['-c', code, ...flags], { cwd: ENGINE_DIR, encoding: 'utf8' });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

test('engine parse_cli accepts every flag buildArgv can send, with matching values', { skip: !engineReady }, () => {
  const argv = buildArgv('js', 'A1', true, true, true, 2, 7, 'HDFC', 250, true, 45, '04:00 PM', false);
  const r = parse(argv.slice(PREFIX));
  assert.equal(r.status, 0, r.err);
  const a = JSON.parse(r.out);
  assert.equal(a.submit, true);
  assert.equal(a.tab, 'A1');
  assert.equal(a.config, 'srivani-config.json');
  assert.equal(a.no_ntp, true);
  assert.equal(a.show_aadhaar, true);
  assert.equal(a.continue_race_count, 7);
  assert.equal(a.lead_ms, 250);
  assert.equal(a.gateway, 'HDFC');
  assert.equal(a.quota_refresh_seconds, 45);
  assert.equal(a.slot_name, '04:00 PM');
  assert.equal(a.continue_sequential, true);
});

test('engine parse_cli accepts --no-quota-refresh and the minimal argv', { skip: !engineReady }, () => {
  const off = buildArgv('js', 'A1', false, false, false, 2, null, null, null, false);
  const r = parse(off.slice(PREFIX));
  assert.equal(r.status, 0, r.err);
  assert.equal(JSON.parse(r.out).quota_refresh, false);
  const min = parse(buildArgv('js', 'A1', false, false, false, 2).slice(PREFIX));
  assert.equal(min.status, 0, min.err);
});
