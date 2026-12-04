/**
 * Regression tests for release-time resilience & sequential/slot fixes:
 *  1. _classifyContinueFailure & Client.continueNonceRace retry transient
 *     HTTP 502/503/504 gateway errors, socket timeouts/connect failures, and
 *     HTTP 401/403 responses (including count=1) until retryDeadline.
 *  2. Client.continueNonceRace supports parallel=false sequential pacing across
 *     [spreadFrom, spreadTo] and 500 ms "Too many hits" pause.
 *  3. prep_before_release preserves summary.slottime into payload.slotName
 *     (so Phase 3 does not block at release time), while T-30s refresh uses
 *     opts.noRetry and updates dynamic slots without overwriting fixed slotName.
 *  4. _submit_once honors the 8s retryGraceSeconds floor from race start when
 *     releaseTime already passed, caps Phase 3 fallback at timeout:2/noRetry,
 *     and continues if that fallback snapshot fails.
 *  5. stop_when_sold_out fails fast after release when released quota is 100%
 *     confirmed with 0 pending; releaseHasPassed honors server clockOffset.
 *  6. js/srivani-config.json carries prewarm-auto tuning defaults.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { Client, _classifyContinueFailure } from '../src/http.js';
import {
  prep_before_release,
  wait_for_release,
  _submit_once,
  releaseHasPassed,
} from '../src/srivaniBooking.js';

function istClock(offsetSeconds) {
  const ist = new Date(Date.now() + 19800 * 1000);
  const secOfDay = ist.getUTCHours() * 3600 + ist.getUTCMinutes() * 60 + ist.getUTCSeconds();
  const t = Math.max(0, Math.min(86399, secOfDay + offsetSeconds));
  const hh = String(Math.floor(t / 3600)).padStart(2, '0');
  const mm = String(Math.floor((t % 3600) / 60)).padStart(2, '0');
  const ss = String(t % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

test('_classifyContinueFailure retries 502/503/504, network timeouts, and HTTP 401/403, never pure neutral failures', () => {
  assert.deepEqual(
    _classifyContinueFailure([
      { status: 502, body: '<html>502 Bad Gateway</html>', reason: 'no usable nonce' },
      { status: null, body: null, reason: 'timeout' },
    ]),
    { retry: true, rateLimited: false, notOpen: false, gatewayError: true, networkError: true }
  );

  assert.equal(
    _classifyContinueFailure([
      { status: 503, body: '', reason: 'no usable nonce' },
      { status: 401, body: '{}', reason: 'no usable nonce' },
    ]).retry,
    true,
    'HTTP 401 does not suppress retry'
  );

  assert.equal(
    _classifyContinueFailure([
      { status: 401, body: '{"message":"Unauthorized"}', reason: 'no usable nonce' },
    ]).retry,
    true,
    'standalone HTTP 401 triggers retry until deadline'
  );

  assert.equal(
    _classifyContinueFailure([
      { status: 403, body: '<html><body>403 Forbidden</body></html>', reason: 'no usable nonce' },
    ]).retry,
    true,
    'non-early HTTP 403 triggers retry until deadline'
  );

  assert.equal(
    _classifyContinueFailure([
      { status: null, body: null, reason: 'cancelled: another attempt finished' },
      { status: 500, body: 'Internal Server Error', reason: 'no usable nonce' },
    ]).retry,
    false,
    'pure cancelled / non-gateway 500 does not trigger retry'
  );
});

test('Client.continueNonceRace retries round of HTTP 502 + socket timeout and succeeds on recovery', async (t) => {
  let callIndex = 0;
  t.mock.method(https, 'request', (options, cb) => {
    callIndex += 1;
    const idx = callIndex;
    const req = new EventEmitter();
    let timeoutCb = null;
    req.setTimeout = (_ms, fn) => {
      timeoutCb = fn;
      return req;
    };
    req.destroy = () => {};
    req.end = () => {
      if (idx === 3) {
        setTimeout(() => timeoutCb && timeoutCb(), 15);
        return;
      }
      setImmediate(() => {
        const res = new EventEmitter();
        res.headers = { date: new Date().toUTCString() };
        if (idx <= 2) {
          res.statusCode = 502;
          cb(res);
          res.emit('data', Buffer.from('<html><body>Sorry... Something went wrong...</body></html>'));
          res.emit('end');
          return;
        }
        res.statusCode = 200;
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify({ message: 'SUCCESS', paymentNonce: 'nonce-ok' })));
        res.emit('end');
      });
    };
    return req;
  });

  const client = new Client('tok-1');
  const nowSec = () => Date.now() / 1000;
  const result = await client.continueNonceRace({
    count: 3,
    perRequestTimeout: 4,
    retryDeadline: nowSec() + 5,
    serverNow: nowSec,
    parallel: true,
  });

  assert.equal(result.paymentNonce, 'nonce-ok');
  assert.ok(callIndex >= 4, `expected retry round after 502+timeout (got ${callIndex} hits)`);
});

test('Client.continueNonceRace with count=1 respects perRequestTimeout and retries HTTP 502', async (t) => {
  let hits = 0;
  let seenTimeout = null;
  t.mock.method(https, 'request', (options, cb) => {
    hits += 1;
    const idx = hits;
    const req = new EventEmitter();
    req.setTimeout = (ms) => {
      seenTimeout = ms;
      return req;
    };
    req.destroy = () => {};
    req.end = () => {
      setImmediate(() => {
        const res = new EventEmitter();
        res.headers = { date: new Date().toUTCString() };
        if (idx === 1) {
          res.statusCode = 502;
          cb(res);
          res.emit('data', Buffer.from('<html>Bad Gateway</html>'));
          res.emit('end');
          return;
        }
        res.statusCode = 200;
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify({ message: 'SUCCESS', paymentNonce: 'single-ok' })));
        res.emit('end');
      });
    };
    return req;
  });

  const client = new Client('tok-1');
  const nowSec = () => Date.now() / 1000;
  const result = await client.continueNonceRace({
    count: 1,
    perRequestTimeout: 4,
    retryDeadline: nowSec() + 5,
    serverNow: nowSec,
    parallel: true,
  });

  assert.equal(seenTimeout, 4000);
  assert.equal(hits, 2);
  assert.equal(result.paymentNonce, 'single-ok');
});

test('Client.continueNonceRace sequential mode honors spread schedule and backs off on rate limit', async () => {
  const c = new Client('tok-seq');
  const times = [];
  c._continueAttempt = async () => {
    times.push(Date.now());
    if (times.length === 1) {
      return {
        success: false,
        reason: 'rate-limited (Too many hits)',
        status: 200,
        body: '{"error":"Too many hits"}',
        elapsedMs: 5,
      };
    }
    return { success: true, data: { message: 'SUCCESS', paymentNonce: 'seq-nonce' }, elapsedMs: 5 };
  };
  const nowSec = () => Date.now() / 1000;
  const t0 = nowSec();
  const res = await c.continueNonceRace({
    count: 3,
    perRequestTimeout: 1,
    parallel: false,
    spreadFrom: t0 + 0.05,
    spreadTo: t0 + 0.25,
    serverNow: nowSec,
  });
  assert.equal(res.paymentNonce, 'seq-nonce');
  assert.equal(times.length, 2);
  assert.ok(times[1] - times[0] >= 450, 'backed off ~500 ms after Too many hits');
});

test('Client.continueNonceRace sequential mode retries past count on timeout + HTTP 502 until retryDeadline', async (t) => {
  let hits = 0;
  t.mock.method(https, 'request', (_options, cb) => {
    hits += 1;
    const idx = hits;
    const req = new EventEmitter();
    let timeoutCb = null;
    req.setTimeout = (_ms, fn) => {
      timeoutCb = fn;
      return req;
    };
    req.destroy = () => {};
    req.end = () => {
      if (idx === 1) {
        setTimeout(() => timeoutCb && timeoutCb(), 15);
        return;
      }
      setImmediate(() => {
        const res = new EventEmitter();
        res.headers = { date: new Date().toUTCString() };
        if (idx <= 3) {
          res.statusCode = 502;
          cb(res);
          res.emit('data', Buffer.from('<html><body>Sorry... Something went wrong...</body></html>'));
          res.emit('end');
          return;
        }
        res.statusCode = 200;
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify({ message: 'SUCCESS', paymentNonce: 'seq-recovered' })));
        res.emit('end');
      });
    };
    return req;
  });

  const c = new Client('tok-seq-502');
  const nowSec = () => Date.now() / 1000;
  const res = await c.continueNonceRace({
    count: 3,
    perRequestTimeout: 4,
    retryDeadline: nowSec() + 5,
    serverNow: nowSec,
    parallel: false,
    spreadFrom: nowSec() - 0.06,
    spreadTo: nowSec(),
  });
  assert.equal(res.paymentNonce, 'seq-recovered');
  assert.equal(hits, 4, 'retried sequentially past count=3 after timeout + 502s');
});

test('Client.continueNonceRace sequential mode retries HTTP 401 and non-early 403 until recovery or retryDeadline, and stops on non-transient 200', async () => {
  const nowSec = () => Date.now() / 1000;

  const deadlineClient = new Client('tok-seq-deadline');
  let deadlineHits = 0;
  deadlineClient._continueAttempt = async () => {
    deadlineHits += 1;
    return { success: false, reason: 'no usable nonce', status: 502, body: '<html>502</html>', elapsedMs: 5 };
  };
  await assert.rejects(
    () =>
      deadlineClient.continueNonceRace({
        count: 2,
        perRequestTimeout: 1,
        retryDeadline: nowSec() + 0.5,
        serverNow: nowSec,
        parallel: false,
      }),
    (err) => /within the retry window/.test(err.message)
  );
  assert.ok(deadlineHits >= 3, `expected sequential retries before deadline (got ${deadlineHits})`);

  const authClient = new Client('tok-seq-401-403');
  let authHits = 0;
  authClient._continueAttempt = async () => {
    authHits += 1;
    if (authHits === 1) {
      return { success: false, reason: 'no usable nonce', status: 401, body: '{"message":"Unauthorized"}', elapsedMs: 5 };
    }
    if (authHits === 2) {
      return { success: false, reason: 'no usable nonce', status: 403, body: '<html>Forbidden</html>', elapsedMs: 5 };
    }
    return { success: true, data: { message: 'SUCCESS', paymentNonce: 'seq-auth-recovered' }, elapsedMs: 5 };
  };
  const authRes = await authClient.continueNonceRace({
    count: 2,
    perRequestTimeout: 1,
    retryDeadline: nowSec() + 5,
    serverNow: nowSec,
    parallel: false,
  });
  assert.equal(authRes.paymentNonce, 'seq-auth-recovered');
  assert.equal(authHits, 3, 'HTTP 401 and non-early 403 continued into attempt 3 past count=2');

  const quotaClient = new Client('tok-seq-quota');
  let quotaHits = 0;
  quotaClient._continueAttempt = async () => {
    quotaHits += 1;
    return quotaHits === 1
      ? { success: false, reason: 'no usable nonce', status: 502, body: '<html>502</html>', elapsedMs: 5 }
      : { success: false, reason: 'no usable nonce', status: 200, body: '{"message":"QUOTA_EXCEEDED"}', elapsedMs: 5 };
  };
  await assert.rejects(() =>
    quotaClient.continueNonceRace({
      count: 2,
      perRequestTimeout: 1,
      retryDeadline: nowSec() + 5,
      serverNow: nowSec,
      parallel: false,
    })
  );
  assert.equal(quotaHits, 2, 'non-transient 200 stops sequential retries after count');
});

function makeBookingClient({ summary, summaryError = false, raceCapture = null }) {
  return {
    token: 'tok-abc',
    clockOffset: 0,
    calls: [],
    callOpts: [],
    async call(method, apiPath, _body, _nonce, opts) {
      this.calls.push(apiPath);
      this.callOpts.push({ path: apiPath, opts });
      if (apiPath === '/common/getUserDetail/U1') {
        return { userId: 'U1', userFirstName: 'A', userEmail: 'a@b.com', userPhoneMobile: '9999999999' };
      }
      if (apiPath === '/common/isDonorFlag') return false;
      if (apiPath === '/dms/darshansummarySrivaniCurrentDay') {
        if (summaryError) throw new Error('API connection/JSON response failed; stopped without retries.');
        return summary;
      }
      if (apiPath === '/eDonation/trustsandsubtrusts') {
        return { trusts: [{ trustId: 23, activeFlag: 1, trustName: 'SRIVANI Trust' }] };
      }
      if (apiPath === '/dms/getnoOfPersons/10000') return { NoOfPersons: '1' };
      if (apiPath === '/dms/validateAmount') return null;
      if (apiPath === '/common/getlinkstatus') return { enabled: true };
      if (apiPath === '/common/banks') return { bankList: [{ pgId: 1, paymentGatewayName: 'UNION' }] };
      if (apiPath === '/dms/srivaniCurrentDayDarshanBooking') return { orderId: 'ORD-1', darshanBookingPilgrimList: [] };
      throw new Error(`Unexpected path ${apiPath}`);
    },
    async continueNonceRace(opts) {
      if (raceCapture) raceCapture(opts);
      return { message: 'SUCCESS', paymentNonce: 'nonce-123' };
    },
  };
}

test('prep_before_release preserves summary.slottime so Phase 3 skips release-time blocking fetch and honors retry grace floor', async () => {
  const pastRel = istClock(-20);
  const summary = {
    quotaCount: 5,
    quotaReleaseTime: pastRel,
    slottime: '04:00 PM',
    minAmount: 10000,
    maxAmount: 49999,
    darshanAmount: 500,
  };
  let seenRaceOpts = null;
  const client = makeBookingClient({ summary, raceCapture: (o) => { seenRaceOpts = o; } });
  const payload = {
    userId: 'U1',
    noOfPersons: '1',
    donationAmount: 10000,
    darshanAmount: 500,
    totalAmount: 10500,
    slotId: 31,
    slotName: null,
    channelTypeId: 100002,
    darshanTypeId: 100077,
    darshanBookingPilgrimList: [{ piligrimName: 'A', piligrimAge: '30', piligrimGender: 'M', piligrimIdProofType: 1015, idProofNumber: '123456789012' }],
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srivani-test-'));
  const config = {
    payment_gateway: 'UNION',
    initiate_payment: false,
    indian_citizenship_declared: true,
    corpus_split_accepted: true,
    terms_accepted: true,
    continue_timeout_seconds: 4,
    continue_race_count: 3,
    continue_parallel: false,
  };

  try {
    await _submit_once(
      config,
      client,
      path.join(tmp, 'attempt.json'),
      path.join(tmp, 'payment.json'),
      payload,
      { useNtp: false }
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  assert.equal(payload.slotName, '04:00 PM', 'slotName populated from [prep 3/7] quota summary');
  const summaryHits = client.calls.filter((p) => p === '/dms/darshansummarySrivaniCurrentDay').length;
  assert.equal(summaryHits, 1, 'Phase 3 skipped redundant release-time blocking darshansummary call');
  assert.equal(seenRaceOpts.perRequestTimeout, 4);
  assert.equal(seenRaceOpts.parallel, false, 'continue_parallel: false forwarded to continueNonceRace');
  assert.ok(seenRaceOpts.retryDeadline - seenRaceOpts.serverNow() >= 7.0, '8s retry grace window applies from race start even after releaseTime passed');
});

test('Phase 3 fallback snapshot caps timeout at 2s/noRetry and still proceeds if snapshot fails', async () => {
  const ahead = istClock(1);
  let snapshotCall = 0;
  let seenRaceOpts = null;
  const seenCallOpts = [];
  const client = {
    token: 'tok-abc',
    clockOffset: 0,
    async call(method, apiPath, _body, _nonce, opts) {
      if (apiPath === '/common/getUserDetail/U1') {
        return { userId: 'U1', userFirstName: 'A', userEmail: 'a@b.com', userPhoneMobile: '9999999999' };
      }
      if (apiPath === '/common/isDonorFlag') return false;
      if (apiPath === '/dms/darshansummarySrivaniCurrentDay') {
        snapshotCall += 1;
        seenCallOpts.push(opts);
        if (snapshotCall === 1) {
          return { quotaCount: 1, quotaReleaseTime: ahead, slottime: null, minAmount: 10000, maxAmount: 49999, darshanAmount: 500 };
        }
        throw new Error('snapshot timed out');
      }
      if (apiPath === '/eDonation/trustsandsubtrusts') {
        return { trusts: [{ trustId: 23, activeFlag: 1, trustName: 'SRIVANI Trust' }] };
      }
      if (apiPath === '/dms/getnoOfPersons/10000') return { NoOfPersons: '1' };
      if (apiPath === '/dms/validateAmount') return null;
      if (apiPath === '/common/getlinkstatus') return { enabled: true };
      if (apiPath === '/common/banks') return { bankList: [{ pgId: 1, paymentGatewayName: 'UNION' }] };
      if (apiPath === '/dms/srivaniCurrentDayDarshanBooking') return { orderId: 'ORD-2', darshanBookingPilgrimList: [] };
      throw new Error(`Unexpected path ${apiPath}`);
    },
    async continueNonceRace(opts) {
      seenRaceOpts = opts;
      return { message: 'SUCCESS', paymentNonce: 'nonce-456' };
    },
  };
  const payload = {
    userId: 'U1',
    noOfPersons: '1',
    donationAmount: 10000,
    darshanAmount: 500,
    totalAmount: 10500,
    slotId: 31,
    slotName: null,
    channelTypeId: 100002,
    darshanTypeId: 100077,
    darshanBookingPilgrimList: [{ piligrimName: 'A', piligrimAge: '30', piligrimGender: 'M', piligrimIdProofType: 1015, idProofNumber: '123456789012' }],
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srivani-test-'));
  try {
    await _submit_once(
      {
        payment_gateway: 'UNION',
        initiate_payment: false,
        indian_citizenship_declared: true,
        corpus_split_accepted: true,
        terms_accepted: true,
      },
      client,
      path.join(tmp, 'attempt.json'),
      path.join(tmp, 'payment.json'),
      payload,
      { useNtp: false, leadMs: 0, warmLeadMs: 0, warmCount: 0, quotaRefresh: false }
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  assert.ok(seenRaceOpts, 'continueNonceRace still ran despite Phase 3 snapshot failure');
  assert.equal(payload.slotName, null);
  assert.deepEqual(seenCallOpts[1], { timeout: 2, noRetry: true });
});

test('wait_for_release T-30s refresh uses noRetry and updates dynamic slotName without touching fixed slotName', async () => {
  const config = { payment_gateway: 'UNION', initiate_payment: false };
  const ahead = istClock(3600);
  const dynamicPayload = { userId: 'U1', noOfPersons: 1, donationAmount: 10000, darshanAmount: 500, slotName: null };
  const prepClient = makeBookingClient({
    summary: { quotaCount: 1, quotaReleaseTime: ahead, slottime: '04:00 PM', minAmount: 10000, maxAmount: 49999, darshanAmount: 500 },
  });
  await prep_before_release(config, prepClient, dynamicPayload, { useNtp: false });
  assert.equal(dynamicPayload.slotName, '04:00 PM');

  let seenOpts = null;
  const snapClientUpdated = {
    async call(_m, _p, _b, _n, opts) {
      seenOpts = opts;
      return { quotaCount: 1, slottime: '05:00 PM' };
    },
  };
  await wait_for_release(istClock(1), 0, dynamicPayload, snapClientUpdated, 0, 0, 0, true, 30);
  assert.equal(dynamicPayload.slotName, '05:00 PM');
  assert.equal(seenOpts.noRetry, true);
  assert.ok(seenOpts.timeout >= 2 && seenOpts.timeout <= 30);

  const fixedPayload = { userId: 'U1', noOfPersons: 1, donationAmount: 10000, darshanAmount: 500, slotName: '06:00 PM' };
  const prepFixed = makeBookingClient({
    summary: { quotaCount: 1, quotaReleaseTime: ahead, slottime: '04:00 PM', minAmount: 10000, maxAmount: 49999, darshanAmount: 500 },
  });
  await prep_before_release(config, prepFixed, fixedPayload, { useNtp: false });
  await wait_for_release(istClock(1), 0, fixedPayload, snapClientUpdated, 0, 0, 0, true, 30);
  assert.equal(fixedPayload.slotName, '06:00 PM');
});

test('stop_when_sold_out fails fast after release and releaseHasPassed honors clockOffset', async () => {
  assert.equal(releaseHasPassed(istClock(5), 0), false);
  assert.equal(releaseHasPassed(istClock(5), 10), true, 'positive server clock offset advances release check');

  const client = makeBookingClient({
    summary: { quotaCount: 0, released: 500, success: 500, pending: 0, quotaReleaseTime: istClock(-600) },
  });
  const payload = { userId: 'U1', noOfPersons: 2, donationAmount: 20000, darshanAmount: 1000, slotName: null };
  await assert.rejects(
    () => prep_before_release({ stop_when_sold_out: true }, client, payload, { useNtp: false }),
    /already sold out/
  );
  assert.equal(client.calls.filter((p) => p === '/dms/darshansummarySrivaniCurrentDay').length, 1);
});

test('js/srivani-config.json adopts tuned continue defaults and disables warm-up', () => {
  const cfgPath = path.resolve(import.meta.dirname, '..', 'srivani-config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(cfg.continue_race_count, 3);
  assert.equal(cfg.continue_timeout_seconds, 30, `expected 30s, got ${cfg.continue_timeout_seconds}`);
  assert.equal(cfg.continue_lead_ms, 500);
  assert.equal(cfg.warm_count, 0);
});

test('startup preview prints explicit Reporting Time (slotName) fixed or Auto status line', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srivani-slot-print-'));
  const cfgPath = path.join(tmp, 'cfg.json');
  const scriptPath = path.resolve(import.meta.dirname, '..', 'src', 'srivaniBooking.js');
  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        darshan_date: 'today',
        darshan_price_per_person: 500,
        donation_per_person: 10000,
        indian_citizenship_declared: true,
        corpus_split_accepted: true,
        terms_accepted: true,
        booking_parameters: {
          slot_id: 31,
          slot_name: null,
          channel_type_id: 100002,
          darshan_type_id: 100077,
        },
        pilgrims: [
          {
            name: 'A',
            age: 30,
            gender: 'M',
            id_proof_type: 1015,
            id_proof_number: '123456789012',
          },
        ],
      })
    );

    const fixedOut = execFileSync(process.execPath, [scriptPath, '--config', cfgPath, '--slot-name', '04:00 PM', '--no-debug'], {
      encoding: 'utf8',
    });
    assert.match(fixedOut, /Reporting Time \(slotName\) fixed: 04:00 PM — will not read from the website\./);

    const autoOut = execFileSync(process.execPath, [scriptPath, '--config', cfgPath, '--no-debug'], {
      encoding: 'utf8',
    });
    assert.match(autoOut, /Reporting Time \(slotName\) Auto — will read slottime from the website\./);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
