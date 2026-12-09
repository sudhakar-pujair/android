/**
 * Integration tests with supertest + injected fakes (node:test).
 *
 * Uses buildApp({ state, deps }) with a fresh RunState per test and fake
 * spawn / ensureCheckoutBrowser / sheet-fetch so no real Chrome or engine runs.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import request from 'supertest';

import { buildApp } from '../src/app.js';
import { RunState } from '../src/runState.js';
import { logger } from '../src/logging.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const TEST_LOG_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-int-logs-'));
const TEST_SESSION_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-int-session-'));
let sessionCounter = 0;

// A fake ChildProcess the fake spawn returns.
class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = null;
    this.stderr = null;
    this.exitCode = null;
    this.signalCode = null;
    this.killed = [];
  }
  kill(sig) {
    this.killed.push(sig);
    return true;
  }
}

// A fake Apps Script client recording calls. `lockResult` controls whether the
// next lock() succeeds or returns already_locked.
function makeFakeAppsScript({ listUsernames, lockResult } = {}) {
  const calls = [];
  const fake = {
    list: async () => {
      calls.push({ action: 'list' });
      // action=list already hides locked rows and strips passwords.
      return (listUsernames || ['alice@x.com', 'bob@x.com']).map((u) => ({
        username: u,
        attempts: 0,
      }));
    },
    lock: async (_url, username) => {
      calls.push({ action: 'lock', username });
      if (lockResult === 'already_locked') return { ok: false, error: 'already_locked' };
      return { ok: true };
    },
    unlock: async (_url, username) => {
      calls.push({ action: 'unlock', username });
      return { ok: true };
    },
    booked: async (_url, username, tickets) => {
      calls.push({ action: 'booked', username, tickets });
      return { ok: true };
    },
  };
  return { fake, calls };
}

// A fresh per-app lock-state holder so tests do not share the module global.
function makeFakeLockState() {
  const holder = { username: null, branch: null };
  return {
    setLocked: (u, b = null) => {
      holder.username = u;
      holder.branch = b;
    },
    getLocked: () => holder.username,
    getLockedBranch: () => holder.branch,
    clearLocked: () => {
      holder.username = null;
      holder.branch = null;
    },
    _holder: holder,
  };
}

function makeDeps(overrides = {}) {
  const spawnCalls = [];
  const { fake: appsScript, calls: appsScriptCalls } = makeFakeAppsScript(
    overrides.appsScriptOptions
  );
  const lockState = makeFakeLockState();
  // webappUrlFor is stubbed so the runner's booked/unlock hooks resolve a URL.
  const webappUrlFor = () => 'https://script.test/exec';
  const deps = {
    ensureCheckoutBrowser: async () => ({ ok: true, error: null }),
    spawn: (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      const child = new FakeChild();
      // Give the child a real readable stdout so the runner's readline-based
      // transcript reader (and the booking-success detection) exercises.
      child.stdout = new PassThrough();
      return child;
    },
    sheet: {
      loadUsernames: async () => ({
        accounts: [{ username: 'alice@x.com', password: 'secret' }],
      }),
      fetchRows: async () => [],
      resolveTabUrl: () => 'https://docs.google.com/spreadsheets/x/export?format=csv&gid=0',
      extractUpi: () => null,
      parsePilgrims: () => [],
    },
    appsScript,
    lockState,
    webappUrlFor,
    // Keep run transcripts out of the repo's real logs/booking.
    bookingLogRoot: () => TEST_LOG_ROOT,
    // Per-app saved-session file; existing start tests do not log in first.
    sessionFile: path.join(TEST_SESSION_DIR, `session-${++sessionCounter}.json`),
    requireSession: false,
    ...overrides,
  };
  return { deps, spawnCalls, appsScriptCalls, lockState };
}

function freshApp(overrides) {
  const state = new RunState();
  const { deps, spawnCalls, appsScriptCalls, lockState } = makeDeps(overrides);
  const app = buildApp({ state, deps });
  return { app, state, spawnCalls, appsScriptCalls, lockState };
}

/** Log in and lock `username` so the start guard is satisfied. */
async function lockUsername(agent, username = 'alice@x.com', branch = 'js') {
  const res = await agent.post('/api/lock').send({ branch, username });
  return res;
}

/** Log in and return a supertest agent carrying the session cookie. */
async function authedAgent(app) {
  const agent = request.agent(app);
  const res = await agent
    .post('/login')
    .set('Accept', 'application/json')
    .type('form')
    .send({ username: 'admin', password: 'changeme' });
  assert.equal(res.status, 200);
  return agent;
}

// ---------------- auth gate ----------------

test('unauth /api/* returns JSON 401', async () => {
  const { app } = freshApp();
  for (const url of ['/api/config/js', '/api/usernames/js', '/api/upi/js?tab=A1', '/api/pilgrims/js?tab=A1']) {
    const res = await request(app).get(url);
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { ok: false, error: 'authentication required' });
  }
  const start = await request(app).post('/api/start').send({});
  assert.equal(start.status, 401);
  const stop = await request(app).post('/api/stop').send({});
  assert.equal(stop.status, 401);
});

