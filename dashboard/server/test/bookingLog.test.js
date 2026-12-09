// The dashboard saves each run's engine transcript to
// <LOG_ROOT>/booking/run-<YYYYMMDD-HHMMSS-mmm>.log (the JS engine used to write
// it; the Python engine does not). Logs > Recent runs and GET /api/runs read it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { bookingLogStamp, openBookingLog, createRunner } from '../src/run.js';
import { startedAtFromName } from '../src/routes/runRoutes.js';
import { RunState } from '../src/runState.js';

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'booking-log-'));
}

test('bookingLogStamp is IST and matches the /api/runs file-name pattern', () => {
  // 2026-12-09T10:16:33.500Z = 15:46:33.500 IST
  const stamp = bookingLogStamp(Date.UTC(2026, 11, 9, 10, 16, 33, 500));
  assert.equal(stamp, '20261209-154633-500');
  assert.equal(startedAtFromName(`run-${stamp}.log`), '2026-12-09T15:46:33.500+05:30');
});

test('openBookingLog writes lines to <root>/booking/run-<stamp>.log', () => {
  const root = tmpRoot();
  const log = openBookingLog(root, Date.UTC(2026, 11, 9, 10, 16, 33, 500));
  assert.equal(log.path, path.join(root, 'booking', 'run-20261209-154633-500.log'));
  log.write('[01] 15:46:33.500 Loading booking data...');
  log.write('     -> Loaded 4 pilgrim(s) from the sheet.');
  log.close();
  log.write('ignored after close');
  assert.equal(
    fs.readFileSync(log.path, 'utf8'),
    '[01] 15:46:33.500 Loading booking data...\n     -> Loaded 4 pilgrim(s) from the sheet.\n'
  );
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(log.path).mode & 0o777, 0o600);
  }
});

test('openBookingLog never throws when the folder cannot be created', () => {
  const root = tmpRoot();
  const blocker = path.join(root, 'file');
  fs.writeFileSync(blocker, 'x');
  const log = openBookingLog(blocker); // <file>/booking cannot be a directory
  assert.equal(log.path, null);
  log.write('nothing');
  log.close();
});

test('a run started by the runner saves its stdout and stderr to the booking log', async () => {
  const root = tmpRoot();
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 4242;
  child.kill = () => true;
  const runner = createRunner(new RunState(), {
    spawn: () => child,
    ensureCheckoutBrowser: async () => ({ ok: true, error: null }),
    logRoot: () => root,
    lockState: { getLocked: () => null, clearLocked: () => {} },
    webappUrlFor: () => null,
    getLoginDetailsUrl: () => null,
  });
  // startRun(branch, tab, no_ntp, show_aadhaar, inject, inject_position, race, gateway, env)
  const res = await runner.startRun('js', 'A1', false, false, null, null, null, null, { TTD_PASSWORD: 'secret-pw' });
  assert.equal(res.ok, true, res.error);
  child.stdout.write('[01] 15:46:33.500 Loading booking data from the configured Google Sheet (CSV)...\n');
  child.stderr.write('a warning line\n');
  child.stdout.end('STOPPED: TTD rejected the booking; payment was not initiated.\n');
  child.stderr.end();
  await new Promise((r) => setImmediate(r));
  child.emit('exit', 2);
  child.emit('close', 2);
  const dir = path.join(root, 'booking');
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^run-\d{8}-\d{6}-\d{3}\.log$/);
  const text = fs.readFileSync(path.join(dir, files[0]), 'utf8');
  assert.match(text, /Loading booking data/);
  assert.match(text, /a warning line/);
  assert.match(text, /STOPPED: TTD rejected the booking/);
  assert.doesNotMatch(text, /secret-pw/);
});
