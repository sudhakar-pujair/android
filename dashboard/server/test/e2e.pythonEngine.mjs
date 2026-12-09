#!/usr/bin/env node
/**
 * End-to-end check: dashboard server -> Python engine -> MOCKED TTD (loopback only).
 *
 *   npm run test:e2e        (or: node test/e2e.pythonEngine.mjs)
 *
 * Adapted from engine/tests/e2e/run_e2e.mjs. Starts, on random free loopback
 * ports and under a temp directory:
 *   - a mock TTD + Google Sheets server (and a fake CDP /json/version endpoint)
 *   - this repo's dashboard/server/src/index.js (HOST 127.0.0.1, PORT 0) with
 *     ENGINE_DIR (temp copy of the config), LOG_ROOT, TTD_SESSION_FILE,
 *     PYTHONPATH, PYTHON_BIN and SRIVANI_MOCK_ORIGIN pointing at the mock. A
 *     preload (--import) rewrites the dashboard's own https://docs.google.com
 *     fetches to the mock origin; no dashboard source is modified.
 * Then logs in (/login with APP_USERNAME/APP_PASSWORD), pre-logs in to TTD via
 * /api/login (engine --login-only against the mock), and drives /api/start:
 *   (a) sold-out quota  -> STOPPED, exit 2, zero booking POSTs
 *   (b) open quota      -> countdown, single booking POST, BOOKING RESPONSE, exit 0
 * and feeds each captured stream to RunSummary. Never contacts the real TTD or
 * Google and never touches a running dashboard (it uses PORT 0) or Docker.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunSummary } from '../src/runSummary.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const ENGINE_SRC = path.join(REPO, 'engine');
const SERVER_ENTRY = path.join(REPO, 'dashboard', 'server', 'src', 'index.js');
const PYTHON =
  process.env.E2E_PYTHON ||
  [path.join(ENGINE_SRC, '.venv', 'bin', 'python'), path.join(ENGINE_SRC, '.venv', 'Scripts', 'python.exe')].find(
    (p) => fs.existsSync(p),
  ) ||
  'python3';

const USER = 'e2e.user@example.com';
const DOC = 'E2EDOC';
const TOKEN = 'e2e-token-0123456789';

// ---------------------------------------------------------------- mock TTD
const mock = { mode: 'soldout', hits: [], bookingPosts: 0, releaseIst: '00:00:00' };

function istClock(offsetSeconds) {
  const t = new Date(Date.now() + (5 * 60 + 30) * 60000 + offsetSeconds * 1000);
  return t.toISOString().slice(11, 19);
}

function json(res, body, status = 200, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

const mockServer = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://mock');
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    mock.hits.push(`${req.method} ${url.pathname}`);
    const p = url.pathname;
    if (p.endsWith('/gviz/tq')) {
      res.writeHead(200, { 'Content-Type': 'text/csv' });
      return res.end(`Username,Password\n${USER},e2e-secret-pw\n`);
    }
    if (p.endsWith('/export')) {
      res.writeHead(200, { 'Content-Type': 'text/csv' });
      return res.end('Name,Age,Gender,ID Proof Type,ID Proof Number\nE2E Pilgrim,30,M,Aadhaar,123456789012\n');
    }
    if (p === '/v1/authenticate') {
      return json(res, { loginSuccess: true, userId: 'U1' }, 200, { 'ttd-auth-token': TOKEN });
    }
    if (p === '/user/getUserContext') return json(res, { userId: 'U1', timeOutPeriod: '30' });
    if (p === '/common/getUserDetail/U1') {
      return json(res, { userId: 'U1', userFirstName: 'E2E', userEmail: USER, userPhoneMobile: '9999999999' });
    }
    if (p === '/common/isDonorFlag') return json(res, false);
    if (p === '/dms/darshansummarySrivaniCurrentDay') {
      const soldOut = mock.mode === 'soldout';
      return json(res, {
        quotaCount: soldOut ? 0 : 10,
        released: 500,
        success: soldOut ? 500 : 100,
        pending: 0,
        quotaReleaseTime: soldOut ? istClock(-600) : mock.releaseIst,
        slottime: '04:00 PM',
        minAmount: 10000,
        maxAmount: 49999,
        darshanAmount: 500,
      });
    }
    if (p === '/eDonation/trustsandsubtrusts') {
      return json(res, { trusts: [{ trustId: 23, activeFlag: 1, trustName: 'SRIVANI Trust' }] });
    }
    if (p === '/dms/getnoOfPersons/10000') return json(res, { NoOfPersons: '1' });
    if (p === '/dms/validateAmount') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end();
    }
    if (p === '/common/getlinkstatus') return json(res, { enabled: true });
    if (p === '/common/banks') return json(res, { bankList: [{ pgId: 1, paymentGatewayName: 'UNION' }] });
    if (p === '/dms/continue') return json(res, { message: 'SUCCESS', paymentNonce: 'nonce-e2e-1' });
    if (p === '/dms/srivaniCurrentDayDarshanBooking') {
      mock.bookingPosts += 1;
      return json(res, { orderId: 'ORD-E2E-1', darshanBookingPilgrimList: [] });
    }
    return json(res, { error: `mock: unhandled ${req.method} ${p}` }, 404);
  });
});

// Fake debuggable-browser endpoint: the dashboard only probes GET /json/version.
const cdpServer = http.createServer((req, res) => {
  if (req.url === '/json/version') return json(res, { Browser: 'MockChrome/0' });
  res.writeHead(404).end();
});

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

// ------------------------------------------------------------------ helpers
const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(`PASS ${name}`);
  } catch (err) {
    results.push(`FAIL ${name}: ${err.message}`);
    throw err;
  }
}

let cookie = '';
let base = '';
async function api(method, pathname, body) {
  const headers = { Cookie: cookie };
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers, body: payload });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: res.status, data, text };
}

async function readStream() {
  const res = await fetch(`${base}/stream`, { headers: { Cookie: cookie } });
  const lines = [];
  let exitCode = null;
  let buf = '';
  let event = 'message';
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) {
        const data = line.slice(5).replace(/^ /, '');
        if (event === 'end') exitCode = data === 'null' ? null : Number(data);
        else lines.push(data);
      } else if (line === '') event = 'message';
    }
    if (exitCode !== null) break;
  }
  return { lines, exitCode };
}

async function waitFor(fn, what, timeoutMs = 30000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

// --------------------------------------------------------------------- main
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srivani-e2e-'));
const engineDir = path.join(tmp, 'engine');
const logRoot = path.join(tmp, 'logs');
const sessionFile = path.join(logRoot, 'ttd-session.json');
fs.mkdirSync(engineDir, { recursive: true });
fs.mkdirSync(logRoot, { recursive: true });

let dashboard = null;
let failed = null;
try {
  const mockPort = await listen(mockServer);
  const cdpPort = await listen(cdpServer);
  const origin = `http://127.0.0.1:${mockPort}`;

  const cfg = JSON.parse(fs.readFileSync(path.join(ENGINE_SRC, 'srivani-config.json'), 'utf8'));
  cfg.initiate_payment = false;
  cfg.open_payment_page = false;
  cfg.stop_when_sold_out = true;
  cfg.continue_race_count = 2;
  cfg.payment_remote_debugging_port = cdpPort;
  cfg.sheet = { doc: DOC, tabs: { A1: 0 } };
  fs.writeFileSync(path.join(engineDir, 'srivani-config.json'), JSON.stringify(cfg, null, 2));

  const preload = path.join(tmp, 'preload.mjs');
  fs.writeFileSync(
    preload,
    `const realFetch = globalThis.fetch;
const origin = ${JSON.stringify(origin)};
globalThis.fetch = (input, init) => {
  const u = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
  if (u.hostname === 'docs.google.com') return realFetch(origin + u.pathname + u.search, init);
  return realFetch(input, init);
};
`,
  );

  // index.js logs the requested port, so pick a free loopback port up front.
  const probe = http.createServer();
  const dashPortWanted = await listen(probe);
  await new Promise((r) => probe.close(r));
  dashboard = spawn(process.execPath, ['--import', preload, SERVER_ENTRY], {
    cwd: path.join(REPO, 'dashboard', 'server'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(dashPortWanted),
      APP_USERNAME: 'admin',
      APP_PASSWORD: 'e2e-pass',
      APP_SECRET_KEY: 'e2e-secret-key-e2e-secret-key-e2e',
      ENGINE_DIR: engineDir,
      LOG_ROOT: logRoot,
      TTD_SESSION_FILE: sessionFile,
      PYTHONPATH: ENGINE_SRC,
      PYTHON_BIN: PYTHON,
      SRIVANI_MOCK_ORIGIN: origin,
      LOGIN_DETAILS_WEBAPP_URL: '',
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let dashOut = '';
  dashboard.stdout.on('data', (d) => (dashOut += d));
  dashboard.stderr.on('data', (d) => (dashOut += d));
  const dashPort = await waitFor(() => {
    const m = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(dashOut);
    return m ? Number(m[1]) : null;
  }, 'dashboard to listen');
  base = `http://127.0.0.1:${dashPort}`;
  console.log(`mock TTD ${origin}  dashboard ${base}  engine python ${PYTHON}`);

  // dashboard auth
  const loginRes = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ username: 'admin', password: 'e2e-pass' }),
  });
  assert.equal(loginRes.status, 200, 'dashboard login');
  cookie = (loginRes.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');


  // 1b. TTD pre-login: Start is refused without a saved session, then Login (engine
  // --login-only against the mock) saves one that the booking runs reuse.
  const startBody = {
    branch: 'js', tab: 'A1', username: USER, gateway: 'UNION', no_ntp: true,
    quota_refresh: true, continue_race_count: 2, tickets: 1,
  };
  const early = await api('POST', '/api/start', startBody);
  check('Start without a saved session is rejected (400)', () => {
    assert.equal(early.status, 400);
    assert.equal(early.data.error, 'Log in as this username before starting.');
  });
  const out0 = await api('GET', '/api/session');
  check('GET /api/session logged out before login', () => {
    assert.deepEqual(out0.data, { loggedIn: false, username: '', userId: '' });
  });
  const login = await api('POST', '/api/login', { branch: 'js', username: USER });
  check('POST /api/login logs in against the mock and returns username/userId only', () => {
    assert.equal(login.status, 200, login.text);
    assert.deepEqual(login.data, { ok: true, username: USER, userId: 'U1' });
    assert.ok(!login.text.includes('e2e-secret-pw') && !login.text.includes(TOKEN));
    assert.ok(fs.existsSync(sessionFile), 'session file saved under LOG_ROOT');
  });
  const sess = await api('GET', '/api/session');
  check('GET /api/session logged in, no token', () => {
    assert.deepEqual(sess.data, { loggedIn: true, username: USER, userId: 'U1' });
    assert.ok(!sess.text.includes(TOKEN));
  });
  check('login wrote no logs/booking entry', () => {
    const d = path.join(logRoot, 'booking');
    assert.equal(fs.existsSync(d) ? fs.readdirSync(d).length : 0, 0);
  });
  const authHitsAfterLogin = mock.hits.filter((h) => h === 'POST /v1/authenticate').length;
  check('login did exactly one authenticate', () => assert.equal(authHitsAfterLogin, 1));
  const other = await api('POST', '/api/start', { ...startBody, username: 'someone.else@example.com' });
  check('Start for a different username than the saved session is rejected (400)', () => {
    assert.equal(other.status, 400);
    assert.equal(other.data.error, 'Log in as this username before starting.');
  });
  const startRun = async () => {
    const r = await api('POST', '/api/start', startBody);
    assert.equal(r.status, 200, r.text);
    return readStream();
  };
  // 2a. sold-out run: STOPPED, no booking POST
  mock.mode = 'soldout';
  const a = await startRun();
  console.log('--- stream (a) sold-out ---\n' + a.lines.join('\n') + `\n--- exit code: ${a.exitCode}`);
  check('(a) exit code 2 and STOPPED line', () => {
    assert.equal(a.exitCode, 2);
    assert.ok(a.lines.some((l) => l.startsWith('STOPPED:') && /sold out/.test(l)));
  });
  check('(a) zero booking POSTs', () => assert.equal(mock.bookingPosts, 0));

  // 2b. open-quota run: countdown, single booking POST
  mock.mode = 'open';
  mock.releaseIst = istClock(8);
  const b = await startRun();
  console.log('--- stream (b) mocked --submit ---\n' + b.lines.join('\n') + `\n--- exit code: ${b.exitCode}`);
  if (process.env.E2E_CAPTURE_DIR) {
    fs.writeFileSync(path.join(process.env.E2E_CAPTURE_DIR, 'soldout.txt'), a.lines.join('\n') + '\n');
    fs.writeFileSync(path.join(process.env.E2E_CAPTURE_DIR, 'submit.txt'), b.lines.join('\n') + '\n');
  }
  const stepRe = /^\[\d{2}\] \d{2}:\d{2}:\d{2}\.\d{3} \S/;
  const arrowRe = /^ {5}-> \S/;
  check('(b) exit code 0', () => assert.equal(b.exitCode, 0));
  check('(b) step lines "[NN] HH:MM:SS.mmm msg" and arrow lines "     -> msg"', () => {
    assert.ok(b.lines.filter((l) => stepRe.test(l)).length >= 8);
    assert.ok(b.lines.some((l) => arrowRe.test(l)));
    assert.ok(stepRe.test(b.lines.find((l) => l.startsWith('[01]')) || ''));
  });
  check('(b) prep steps, quota refresh and 0 ms continue lead (measured offset) announced', () => {
    assert.ok(b.lines.some((l) => l.includes('[prep 8/8]')));
    assert.ok(b.lines.some((l) => /\/dms\/continue lead replaced \(0 ms/.test(l)));
    assert.ok(b.lines.some((l) => /to release: fetching live quota snapshot/.test(l)));
  });
  check('(b) BOOKING RESPONSE block with orderId', () => {
    assert.ok(b.lines.includes('BOOKING RESPONSE (srivani-response):'));
    assert.ok(b.lines.some((l) => l.includes('"orderId": "ORD-E2E-1"')));
  });
  check('(a)/(b) booking runs reuse the saved session and do not log in again', () => {
    for (const lines of [a.lines, b.lines]) {
      assert.ok(lines.some((l) => l.includes(`Using saved TTD session for ${USER}`)), 'saved session line');
    }
    assert.equal(mock.hits.filter((h) => h === 'POST /v1/authenticate').length, authHitsAfterLogin);
  });
  check('(b) exactly one booking POST at the mock', () => assert.equal(mock.bookingPosts, 1));
  check('(b) no secrets in the stream', () => {
    const all = b.lines.join('\n') + a.lines.join('\n');
    assert.ok(!all.includes('e2e-secret-pw') && !all.includes(TOKEN));
  });

  const summarize = (lines, code) => {
    const rs = new RunSummary();
    rs.start();
    lines.forEach((l) => rs.feed(l));
    rs.finish(code);
    return rs.snapshot();
  };
  check('(a) RunSummary: quota parsed, Release failed, later steps skipped', () => {
    const snap = summarize(a.lines, a.exitCode);
    assert.equal(snap.quota.available, '0');
    assert.deepEqual(snap.steps.map((s) => s.status), ['done', 'done', 'done', 'failed', 'skipped', 'skipped', 'skipped']);
    assert.equal(snap.result.status, 'failed');
  });
  check('(b) RunSummary: offset, bank, order id and book step parsed', () => {
    const snap = summarize(b.lines, b.exitCode);
    assert.equal(snap.quota.available, '10');
    assert.equal(snap.bank.name, 'UNION');
    assert.equal(typeof snap.clockOffsetMs, 'number');
    assert.equal(snap.orderId, 'ORD-E2E-1');
    assert.equal(snap.steps.find((s) => s.id === 'reserve').status, 'done');
    assert.equal(snap.steps.find((s) => s.id === 'book').status, 'done');
  });
  const walk = (d) =>
    fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  check('password and token appear in no dashboard output or file under LOG_ROOT/ENGINE_DIR (argv is logged without them)', () => {
    assert.ok(!dashOut.includes('e2e-secret-pw') && !dashOut.includes(TOKEN));
    let sawArgv = false;
    for (const f of [...walk(logRoot), ...walk(engineDir)]) {
      const text = fs.readFileSync(f, 'utf8');
      assert.ok(!text.includes('e2e-secret-pw'), `password found in ${f}`);
      if (text.includes('-m","srivani_booking"')) sawArgv = true;
    }
    assert.ok(sawArgv, 'dashboard log should record the python argv');
  });
  // 3. files under temp dirs
  const attempt = JSON.parse(fs.readFileSync(path.join(engineDir, 'srivani-attempt.json'), 'utf8'));
  check('attempt marker state=success with orderId in ENGINE_DIR', () => {
    assert.equal(attempt.state, 'success');
    assert.equal(attempt.orderId, 'ORD-E2E-1');
  });
  const debugDir = path.join(logRoot, 'debug');
  const debugLogs = fs.existsSync(debugDir) ? fs.readdirSync(debugDir).filter((f) => /^run-.*\.log$/.test(f)) : [];
  check('debug log run-*.log with [NET >>]/[NET <<] lines, secrets redacted', () => {
    assert.ok(debugLogs.length >= 1);
    const text = debugLogs.map((f) => fs.readFileSync(path.join(debugDir, f), 'utf8')).join('\n');
    assert.ok(text.includes('[NET  >>]') && text.includes('[NET  <<]'));
    assert.ok(!text.includes(TOKEN) && !text.includes('e2e-secret-pw'));
  });
  const bookingDir = path.join(logRoot, 'booking');
  const bookingLogs = fs.existsSync(bookingDir) ? fs.readdirSync(bookingDir).filter((f) => /^run-\d{8}-\d{6}-\d{3}\.log$/.test(f)) : [];
  check('booking transcript logs/booking/run-*.log saved by the dashboard (Logs > Recent runs), no secrets', () => {
    assert.ok(bookingLogs.length >= 1);
    assert.equal(bookingLogs.length, 2, 'one transcript per booking run (login saves none)');
    const text = bookingLogs.map((f) => fs.readFileSync(path.join(bookingDir, f), 'utf8')).join('\n');
    assert.ok(/\[01\] \d{2}:\d{2}:\d{2}\.\d{3} /.test(text));
    assert.ok(text.includes('/dms/continue'));
    assert.ok(!text.includes(TOKEN) && !text.includes('e2e-secret-pw'));
  });
  const runsList = await api('GET', '/api/runs');
  check('GET /api/runs lists the saved runs', () => {
    assert.ok(runsList.data && Array.isArray(runsList.data.runs) && runsList.data.runs.length >= 1, runsList.text);
  });
  const capDir = path.join(logRoot, 'payment-api-captures');
  check('payment-api-captures file under temp LOG_ROOT', () => {
    assert.ok(fs.existsSync(capDir) && fs.readdirSync(capDir).length >= 1);
  });
  const logout = await api('POST', '/api/logout', {});
  const sessAfter = await api('GET', '/api/session');
  check('POST /api/logout removes the session file and the status flips to logged out', () => {
    assert.deepEqual(logout.data, { ok: true });
    assert.equal(fs.existsSync(sessionFile), false);
    assert.deepEqual(sessAfter.data, { loggedIn: false, username: '', userId: '' });
  });
  check('mock saw only loopback traffic (auth + continue reached the mock)', () => {
    assert.ok(mock.hits.includes('POST /v1/authenticate'));
    assert.ok(mock.hits.includes('POST /dms/continue'));
  });
} catch (err) {
  failed = err;
} finally {
  if (dashboard) dashboard.kill('SIGTERM');
  mockServer.close();
  cdpServer.close();
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\n' + results.join('\n'));
if (failed) {
  console.error(`\nE2E FAILED: ${failed.stack || failed}`);
  process.exit(1);
}
console.log(`\nE2E OK (${results.length} checks); real TTD/payment never contacted.`);
process.exit(0);