test('unauth /stream returns JSON 401', async () => {
  const { app } = freshApp();
  const res = await request(app).get('/stream');
  assert.equal(res.status, 401);
  assert.deepEqual(res.body, { ok: false, error: 'authentication required' });
});

test('unauth page GET redirects to /login?next=', async () => {
  const { app } = freshApp();
  const res = await request(app).get('/dashboard');
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/login?next=%2Fdashboard');
});

// ---------------- login ----------------

test('POST /login success (JSON) sets cookie and returns redirect', async () => {
  const { app } = freshApp();
  const res = await request(app)
    .post('/login')
    .set('Accept', 'application/json')
    .type('form')
    .send({ username: 'admin', password: 'changeme' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, redirect: '/' });
  assert.ok(res.headers['set-cookie']);
});

test('POST /login success honors a safe next', async () => {
  const { app } = freshApp();
  const res = await request(app)
    .post('/login')
    .set('Accept', 'application/json')
    .type('form')
    .send({ username: 'admin', password: 'changeme', next: '/dashboard' });
  assert.equal(res.body.redirect, '/dashboard');
});

test('POST /login ignores an unsafe next', async () => {
  const { app } = freshApp();
  const res = await request(app)
    .post('/login')
    .set('Accept', 'application/json')
    .type('form')
    .send({ username: 'admin', password: 'changeme', next: '//evil.com' });
  assert.equal(res.body.redirect, '/');
});

test('POST /login failure (JSON) returns 401', async () => {
  const { app } = freshApp();
  const res = await request(app)
    .post('/login')
    .set('Accept', 'application/json')
    .type('form')
    .send({ username: 'admin', password: 'wrong' });
  assert.equal(res.status, 401);
  assert.deepEqual(res.body, { ok: false, error: 'Invalid username or password.' });
});

// ---------------- /api/config ----------------

test('GET /api/config/js returns the config shape', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  const res = await agent.get('/api/config/js');
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.body.tabs));
  assert.ok(res.body.tabs.includes('A1'));
  assert.equal(res.body.supports_retry_count, true);
  assert.equal(res.body.supports_continue_lead, true);
  assert.deepEqual(res.body.gateways, ['UNION', 'ICICI', 'HDFC']);
  assert.equal(res.body.payment_gateway, 'UNION');
  // Values come from engine/srivani-config.json (python-engine defaults).
  assert.equal(res.body.continue_race_count, 3);
  assert.equal(res.body.continue_lead_ms, 0);
  assert.equal(res.body.quota_refresh_seconds, 120);
});

test('GET /api/config/bad returns 400', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  const res = await agent.get('/api/config/bad');
  assert.equal(res.status, 400);
  assert.match(res.body.error, /invalid branch/);
});

// ---------------- /api/start ladder ----------------

test('POST /api/start: empty body -> select a username', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  const res = await agent.post('/api/start').set('Accept', 'application/json').send({});
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { ok: false, error: 'select a username' });
});

test('POST /api/start: malformed JSON degrades to validation error (not raw 400)', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  const res = await agent
    .post('/api/start')
    .set('Content-Type', 'application/json')
    .send('{ this is not json');
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { ok: false, error: 'select a username' });
});

test('POST /api/start: invalid bank', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  const res = await agent.post('/api/start').send({ branch: 'js', tab: 'A1', gateway: 'WELLS', username: 'alice@x.com' });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { ok: false, error: 'invalid bank: WELLS' });
});

test('POST /api/start: unknown username', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  await lockUsername(agent, 'ghost@x.com');
  const res = await agent.post('/api/start').send({ branch: 'js', tab: 'A1', username: 'ghost@x.com' });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { ok: false, error: 'unknown username' });
});

test('POST /api/start: empty password', async () => {
  const { app } = freshApp({
    sheet: {
      loadUsernames: async () => ({ accounts: [{ username: 'alice@x.com', password: '' }] }),
      fetchRows: async () => [],
      resolveTabUrl: () => 'x',
      extractUpi: () => null,
      parsePilgrims: () => [],
    },
  });
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  const res = await agent.post('/api/start').send({ branch: 'js', tab: 'A1', username: 'alice@x.com' });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /no password configured/);
});

test('POST /api/start: bad race count -> 400 exact message', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  const res = await agent
    .post('/api/start')
    .send({ branch: 'js', tab: 'A1', username: 'alice@x.com', continue_race_count: 999 });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'Retry times must be an integer between 1 and 100');
});

test('POST /api/start: bad lead -> 400 exact message', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  const res = await agent
    .post('/api/start')
    .send({ branch: 'js', tab: 'A1', username: 'alice@x.com', continue_lead_ms: -5 });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'continue lead (ms) must be an integer between 0 and 10000');
});

