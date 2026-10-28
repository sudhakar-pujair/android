/**
 * Integration tests with supertest + injected fakes (node:test).
 *
 * Uses buildApp({ state, deps }) with a fresh RunState per test and fake
 * spawn / ensureCheckoutBrowser / sheet-fetch so no real Chrome or engine runs.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import request from 'supertest';

import { buildApp } from '../src/app.js';
import { RunState } from '../src/runState.js';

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

function makeDeps(overrides = {}) {
  const spawnCalls = [];
  const deps = {
    ensureCheckoutBrowser: async () => ({ ok: true, error: null }),
    spawn: (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      return new FakeChild();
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
    ...overrides,
  };
  return { deps, spawnCalls };
}

function freshApp(overrides) {
  const state = new RunState();
  const { deps, spawnCalls } = makeDeps(overrides);
  const app = buildApp({ state, deps });
  return { app, state, spawnCalls };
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
  const res = await agent.post('/api/start').send({ branch: 'js', tab: 'A1', username: 'alice@x.com' });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /no password configured/);
});

test('POST /api/start: bad race count -> 400 exact message', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  const res = await agent
    .post('/api/start')
    .send({ branch: 'js', tab: 'A1', username: 'alice@x.com', continue_race_count: 999 });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'Retry times must be an integer between 1 and 100');
});

test('POST /api/start: bad lead -> 400 exact message', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
  const res = await agent
    .post('/api/start')
    .send({ branch: 'js', tab: 'A1', username: 'alice@x.com', continue_lead_ms: -5 });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'continue lead (ms) must be an integer between 0 and 10000');
});

test('POST /api/start: success places TTD_* in env, never on argv', async () => {
  const { app, spawnCalls } = freshApp();
  const agent = await authedAgent(app);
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
  // Credentials present in child env.
  assert.equal(opts.env.TTD_USERNAME, 'alice@x.com');
  assert.equal(opts.env.TTD_PASSWORD, 'secret');
});

test('POST /api/start: 409 when a run is already in progress', async () => {
  const { app } = freshApp();
  const agent = await authedAgent(app);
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
