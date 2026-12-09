/**
 * Pins the engine wording the home page depends on. The transcripts below are
 * the engine's verbose output (VERBOSE=1). If someone rewords an engine
 * message, these tests fail instead of the step bar silently going blank.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { RunSummary, summarizeLog } from '../src/runSummary.js';
import { createRunRouter, startedAtFromName } from '../src/routes/runRoutes.js';
import { RunState } from '../src/runState.js';

const RULE = '-'.repeat(63);
const QUOTA =
  'Available Quota (Current Day): 0 | Quota Release Time: 09:03:00 | Reporting Time: N/A | Payment Pending: 0 | Success: 691';

// A run that reaches the booking POST and is rejected (the user's real log).
const REJECTED = [
  '[01] 15:35:43.292 Loading booking data from the configured Google Sheet (CSV)...',
  '     -> Loaded 4 pilgrim(s) from the sheet.',
  '11-Nov-2026: 4 pilgrims; slot null (id=31); donation INR 40000; Darshan INR 2000; total INR 42000.',
  'Pilgrims to be submitted (4):',
  '  1  S RAJESWARI               57  Female  Aadhaar    669796461537',
  '[02] 15:35:44.165 Logging in as anand091987@gmail.com (POST /v1/authenticate)...',
  '     -> Login OK. Authenticated as userId 12998786.',
  '[03] 15:35:44.445 [prep 1/7] Account profile (/common/getUserDetail)...',
  '     -> Profile matches the authenticated account.',
  '[04] 15:35:44.664 [prep 2/7] Donor flag (/common/isDonorFlag)...',
  '     -> Donor flag fetched.',
  '[05] 15:35:44.731 [prep 3/7] SRIVANI quota summary (/dms/darshansummarySrivaniCurrentDay)...',
  RULE,
  QUOTA,
  RULE,
  '     -> Amounts OK: donation INR 40000 in [10000,49999]; price INR 500/person.',
  '[10] 15:35:45.249 Fetching payment gateways (GET /common/banks)...',
  '     -> ICICI gateway selected (pgId=11, from TTD).',
  '[11] 15:35:45.299 Measuring clock offset via NTP (time.google.com)...',
  '     -> NTP clock offset +5 ms (read-only; system clock unchanged).',
  '[12] 15:35:45.353 Preparation complete. Only /dms/continue and booking remain after the timer.',
  '     -> DNS resolver warmed for: tirupatibalaji.ap.gov.in, docs.google.com, securegw.paytm.in.',
  '     -> TTD server time now: 15:35:45 IST. /dms/continue opens (TTD quotaReleaseTime): 09:03:00 IST — 06:32:45 ago (TTD clock).',
  '     -> Release time 09:03:00 IST (server clock). /dms/continue target: release -100 ms.',
  '     -> Scheduled /dms/continue start has already arrived (server clock). Proceeding now.',
  '[13] 15:35:45.370 Fetching fresh quota snapshot at release time...',
  RULE,
  QUOTA,
  RULE,
  '[14] 15:35:45.539 Racing 10 concurrent /dms/continue requests (per-request timeout 30s)...',
  '[15] 15:35:45.722 /dms/continue racer 1 WON in 182 ms.',
  '     -> Quota-open gap: /dms/continue first succeeded 23565727 ms late vs published 09:03:00 IST (release +23565727 ms, TTD clock; measured after the response, so it includes ~1 network RTT).',
  '[16] 15:35:45.726 Starting POST /dms/srivaniCurrentDayDarshanBooking (attempt 1; local IST)...',
  '[17] 15:35:45.943 POST /dms/srivaniCurrentDayDarshanBooking (attempt 1): response received, HTTP 200; elapsed 217.0 ms (local IST).',
  '     -> Booking response received; attempt marker: srivani-attempt.json.',
  RULE,
  '',
  'BOOKING RESPONSE (srivani-response):',
  '',
  '{',
  '  "error": "Cannot book as quota exceeded"',
  '}',
  '',
  RULE,
  '[18] 15:35:45.950 Archived previous failed booking record to /Users/x/logs/srivani-log/a.json.',
  '[19] 15:35:45.950 Terminal outcome reached; markers archived to log.',
  'STOPPED: TTD rejected the booking; payment was not initiated. Review the response above.',
  'API capture saved: /Users/x/c.json (0 requests; 0 payment candidates).',
];

const feedAll = (s, lines) => lines.forEach((l) => s.feed(l));
const statuses = (s) => Object.fromEntries(s.steps.map((x) => [x.id, x.status]));

test('rejected booking: steps, quota, bank, result', () => {
  const s = new RunSummary();
  s.start(1);
  feedAll(s, REJECTED);
  s.finish(2);
  const snap = s.snapshot();

  assert.deepEqual(statuses(s), {
    signin: 'done',
    account: 'done',
    quota: 'done',
    release: 'done',
    reserve: 'done',
    book: 'failed',
    payment: 'skipped',
  });
  assert.equal(snap.username, 'anand091987@gmail.com');
  assert.equal(snap.userId, '12998786');
  assert.deepEqual(snap.bank, { name: 'ICICI', pgId: 11 });
  assert.deepEqual(snap.quota, {
    available: '0',
    releaseTime: '09:03:00',
    reporting: null,
    pending: '0',
    success: '691',
  });
  assert.equal(snap.clockOffsetMs, 5);
  assert.equal(snap.quotaOpenGapMs, 23565727);
  assert.equal(s.steps[3].status, 'done');
  assert.equal(s.steps[4].detail, 'Won in 182 ms');
  assert.equal(s.steps[5].detail, 'Rejected');
  assert.equal(snap.result.status, 'failed');
  assert.equal(snap.result.title, 'Booking not completed');
  assert.equal(
    snap.result.message,
    'TTD says: "Cannot book as quota exceeded". No payment was started.'
  );
  assert.equal(snap.running, false);
  assert.equal(snap.exitCode, 2);
});

test('the generic STOPPED line does not replace a specific failure', () => {
  const s = new RunSummary();
  s.start();
  feedAll(s, REJECTED);
  assert.equal(s.result.title, 'Booking not completed');
});

test('concise form of the booking response also works', () => {
  const s = new RunSummary();
  s.start();
  s.feed('BOOKING RESPONSE (srivani-response): Cannot book as quota exceeded');
  assert.equal(s.result.status, 'failed');
  assert.equal(s.result.ttdMessage, 'Cannot book as quota exceeded');
});

test('countdown while waiting for the release', () => {
  const s = new RunSummary();
  s.start();
  s.feed('[12] 15:00:00.000 Preparation complete. Only /dms/continue and booking remain after the timer.');
  assert.equal(s.steps[3].status, 'active');
  s.feed('     Remaining Time 00:12:03 (release 09:03:00 IST)');
  assert.equal(s.snapshot().countdown, '00:12:03');
  assert.equal(s.steps[3].detail, 'Opens in 00:12:03');
  s.feed('[13] 15:12:03.000 Fetching fresh quota snapshot at release time...');
  assert.equal(s.snapshot().countdown, null);
  assert.equal(s.steps[3].status, 'done');
});

test('N/A release time: waits for quota, then fires', () => {
  const s = new RunSummary();
  s.start();
  s.feed('     -> Remaining Time N/A (server did not report a quota release time); checking Available Quota before booking.');
  assert.equal(s.steps[3].detail, 'Waiting for quota to open');
  s.feed('     -> Poll 2: quotaCount=0 (need 4).');
  assert.match(s.steps[3].detail, /0 available/);
  s.feed('     -> Quota is available; will fire /dms/continue immediately.');
  assert.equal(s.steps[3].status, 'done');
});

test('success path: order id, payment steps, completion', () => {
  const s = new RunSummary();
  s.start();
  feedAll(s, REJECTED.slice(0, REJECTED.indexOf(RULE, 35)));
  s.feed(RULE);
  s.feed('');
  s.feed('BOOKING RESPONSE (srivani-response):');
  s.feed('');
  s.feed('{');
  s.feed('  "orderId": "DNI123456",');
  s.feed('  "amount": 42000');
  s.feed('}');
  s.feed('');
  s.feed(RULE);
  s.feed('Order ID: DNI123456');
  s.feed('[18] 15:36:00.000 Reading pilgrim details confirmed by the server...');
  s.feed('Booking request accepted by TTD. Payment is NOT yet done.');
  assert.equal(s.snapshot().orderId, 'DNI123456');
  assert.equal(s.steps[5].status, 'done');
  assert.equal(s.steps[6].status, 'active');
  s.feed('[19] 15:36:01.000 Order created. Opening the browser for ICICI checkout...');
  assert.match(s.steps[6].detail, /Opening the browser for ICICI checkout/);
  s.feed('Payment completion observed. Darshan receipt remains independently unverified; review it in TTD transaction history.');
  s.finish(0);
  assert.equal(s.result.status, 'success');
  assert.equal(s.steps[6].status, 'done');
  assert.ok(s.steps.every((x) => x.status === 'done'));
});

test('checkout links never reach the page', () => {
  const s = new RunSummary();
  s.start();
  s.feed('Booking request accepted by TTD. Payment is NOT yet done.');
  s.feed('     -> https://pay.example.com/checkout?token=SECRET123');
  assert.ok(!JSON.stringify(s.snapshot()).includes('SECRET123'));
  assert.match(s.snapshot().latest, /\(link hidden\)/);
});

test('rate limited race fails at the reserve step', () => {
  const s = new RunSummary();
  s.start();
  s.feed('[14] 15:00:00.000 Racing 10 concurrent /dms/continue requests (per-request timeout 30s)...');
  s.feed(RULE);
  s.feed('');
  s.feed('TTD RATE LIMIT RESPONSE (srivani-response):');
  s.feed('');
  s.feed('Racer 1:');
  s.feed('{');
  s.feed('  "error": "Too many hits. Please try after some time."');
  s.feed('}');
  s.feed(RULE);
  assert.equal(s.steps[4].status, 'failed');
  assert.equal(s.steps[5].status, 'skipped');
  assert.equal(s.result.title, 'Could not reserve a slot');
  assert.match(s.result.message, /Too many hits/);
});

test('/dms/continue not SUCCESS fails at the reserve step', () => {
  const s = new RunSummary();
  s.start();
  s.feed('[14] 15:00:00.000 Racing 3 concurrent /dms/continue requests (per-request timeout 30s)...');
  s.feed(RULE);
  s.feed('');
  s.feed('CONTINUE RESPONSE (dms/continue):');
  s.feed('');
  s.feed('{');
  s.feed('  "message": "INTERNAL_ERROR"');
  s.feed('}');
  s.feed(RULE);
  assert.equal(s.steps[4].status, 'failed');
  assert.match(s.result.message, /INTERNAL_ERROR/);
});

test('other errors: STOPPED fails the step that was running', () => {
  const s = new RunSummary();
  s.start();
  s.feed('[02] 15:00:00.000 Logging in as a@b.com (POST /v1/authenticate)...');
  s.feed('STOPPED: Login failed: bad credentials');
  assert.equal(s.steps[0].status, 'failed');
  assert.equal(s.steps[1].status, 'skipped');
  assert.equal(s.result.status, 'failed');
  assert.equal(s.result.message, 'Login failed: bad credentials');
});

test('UNKNOWN RESULT is reported as uncertain and not overwritten', () => {
  const s = new RunSummary();
  s.start();
  s.feed('[16] 15:00:00.000 Starting POST /dms/srivaniCurrentDayDarshanBooking (attempt 1; local IST)...');
  s.feed('UNKNOWN RESULT: Booking result is unknown. Check TTD transaction history before retrying.');
  s.feed('STOPPED: should not replace it');
  assert.equal(s.result.status, 'uncertain');
  assert.match(s.result.message, /Check TTD transaction history/);
});

test('payment outcomes other than success', () => {
  for (const [line, status] of [
    ['Gateway success observed, but TTD acknowledgement was not observed. Check TTD history.', 'uncertain'],
    ['Conflicting payment evidence requires review in TTD history. Do not repeat payment/booking.', 'uncertain'],
    ['Payment completion was not observed. Finish payment and confirm the order in TTD history.', 'pending'],
  ]) {
    const s = new RunSummary();
    s.start();
    s.feed('Booking request accepted by TTD. Payment is NOT yet done.');
    s.feed(line);
    s.finish(0);
    assert.equal(s.result.status, status, line);
  }
});

test('finish() with no outcome: exit 0, killed, error', () => {
  const a = new RunSummary(); a.start(); a.finish(0);
  assert.equal(a.result.status, 'pending');
  const b = new RunSummary(); b.start(); b.finish(null);
  assert.equal(b.result.status, 'stopped');
  const c = new RunSummary(); c.start(); c.finish(7);
  assert.equal(c.result.status, 'failed');
  assert.match(c.result.message, /code 7/);
});

test('summarizeLog reads a saved log (no exit code)', () => {
  const snap = summarizeLog(REJECTED.join('\n'));
  assert.equal(snap.result.status, 'failed');
  assert.equal(snap.username, 'anand091987@gmail.com');
  assert.equal(snap.bank.name, 'ICICI');
  assert.equal(summarizeLog('[01] 15:00:00.000 Logging in as a@b.com (POST /v1/authenticate)...').result.status, 'incomplete');
});

test('RunState keeps the summary in step with the transcript', () => {
  const st = new RunState();
  st.summary.start();
  st.append('[02] 15:00:00.000 Logging in as a@b.com (POST /v1/authenticate)...');
  st.append('     -> Login OK. Authenticated as userId 7.');
  assert.equal(st.summary.steps[0].status, 'done');
  st.finish(2);
  assert.equal(st.summary.running, false);
});

// ---- routes ----

test('startedAtFromName', () => {
  assert.equal(startedAtFromName('run-20261111-153545-218.log'), '2026-11-11T15:35:45.218+05:30');
  assert.equal(startedAtFromName('notes.txt'), null);
});

test('GET /api/run and /api/runs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runs-'));
  fs.mkdirSync(path.join(root, 'booking'), { recursive: true });
  fs.writeFileSync(path.join(root, 'booking', 'run-20261111-153545-218.log'), REJECTED.join('\n'));
  fs.writeFileSync(path.join(root, 'booking', 'run-20261110-090000-001.log'), '[01] 09:00:00.000 Logging in as z@z.com (POST /v1/authenticate)...\n');
  fs.writeFileSync(path.join(root, 'booking', 'ignore.txt'), 'x');

  const state = new RunState();
  state.summary.start();
  state.append('[02] 15:00:00.000 Logging in as a@b.com (POST /v1/authenticate)...');
  state.running = true;
  const app = express();
  app.use('/api', createRunRouter({ state, logRoot: () => root }));

  const live = await request(app).get('/api/run');
  assert.equal(live.status, 200);
  assert.equal(live.body.running, true);
  assert.equal(live.body.username, 'a@b.com');
  assert.equal(live.body.steps.length, 7);
  assert.equal(live.headers['cache-control'], 'no-store');

  const hist = await request(app).get('/api/runs');
  assert.deepEqual(hist.body.runs.map((r) => r.name), [
    'run-20261111-153545-218.log',
    'run-20261110-090000-001.log',
  ]);
  const first = hist.body.runs[0];
  assert.equal(first.result.status, 'failed');
  assert.equal(first.username, 'anand091987@gmail.com');
  assert.equal(first.bank, 'ICICI');
  assert.equal(first.startedAt, '2026-11-11T15:35:45.218+05:30');
  assert.equal(hist.body.runs[1].result.status, 'incomplete');
  assert.ok(!JSON.stringify(hist.body).includes('userId'));

  // no booking dir yet -> empty list, not an error
  const empty = express();
  empty.use('/api', createRunRouter({ state, logRoot: () => '/nonexistent/zz' }));
  assert.deepEqual((await request(empty).get('/api/runs')).body, { runs: [] });
});

test('a later quota snapshot (the one fetched 30 s before release) replaces the earlier numbers', () => {
  const s = new RunSummary();
  const feed = (text) => text.split('\n').forEach((line) => s.feed(line));
  feed(
    '[03] 10:00:01.000 [prep 3/7] Available quota check...\n' +
      'Available Quota (Current Day): 0 | Quota Release Time: 09:03:00 | Reporting Time: N/A | Payment Pending: 0 | Success: 691'
  );
  assert.equal(s.snapshot().quota.available, '0');
  feed(
    '     30 s to release: fetching live quota snapshot from server...\n' +
      'Available Quota (Current Day): 5 | Quota Release Time: 09:03:00 | Reporting Time: 09:00 | Payment Pending: 2 | Success: 700'
  );
  assert.deepEqual(s.snapshot().quota, {
    available: '5',
    releaseTime: '09:03:00',
    reporting: '09:00',
    pending: '2',
    success: '700',
  });
});

test('remaining time follows the countdown, then is N/A once the release has passed or when the server gives no release time', () => {
  const feed = (s, text) => text.split('\n').forEach((line) => s.feed(line));
  const a = new RunSummary();
  feed(a, '     Remaining Time 00:00:41 (release 09:03:00 IST)');
  assert.equal(a.snapshot().remaining, '00:00:41');
  feed(a, '     Remaining Time 00:00:40 (release 09:03:00 IST)');
  assert.equal(a.snapshot().remaining, '00:00:40');
  feed(a, 'Fetching fresh quota snapshot at release time...');
  assert.equal(a.snapshot().remaining, 'N/A');
  assert.equal(a.snapshot().countdown, null);
  // a run that starts after the release time has already passed
  const c = new RunSummary();
  feed(c, 'Scheduled /dms/continue start has already arrived; firing now.');
  assert.equal(c.snapshot().remaining, 'N/A');
  const b = new RunSummary();
  assert.equal(b.snapshot().remaining, null); // nothing reported yet
  feed(b, 'Remaining Time N/A (server did not report a quota release time); not waiting.');
  assert.equal(b.snapshot().remaining, 'N/A');
});
// ---- real Python engine transcripts (captured from the mocked e2e run) ----
const FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures');
function summarizeFixture(name, code) {
  const s = new RunSummary();
  s.start();
  for (const line of fs.readFileSync(path.join(FIXTURES, name), 'utf8').split('\n')) s.feed(line);
  s.finish(code);
  return s.snapshot();
}
test('python engine: sold-out preview stops at Release with the quota banner parsed', () => {
  const snap = summarizeFixture('python-soldout.txt', 2);
  assert.equal(snap.username, 'e2e.user@example.com');
  assert.equal(snap.quota.available, '0');
  assert.equal(snap.quota.success, '500');
  assert.equal(snap.quota.reporting, '04:00 PM');
  assert.deepEqual(snap.steps.map((s) => s.status), ['done', 'done', 'done', 'failed', 'skipped', 'skipped', 'skipped']);
  assert.equal(snap.result.status, 'failed');
  assert.match(snap.result.message, /sold out/);
});
test('python engine: mocked --submit run fills quota, offset, bank, release, reserve and book steps', () => {
  const snap = summarizeFixture('python-submit.txt', 0);
  assert.equal(snap.quota.available, '10');
  assert.equal(snap.bank.name, 'UNION');
  assert.equal(snap.clockOffsetMs, -106);
  assert.equal(snap.quotaOpenGapMs, -488);
  assert.equal(snap.orderId, 'ORD-E2E-1');
  assert.equal(snap.steps.find((s) => s.id === 'account').status, 'done');
  assert.equal(snap.steps.find((s) => s.id === 'release').status, 'done');
  assert.equal(snap.steps.find((s) => s.id === 'reserve').detail, 'Won in 3 ms');
  assert.equal(snap.steps.find((s) => s.id === 'book').status, 'done');
  assert.equal(snap.result.status, 'pending');
  assert.equal(snap.remaining, 'N/A');
});
test('python engine: prep step count and wording variants', () => {
  const s = new RunSummary();
  s.start();
  s.feed('[04] 14:02:18.605 [prep 1/8] Account profile (/common/getUserDetail)...');
  assert.equal(s.snapshot().steps[1].status, 'active');
  s.feed('[06] 14:02:18.607 [prep 3/8] SRIVANI quota summary (/dms/darshansummarySrivaniCurrentDay)...');
  assert.equal(s.snapshot().steps[2].status, 'active');
  s.feed('     -> TTD server clock offset refined to +12 ms (±30 ms). x');
  assert.equal(s.snapshot().clockOffsetMs, 12);
  s.feed('     -> 120 s to release: fetching live quota snapshot from server...');
  assert.equal(s.snapshot().remaining, 'N/A');
});