test('POST /api/start: continue_parallel false adds --continue-sequential, anything else leaves argv alone', async () => {
  const argvFor = async (extra) => {
    const { app, spawnCalls } = freshApp();
    const agent = await authedAgent(app);
    await lockUsername(agent, 'alice@x.com');
    const res = await agent
      .post('/api/start')
      .send({ branch: 'js', tab: 'A1', username: 'alice@x.com', ...extra });
    assert.equal(res.status, 200);
    return [spawnCalls[0].cmd, ...spawnCalls[0].args];
  };
  assert.ok((await argvFor({ continue_parallel: false })).includes('--continue-sequential'));
  assert.ok(!(await argvFor({})).includes('--continue-sequential'));
  assert.ok(!(await argvFor({ continue_parallel: true })).includes('--continue-sequential'));
  assert.ok(!(await argvFor({ continue_parallel: 'false' })).includes('--continue-sequential'));
});
test('POST /api/start: success places TTD_* in env, never on argv', async () => {
  const { app, spawnCalls } = freshApp();
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  const res = await agent
    .post('/api/start')
    .send({ branch: 'js', tab: 'A1', username: 'alice@x.com', gateway: 'HDFC' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.equal(spawnCalls.length, 1);
  const { cmd, args, opts } = spawnCalls[0];
  const argv = [cmd, ...args];
  // Password/username never on argv.
  assert.ok(!argv.includes('alice@x.com'));
  assert.ok(!argv.some((a) => a === 'secret'));
  assert.ok(!argv.includes('--gateway') || argv[argv.indexOf('--gateway') + 1] === 'HDFC');
  // The engine is started verbose so the dashboard can build the step bar from
  // its numbered transcript (argv is unchanged; this is an env var).
  assert.equal(opts.env.VERBOSE, '1');
  // Credentials present in child env.
  assert.equal(opts.env.TTD_USERNAME, 'alice@x.com');
  assert.equal(opts.env.TTD_PASSWORD, 'secret');
});

test('POST /api/start: 409 when a run is already in progress', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  const first = await agent.post('/api/start').send({ branch: 'js', tab: 'A1', username: 'alice@x.com' });
  assert.equal(first.status, 200);
  const second = await agent.post('/api/start').send({ branch: 'js', tab: 'A1', username: 'alice@x.com' });
  assert.equal(second.status, 409);
  assert.deepEqual(second.body, { ok: false, error: 'a run is already in progress' });
});

test('POST /api/start: browser-ensure failure -> 400, no spawn', async () => {
  const { app, spawnCalls } = freshApp({
    ensureCheckoutBrowser: async () => ({ ok: false, error: 'no browser' }),
  });
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  const res = await agent.post('/api/start').send({ branch: 'js', tab: 'A1', username: 'alice@x.com' });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { ok: false, error: 'no browser' });
  assert.equal(spawnCalls.length, 0);
});

// ---------------- /api/stop ----------------

test('POST /api/stop: 409 when nothing running', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  const res = await agent.post('/api/stop').send({});
  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { ok: false, message: 'no run is in progress' });
});

test('POST /api/stop: 200 after a run started', async () => {
  const { app, state } = freshApp();
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  await agent.post('/api/start').send({ branch: 'js', tab: 'A1', username: 'alice@x.com' });
  // The fake child exits on SIGINT: emit exit after kill is called.
  const child = state.process;
  child.kill = (sig) => {
    child.killed = child.killed || [];
    child.killed.push(sig);
    child.exitCode = 130;
    setImmediate(() => child.emit('exit', 130));
    return true;
  };
  const res = await agent.post('/api/stop').send({});
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, message: 'stopped' });
});

// ---------------- /api/usernames (reservation list) ----------------

test('GET /api/usernames/js returns action=list usernames, no password field', async () => {
  const { app } = freshApp({
    appsScriptOptions: { listUsernames: ['alice@x.com', 'bob@x.com'] },
  });
  const agent = await authedAgent(app);
  const res = await agent.get('/api/usernames/js');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.usernames, ['alice@x.com', 'bob@x.com']);
  // No password field anywhere in the response.
  assert.ok(!JSON.stringify(res.body).toLowerCase().includes('password'));
  assert.ok(!JSON.stringify(res.body).includes('secret'));
});

// ---------------- /api/lock ----------------

test('POST /api/lock: success sets lock and returns ok', async () => {
  const { app, appsScriptCalls, lockState } = freshApp();
  const agent = await authedAgent(app);
  const res = await agent.post('/api/lock').send({ branch: 'js', username: 'alice@x.com' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.equal(lockState.getLocked(), 'alice@x.com');
  assert.ok(appsScriptCalls.some((c) => c.action === 'lock' && c.username === 'alice@x.com'));
});

test('POST /api/lock: missing username -> 400', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  const res = await agent.post('/api/lock').send({ branch: 'js' });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { ok: false, error: 'select a username' });
});

