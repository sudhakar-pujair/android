/**
 * Tests for background TTD session keep-alive in the dashboard server.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { readSession, sessionMatches } from '../src/session.js';
import { createRunner } from '../src/run.js';
import { startSessionKeepAlive } from '../src/sessionKeepAlive.js';

function fakeChild(exitCode) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {};
  setImmediate(() => {
    child.exitCode = exitCode;
    child.emit('exit', exitCode);
  });
  return child;
}

test('readSession exposes lastActiveAt alongside createdAt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-ka-'));
  try {
    const file = path.join(dir, 'ttd-session.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        username: 'u@example.com',
        userId: '13077985',
        token: 'tok-1',
        createdAt: '2026-12-06T02:00:00.000Z',
        lastActiveAt: '2026-12-06T02:08:00.000Z',
      })
    );
    const s = readSession(file);
    assert.equal(s.createdAt, '2026-12-06T02:00:00.000Z');
    assert.equal(s.lastActiveAt, '2026-12-06T02:08:00.000Z');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runner.keepSessionAlive spawns --session-keepalive, preserves on transient error, clears only on exit 4', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-run-ka-'));
  try {
    const sessionFile = path.join(dir, 'ttd-session.json');
    const writeSess = () =>
      fs.writeFileSync(
        sessionFile,
        JSON.stringify({
          username: 'u@example.com',
          userId: '13077985',
          token: 'tok-1',
          createdAt: '2026-12-06T02:00:00.000Z',
        })
      );

    writeSess();
    let spawnedArgv = null;
    let nextExit = 0;
    const state = { running: false, lines: [] };
    const runner = createRunner(state, {
      sessionFile,
      spawn(cmd, args) {
        spawnedArgv = [cmd, ...args];
        return fakeChild(nextExit);
      },
    });

    // 1) Exit 0: succeeds
    const r0 = await runner.keepSessionAlive();
    assert.deepEqual(r0, { ok: true, expired: false });
    assert.ok(spawnedArgv.includes('--session-keepalive'));
    assert.ok(fs.existsSync(sessionFile));

    // 2) Exit 1: transient failure preserves session file
    nextExit = 1;
    const r1 = await runner.keepSessionAlive();
    assert.deepEqual(r1, { ok: false, transient: true });
    assert.ok(fs.existsSync(sessionFile));

    // 3) Exit 4: SESSION_REJECTED clears expired session file
    nextExit = 4;
    const r4 = await runner.keepSessionAlive();
    assert.deepEqual(r4, { ok: false, expired: true });
    assert.equal(fs.existsSync(sessionFile), false);

    // 4) Busy state skips cleanly
    writeSess();
    state.running = true;
    const rBusy = await runner.keepSessionAlive();
    assert.deepEqual(rBusy, { ok: false, skipped: 'busy' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('startSessionKeepAlive runs only when idle session exceeds maxIdleMs', async () => {
  let calls = 0;
  let fakeNow = Date.parse('2026-12-06T02:10:00.000Z');
  const session = {
    username: 'u@example.com',
    userId: '13077985',
    createdAt: '2026-12-06T02:00:00.000Z',
    lastActiveAt: '2026-12-06T02:05:00.000Z', // 5m ago at 02:10
  };
  const ka = startSessionKeepAlive({
    runner: {
      async keepSessionAlive() {
        calls += 1;
        return { ok: true };
      },
    },
    state: { running: false },
    maxIdleMs: 8 * 60 * 1000,
    checkEveryMs: 0,
    readSessionFn: () => session,
    nowFn: () => fakeNow,
  });

  // 5 minutes elapsed < 8m threshold -> fresh, skip
  const t1 = await ka.tick();
  assert.deepEqual(t1, { ran: false, reason: 'fresh' });
  assert.equal(calls, 0);

  // Advance to 9 minutes elapsed -> triggers keepSessionAlive
  fakeNow = Date.parse('2026-12-06T02:14:00.000Z');
  const t2 = await ka.tick();
  assert.equal(t2.ran, true);
  assert.equal(calls, 1);

  ka.stop();
});

test('tick skips when a run is active, no session, or no runner', async () => {
  const runner = { async keepSessionAlive() { throw new Error('should not run'); } };
  const session = { username: 'u', userId: '1', createdAt: '2000-01-01T00:00:00.000Z' };
  const running = startSessionKeepAlive({
    runner, state: { running: true }, checkEveryMs: 0, readSessionFn: () => session,
  });
  assert.deepEqual(await running.tick(), { ran: false, reason: 'running' });
  const none = startSessionKeepAlive({
    runner, state: { running: false }, checkEveryMs: 0, readSessionFn: () => null,
  });
  assert.deepEqual(await none.tick(), { ran: false, reason: 'no-session' });
  const noRunner = startSessionKeepAlive({
    runner: {}, state: { running: false }, checkEveryMs: 0, readSessionFn: () => session,
  });
  assert.deepEqual(await noRunner.tick(), { ran: false, reason: 'no-runner' });
});
test('tick runs at exactly the 8 minute default and dedupes an in-flight keep-alive', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const session = { username: 'u', userId: '1', lastActiveAt: '2026-12-06T02:00:00.000Z' };
  let fakeNow = Date.parse('2026-12-06T02:07:59.000Z');
  const ka = startSessionKeepAlive({
    runner: { async keepSessionAlive() { calls += 1; await gate; return { ok: true }; } },
    state: { running: false },
    checkEveryMs: 0,
    readSessionFn: () => session,
    nowFn: () => fakeNow,
  });
  assert.equal((await ka.tick()).reason, 'fresh');
  fakeNow = Date.parse('2026-12-06T02:08:00.000Z');
  const a = ka.tick();
  const b = ka.tick();
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(calls, 1);
  assert.equal(ra.ran, true);
  assert.equal(rb.ran, true);
  ka.stop();
});
test('keep-alive never touches state.lines', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-run-ka2-'));
  try {
    const sessionFile = path.join(dir, 'ttd-session.json');
    fs.writeFileSync(
      sessionFile,
      JSON.stringify({ username: 'u@example.com', userId: '1', token: 't', createdAt: '2026-12-06T02:00:00.000Z' })
    );
    const state = { running: false, lines: ['kept'] };
    const runner = createRunner(state, { sessionFile, spawn: () => fakeChild(0) });
    await runner.keepSessionAlive();
    assert.deepEqual(state.lines, ['kept']);
    assert.deepEqual(await runner.keepSessionAlive(), { ok: true, expired: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('readSession needs a token and never returns it; sessionMatches is case-insensitive', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-sess-'));
  try {
    const file = path.join(dir, 's.json');
    fs.writeFileSync(file, JSON.stringify({ username: 'U@x.com', userId: 7 }));
    assert.equal(readSession(file), null);
    fs.writeFileSync(file, JSON.stringify({ username: 'U@x.com', userId: 7, token: 'SECRET' }));
    const s = readSession(file);
    assert.equal(s.userId, '7');
    assert.ok(!JSON.stringify(s).includes('SECRET'));
    assert.equal(sessionMatches(s, ' u@X.COM '), true);
    assert.equal(sessionMatches(s, 'other@x.com'), false);
    assert.equal(sessionMatches(null, 'u@x.com'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