test('POST /api/lock: already_locked -> 409 and does NOT set lock', async () => {
  const { app, lockState } = freshApp({
    appsScriptOptions: { lockResult: 'already_locked' },
  });
  const agent = await authedAgent(app);
  const res = await agent.post('/api/lock').send({ branch: 'js', username: 'alice@x.com' });
  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { ok: false, error: 'already_locked' });
  assert.equal(lockState.getLocked(), null);
});

test('POST /api/lock: a different username first unlocks the previous, then locks the new', async () => {
  const { app, appsScriptCalls, lockState } = freshApp();
  const agent = await authedAgent(app);
  await agent.post('/api/lock').send({ branch: 'js', username: 'alice@x.com' });
  appsScriptCalls.length = 0; // focus on the swap
  const res = await agent.post('/api/lock').send({ branch: 'js', username: 'bob@x.com' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  // The fake saw unlock(alice) BEFORE lock(bob).
  const unlockIdx = appsScriptCalls.findIndex(
    (c) => c.action === 'unlock' && c.username === 'alice@x.com'
  );
  const lockIdx = appsScriptCalls.findIndex(
    (c) => c.action === 'lock' && c.username === 'bob@x.com'
  );
  assert.ok(unlockIdx >= 0, 'unlock(alice) was called');
  assert.ok(lockIdx >= 0, 'lock(bob) was called');
  assert.ok(unlockIdx < lockIdx, 'unlock happened before lock');
  assert.equal(lockState.getLocked(), 'bob@x.com');
});

// ---------------- /api/unlock ----------------

test('POST /api/unlock: releases the locked username via action=unlock and clears lock', async () => {
  const { app, appsScriptCalls, lockState } = freshApp();
  const agent = await authedAgent(app);
  await agent.post('/api/lock').send({ branch: 'js', username: 'alice@x.com' });
  assert.equal(lockState.getLocked(), 'alice@x.com');
  appsScriptCalls.length = 0; // focus on the release

  const res = await agent.post('/api/unlock').send({ branch: 'js' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.equal(lockState.getLocked(), null);
  assert.ok(
    appsScriptCalls.some((c) => c.action === 'unlock' && c.username === 'alice@x.com'),
    'unlock(alice) was called'
  );
});

test('POST /api/unlock: no-op (idempotent) when nothing is locked, does not call Apps Script', async () => {
  const { app, appsScriptCalls, lockState } = freshApp();
  const agent = await authedAgent(app);
  const res = await agent.post('/api/unlock').send({ branch: 'js' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.equal(lockState.getLocked(), null);
  assert.ok(!appsScriptCalls.some((c) => c.action === 'unlock'), 'no unlock call');
});

test('POST /api/unlock: 400 when the body names a different username than the lock', async () => {
  const { app, appsScriptCalls, lockState } = freshApp();
  const agent = await authedAgent(app);
  await agent.post('/api/lock').send({ branch: 'js', username: 'alice@x.com' });
  appsScriptCalls.length = 0;
  const res = await agent.post('/api/unlock').send({ branch: 'js', username: 'bob@x.com' });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { ok: false, error: 'not your reservation' });
  // The session's lock is untouched and no unlock was issued.
  assert.equal(lockState.getLocked(), 'alice@x.com');
  assert.ok(!appsScriptCalls.some((c) => c.action === 'unlock'), 'no unlock call');
});

test('POST /api/unlock: invalid branch -> 400', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  const res = await agent.post('/api/unlock').send({ branch: 'bad' });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /invalid branch/);
});

// ---------------- /api/start reservation guard ----------------

test('POST /api/start: 400 when the username is not the locked one', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  const res = await agent.post('/api/start').send({ branch: 'js', tab: 'A1', username: 'bob@x.com' });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { ok: false, error: 'lock the username first (click Save)' });
});

test('POST /api/start: 400 when no username is locked at all', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  const res = await agent.post('/api/start').send({ branch: 'js', tab: 'A1', username: 'alice@x.com' });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { ok: false, error: 'lock the username first (click Save)' });
});

// ---------------- run-end Login Details append ----------------

// A fake Login Details client recording the row it was asked to append.
function makeFakeLoginDetails({ fail = false } = {}) {
  const calls = [];
  const fake = {
    appendLoginDetails: async (url, row) => {
      calls.push({ url, row });
      if (fail) throw new Error('network down');
      return { ok: true };
    },
  };
  return { fake, calls };
}

// Wait a couple of macrotask turns so the runner's exit handler and the
// best-effort Login Details microtask have settled.
async function settle() {
  await new Promise((r) => setTimeout(r, 20));
}

test('run end: appends ONE Login Details row with hostname/username/tickets (exit 0)', async () => {
  const { fake: loginDetails, calls: loginCalls } = makeFakeLoginDetails();
  const { app, state } = freshApp({
    loginDetails,
    getLoginDetailsUrl: () => 'https://script.test/login-exec',
  });
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  await agent
    .post('/api/start')
    .send({ branch: 'js', tab: 'A1', username: 'alice@x.com', tickets: 4 });

  const child = state.process;
  child.emit('exit', 0);
  await settle();

  assert.equal(loginCalls.length, 1);
  const { url, row } = loginCalls[0];
  assert.equal(url, 'https://script.test/login-exec');
  assert.equal(row.username, 'alice@x.com');
  // Password comes from the child env the runner captured (Usernames fake).
  assert.equal(row.password, 'secret');
  assert.equal(row.tickets, 4);
  assert.equal(typeof row.hostname, 'string');
});

test('run end: appends the row on a non-zero exit code too', async () => {
  const { fake: loginDetails, calls: loginCalls } = makeFakeLoginDetails();
  const { app, state } = freshApp({
    loginDetails,
    getLoginDetailsUrl: () => 'https://script.test/login-exec',
  });
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  await agent
    .post('/api/start')
    .send({ branch: 'js', tab: 'A1', username: 'alice@x.com', tickets: 2 });

  const child = state.process;
  child.emit('exit', 2); // booking failure / rejected
  await settle();

  assert.equal(loginCalls.length, 1);
  assert.equal(loginCalls[0].row.tickets, 2);
  assert.equal(loginCalls[0].row.username, 'alice@x.com');
});

test('run end: fires at most once per run (a single exit = one row)', async () => {
  const { fake: loginDetails, calls: loginCalls } = makeFakeLoginDetails();
  const { app, state } = freshApp({
    loginDetails,
    getLoginDetailsUrl: () => 'https://script.test/login-exec',
  });
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  await agent
    .post('/api/start')
    .send({ branch: 'js', tab: 'A1', username: 'alice@x.com', tickets: 1 });

  const child = state.process;
  // Emit exit twice; the runner's guard must coalesce to a single append.
  child.emit('exit', 0);
  child.emit('exit', 0);
  await settle();

  assert.equal(loginCalls.length, 1);
});

test('run end: a Login Details write failure does not throw out of the exit handler', async () => {
  const { fake: loginDetails, calls: loginCalls } = makeFakeLoginDetails({ fail: true });
  const { app, state } = freshApp({
    loginDetails,
    getLoginDetailsUrl: () => 'https://script.test/login-exec',
  });
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  await agent
    .post('/api/start')
    .send({ branch: 'js', tab: 'A1', username: 'alice@x.com', tickets: 1 });

  const child = state.process;
  // If the best-effort append rethrew, emitting exit would surface here.
  assert.doesNotThrow(() => child.emit('exit', 0));
  await settle();
  assert.equal(loginCalls.length, 1); // it was attempted
});

test('run end: skips the append when LOGIN_DETAILS_WEBAPP_URL is unset', async () => {
  const { fake: loginDetails, calls: loginCalls } = makeFakeLoginDetails();
  const { app, state } = freshApp({
    loginDetails,
    getLoginDetailsUrl: () => undefined, // URL not configured
  });
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  await agent
    .post('/api/start')
    .send({ branch: 'js', tab: 'A1', username: 'alice@x.com', tickets: 1 });

  const child = state.process;
  child.emit('exit', 0);
  await settle();

  assert.equal(loginCalls.length, 0); // no append attempted
});

test('run end: the password never appears in a logged warning on append failure', async () => {
  const { fake: loginDetails } = makeFakeLoginDetails({ fail: true });
  const warnings = [];
  const originalWarning = logger.warning;
  logger.warning = (msg) => warnings.push(String(msg));
  try {
    const { app, state } = freshApp({
      loginDetails,
      getLoginDetailsUrl: () => 'https://script.test/login-exec',
    });
    const agent = await authedAgent(app);
    await lockUsername(agent, 'alice@x.com');
    await agent
      .post('/api/start')
      .send({ branch: 'js', tab: 'A1', username: 'alice@x.com', tickets: 1 });

    const child = state.process;
    child.emit('exit', 0);
    await settle();

    // A warning was logged for the failed append, but it carries no password.
    assert.ok(warnings.some((w) => /login details/i.test(w)));
    assert.ok(!warnings.some((w) => w.includes('secret')));
  } finally {
    logger.warning = originalWarning;
  }
});

// Booked no longer writes a Login Details row (the append moved to run end):
// the Booked button marks the username booked and clears the lock only.
test('POST /api/booked: does NOT append a Login Details row (append moved to run end)', async () => {
  const { fake: loginDetails, calls: loginCalls } = makeFakeLoginDetails();
  const { app, appsScriptCalls } = freshApp({
    loginDetails,
    getLoginDetailsUrl: () => 'https://script.test/login-exec',
  });
  const agent = await authedAgent(app);
  await agent.post('/api/lock').send({ branch: 'js', username: 'alice@x.com' });

  const res = await agent
    .post('/api/booked')
    .send({ branch: 'js', username: 'alice@x.com', tickets: 3 });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });

  // Booked still marks the username booked via Apps Script...
  assert.ok(appsScriptCalls.some((c) => c.action === 'booked' && c.username === 'alice@x.com'));
  // ...but it no longer triggers any Login Details append.
  assert.equal(loginCalls.length, 0);
});

// ---------------- runner booked / unlock ----------------

test('booking-success line fires action=booked and clears the lock', async () => {
  const { app, state, appsScriptCalls, lockState } = freshApp();
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  await agent.post('/api/start').send({ branch: 'js', tab: 'A1', username: 'alice@x.com' });
  assert.equal(lockState.getLocked(), 'alice@x.com');

  const child = state.process;
  // The engine prints this line on confirmed payment; the runner detects it.
  child.stdout.write('Payment completion observed.\n');
  // Let readline deliver the line and the best-effort booked call settle.
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(lockState.getLocked(), null);
  const bookedCall = appsScriptCalls.find((c) => c.action === 'booked');
  assert.ok(bookedCall, 'booked was called');
  assert.equal(bookedCall.username, 'alice@x.com');
  assert.equal(bookedCall.tickets, 0);
});

test('run finish (exit) unlocks a still-held lock', async () => {
  const { app, state, appsScriptCalls, lockState } = freshApp();
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  await agent.post('/api/start').send({ branch: 'js', tab: 'A1', username: 'alice@x.com' });
  assert.equal(lockState.getLocked(), 'alice@x.com');

  const child = state.process;
  child.emit('exit', 2); // non-booking terminal state
  // Allow the best-effort unlock microtask to run.
  await new Promise((r) => setImmediate(r));
  assert.equal(lockState.getLocked(), null);
  assert.ok(appsScriptCalls.some((c) => c.action === 'unlock' && c.username === 'alice@x.com'));
});

// ---------------- /stream ----------------

test('GET /stream: connected, id/data frames, keep-alive, resume, end', async () => {
  const { app, state } = freshApp();
  const agent = await authedAgent(app);

  // Seed a transcript and finish the run before connecting so the stream can
  // flush everything and end deterministically.
  state.lines = ['line one', 'line two', 'line three'];
  state.finished = true;
  state.exitCode = 0;

  const res = await agent.get('/stream').buffer(true).parse((r, cb) => {
    let data = '';
    r.on('data', (c) => (data += c));
    r.on('end', () => cb(null, data));
  });

  const text = res.body;
  assert.ok(text.startsWith(': connected\n\n'));
  assert.ok(text.includes('id: 1\ndata: line one\n\n'));
  assert.ok(text.includes('id: 2\ndata: line two\n\n'));
  assert.ok(text.includes('id: 3\ndata: line three\n\n'));
  assert.ok(text.includes('event: end\ndata: 0\n\n'));
});

test('GET /stream: resume via Last-Event-ID skips already-seen lines', async () => {
  const { app, state } = freshApp();
  const agent = await authedAgent(app);
  state.lines = ['a', 'b', 'c'];
  state.finished = true;
  state.exitCode = 0;

  const res = await agent
    .get('/stream')
    .set('Last-Event-ID', '2')
    .buffer(true)
    .parse((r, cb) => {
      let data = '';
      r.on('data', (c) => (data += c));
      r.on('end', () => cb(null, data));
    });

  const text = res.body;
  assert.ok(!text.includes('data: a'));
  assert.ok(!text.includes('data: b'));
  assert.ok(text.includes('id: 3\ndata: c\n\n'));
  assert.ok(text.includes('event: end\ndata: 0\n\n'));
});

// ---------------- service stop / restart ----------------
// A child that really "exits" when it is killed, like the engine does on SIGINT.
function killableSpawn() {
  const children = [];
  const spawn = () => {
    const child = new FakeChild();
    child.stdout = new PassThrough();
    child.kill = (sig) => {
      child.killed.push(sig);
      child.exitCode = 130;
      child.emit('exit', 130, null);
      return true;
    };
    children.push(child);
    return child;
  };
  return { spawn, children };
}
test('service shutdown during a booking: the run is stopped and the username released', async () => {
  const { spawn, children } = killableSpawn();
  const { app, state, appsScriptCalls, lockState } = freshApp({ spawn });
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  const started = await agent
    .post('/api/start')
    .send({ branch: 'js', tab: 'A1', username: 'alice@x.com' });
  assert.equal(started.status, 200);
  assert.equal(state.running, true);

  await app.locals.runner.shutdown();

  assert.deepEqual(children[0].killed, ['SIGINT']);
  assert.equal(state.running, false);
  assert.equal(lockState.getLocked(), null);
  const unlocks = appsScriptCalls.filter((c) => c.action === 'unlock');
  assert.deepEqual(unlocks, [{ action: 'unlock', username: 'alice@x.com' }]); // exactly once
});
test('service shutdown with a username locked but no run: the username is released', async () => {
  const { app, appsScriptCalls, lockState } = freshApp();
  const agent = await authedAgent(app);
  await lockUsername(agent, 'alice@x.com');
  assert.equal(lockState.getLocked(), 'alice@x.com');

  await app.locals.runner.shutdown();

  assert.equal(lockState.getLocked(), null);
  assert.deepEqual(
    appsScriptCalls.filter((c) => c.action === 'unlock'),
    [{ action: 'unlock', username: 'alice@x.com' }]
  );
});
test('service shutdown when idle does nothing', async () => {
  const { app, appsScriptCalls } = freshApp();
  await app.locals.runner.shutdown();
  assert.deepEqual(appsScriptCalls, []);
});

// ---------------- Clear previous attempt ----------------
test('POST /api/attempt/clear: unknown branch -> 400', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  const res = await agent.post('/api/attempt/clear').send({ branch: 'nope' });
  assert.equal(res.status, 400);
  assert.equal(res.body.ok, false);
});
test('POST /api/attempt/clear: refused (409) while a run is active, files untouched', async () => {
  const { app, state } = freshApp();
  const agent = await authedAgent(app);
  state.running = true;
  const res = await agent.post('/api/attempt/clear').send({ branch: 'js' });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /run is in progress/);
});
test('POST /api/attempt/clear: needs a login', async () => {
  const { app } = freshApp();
  const res = await request(app).post('/api/attempt/clear').send({ branch: 'js' });
  assert.equal(res.status, 401);
});

// ---------------- TTD login / logout / session ----------------
function writeSessionFile(file, extra = {}) {
  fs.writeFileSync(
    file,
    JSON.stringify({
      username: 'alice@x.com',
      userId: 42,
      token: 'TOKEN-SECRET',
      createdAt: '2026-01-01T00:00:00.000Z',
      ...extra,
    })
  );
}
/** Fake spawn whose login child exits via `onLogin(child, call)`; booking children stay running. */
function loginSpawn(onLogin) {
  const calls = [];
  const children = [];
  const spawn = (cmd, args, opts) => {
    const call = { cmd, args, opts };
    calls.push(call);
    const child = new FakeChild();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    children.push(child);
    if (args.includes('--login-only')) {
      setImmediate(() => onLogin(child, call));
    }
    return child;
  };
  return { spawn, calls, children };
}
function bookingEntries() {
  const dir = path.join(TEST_LOG_ROOT, 'booking');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}
test('GET /api/session: logged out, then logged in exposes no token', async () => {
  const sessionFile = path.join(TEST_SESSION_DIR, 'sess-get.json');
  const { app } = freshApp({ sessionFile });
  const agent = await authedAgent(app);
  let res = await agent.get('/api/session');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { loggedIn: false, username: '', userId: '' });
  writeSessionFile(sessionFile);
  res = await agent.get('/api/session');
  assert.deepEqual(res.body, { loggedIn: true, username: 'alice@x.com', userId: '42' });
  assert.ok(!JSON.stringify(res.body).includes('TOKEN-SECRET'));
  assert.equal('token' in res.body, false);
});
test('POST /api/login: success passes password via env only and saves no booking log', async () => {
  const sessionFile = path.join(TEST_SESSION_DIR, 'sess-login.json');
  const before = bookingEntries().length;
  const fake = loginSpawn((child) => {
    child.stdout.write('Logging in...\n');
    writeSessionFile(sessionFile);
    setTimeout(() => child.emit('exit', 0), 10);
  });
  const { app, state } = freshApp({ sessionFile, spawn: fake.spawn });
  const agent = await authedAgent(app);
  state.summary.start();
  const summaryBefore = JSON.stringify(state.summary.snapshot ? state.summary.snapshot() : null);
  const res = await agent.post('/api/login').send({ branch: 'js', username: 'alice@x.com' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, username: 'alice@x.com', userId: '42' });
  assert.ok(!JSON.stringify(res.body).includes('TOKEN-SECRET'));
  assert.ok(!JSON.stringify(res.body).includes('secret'));
  const call = fake.calls[0];
  const argv = [call.cmd, ...call.args];
  for (const flag of ['--login-only', '--session-file', sessionFile, '--no-debug']) {
    assert.ok(argv.includes(flag), `argv has ${flag}`);
  }
  assert.ok(!argv.some((a) => String(a).includes('secret')), 'password not on argv');
  assert.equal(call.opts.env.TTD_PASSWORD, 'secret');
  assert.equal(call.opts.env.TTD_USERNAME, 'alice@x.com');
  assert.equal(call.opts.env.TTD_SESSION_FILE, sessionFile);
  assert.equal(bookingEntries().length, before, 'login must not write logs/booking');
  assert.equal(state.running, false);
  assert.ok(state.lines.includes('Logging in...'));
  assert.equal(JSON.stringify(state.summary.snapshot ? state.summary.snapshot() : null), summaryBefore);
});
test('POST /api/login: failed login -> 400 with last output line; run summary untouched', async () => {
  const sessionFile = path.join(TEST_SESSION_DIR, 'sess-fail.json');
  const fake = loginSpawn((child) => {
    child.stdout.write('step one\nLogin failed: bad credentials\n');
    setTimeout(() => child.emit('exit', 2), 10);
  });
  const { app, state } = freshApp({ sessionFile, spawn: fake.spawn });
  const agent = await authedAgent(app);
  const pick = (b) => ({ result: b.result, steps: b.steps, latest: b.latest, running: b.running });
  const before = await agent.get('/api/run');
  const res = await agent.post('/api/login').send({ branch: 'js', username: 'alice@x.com' });
  assert.equal(res.status, 400);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.error, 'Login failed: bad credentials');
  assert.equal(fs.existsSync(sessionFile), false);
  const after = await agent.get('/api/run');
  assert.deepEqual(pick(after.body), pick(before.body));
});
test('POST /api/login: missing, unknown and passwordless usernames -> 400', async () => {
  const fake = loginSpawn(() => {});
  const { app } = freshApp({
    spawn: fake.spawn,
    sheet: {
      loadUsernames: async () => ({
        accounts: [
          { username: 'alice@x.com', password: 'secret' },
          { username: 'nopw@x.com', password: '' },
        ],
      }),
    },
  });
  const agent = await authedAgent(app);
  let res = await agent.post('/api/login').send({ branch: 'js' });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'select a username');
  res = await agent.post('/api/login').send({ branch: 'js', username: 'ghost@x.com' });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'unknown username');
  res = await agent.post('/api/login').send({ branch: 'js', username: 'nopw@x.com' });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'no password configured for that username');
  assert.equal(fake.calls.length, 0);
});
test('POST /api/login: 409 while a booking run is in progress', async () => {
  const fake = loginSpawn(() => {});
  const { app, state } = freshApp({ spawn: fake.spawn });
  const agent = await authedAgent(app);
  state.running = true;
  const res = await agent.post('/api/login').send({ branch: 'js', username: 'alice@x.com' });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /in progress/);
  assert.equal(fake.calls.length, 0);
});
test('POST /api/logout: clears the session, terminates an in-flight login, 409 while running', async () => {
  const sessionFile = path.join(TEST_SESSION_DIR, 'sess-logout.json');
  writeSessionFile(sessionFile);
  const fake = loginSpawn(() => {}); // login child never exits by itself
  const { app, state } = freshApp({ sessionFile, spawn: fake.spawn });
  const agent = await authedAgent(app);
  let res = await agent.post('/api/logout').send({});
  assert.deepEqual(res.body, { ok: true });
  assert.equal(fs.existsSync(sessionFile), false);
  // In-flight login is terminated by logout.
  const loginP = agent.post('/api/login').send({ branch: 'js', username: 'alice@x.com' }).then((r) => r);
  await new Promise((r) => setTimeout(r, 100));
  const child = fake.children[0];
  child.kill = (sig) => {
    child.killed.push(sig);
    child.exitCode = null;
    setImmediate(() => child.emit('exit', null));
    return true;
  };
  res = await agent.post('/api/logout').send({});
  assert.equal(res.status, 200);
  assert.deepEqual(child.killed, ['SIGINT']);
  const login = await loginP;
  assert.equal(login.status, 400);
  // 409 while a booking run is active.
  state.running = true;
  res = await agent.post('/api/logout').send({});
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'Stop the run before logging out.');
});
test('POST /api/start with requireSession: needs a session for the selected username', async () => {
  const sessionFile = path.join(TEST_SESSION_DIR, 'sess-start.json');
  const fake = loginSpawn(() => {});
  const { app, spawnCalls } = freshApp({ sessionFile, spawn: fake.spawn, requireSession: true });
  const agent = await authedAgent(app);
  await lockUsername(agent);
  const body = { branch: 'js', tab: 'A1', username: 'alice@x.com' };
  let res = await agent.post('/api/start').send(body);
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'Log in as this username before starting.');
  writeSessionFile(sessionFile, { username: 'bob@x.com' });
  res = await agent.post('/api/start').send(body);
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'Log in as this username before starting.');
  assert.equal(fake.calls.length, 0);
  // Matching (case-insensitive) session starts the run, reusing the saved session.
  writeSessionFile(sessionFile, { username: 'Alice@X.com' });
  res = await agent.post('/api/start').send(body);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const call = fake.calls[0];
  const i = call.args.indexOf('--session-file');
  assert.ok(i >= 0 && call.args[i + 1] === sessionFile);
  assert.ok(call.args.includes('--require-session'));
  assert.equal(call.opts.env.TTD_SESSION_FILE, sessionFile);
  void spawnCalls;
});
