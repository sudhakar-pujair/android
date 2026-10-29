/**
 * Unit tests for the Apps Script reservation client (node:test).
 *
 * Stubs global fetch (as unit.test.js does for loadUsernames) to assert:
 *   - list() strips the password field
 *   - lock() maps a {ok:false, error:'already_locked'} body through
 *   - the action/username are sent as encoded query params
 *   - thrown-error messages never carry a username or password
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { list, lock, unlock, booked } from '../src/appsScript.js';

const URL_BASE = 'https://script.test/exec';

function stubFetch(handler) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = handler;
  return () => {
    globalThis.fetch = realFetch;
  };
}

test('list: strips the password field, keeps username/attempts', async () => {
  const restore = stubFetch(async (url) => {
    assert.equal(new URL(url).searchParams.get('action'), 'list');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        usernames: [
          { username: 'alice@x.com', password: 'secret', attempts: 3 },
          { username: 'bob@x.com', password: 'hunter2', attempts: 0 },
        ],
      }),
    };
  });
  try {
    const rows = await list(URL_BASE, { timeout: 5 });
    assert.deepEqual(rows, [
      { username: 'alice@x.com', attempts: 3 },
      { username: 'bob@x.com', attempts: 0 },
    ]);
    // Password must not survive anywhere.
    assert.ok(!JSON.stringify(rows).toLowerCase().includes('password'));
    assert.ok(!JSON.stringify(rows).includes('secret'));
  } finally {
    restore();
  }
});

test('lock: success returns {ok:true} and sends encoded params', async () => {
  const restore = stubFetch(async (url) => {
    const u = new URL(url);
    assert.equal(u.searchParams.get('action'), 'lock');
    assert.equal(u.searchParams.get('username'), 'alice@x.com');
    return { ok: true, status: 200, json: async () => ({ ok: true, action: 'locked' }) };
  });
  try {
    const res = await lock(URL_BASE, 'alice@x.com', { timeout: 5 });
    assert.deepEqual(res, { ok: true });
  } finally {
    restore();
  }
});

test('lock: maps already_locked through', async () => {
  const restore = stubFetch(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: false, error: 'already_locked' }),
  }));
  try {
    const res = await lock(URL_BASE, 'alice@x.com', { timeout: 5 });
    assert.deepEqual(res, { ok: false, error: 'already_locked' });
  } finally {
    restore();
  }
});

test('unlock / booked return {ok:true} on success', async () => {
  const seen = [];
  const restore = stubFetch(async (url) => {
    const u = new URL(url);
    seen.push({ action: u.searchParams.get('action'), tickets: u.searchParams.get('tickets') });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
  try {
    assert.deepEqual(await unlock(URL_BASE, 'alice@x.com', { timeout: 5 }), { ok: true });
    assert.deepEqual(await booked(URL_BASE, 'alice@x.com', 0, { timeout: 5 }), { ok: true });
    assert.equal(seen[0].action, 'unlock');
    assert.equal(seen[1].action, 'booked');
    assert.equal(seen[1].tickets, '0');
  } finally {
    restore();
  }
});

test('transport error throws without leaking username or password', async () => {
  const restore = stubFetch(async () => {
    throw new Error('network down');
  });
  try {
    await assert.rejects(
      () => lock(URL_BASE, 'alice@x.com', { timeout: 5 }),
      (err) => {
        assert.ok(!err.message.includes('alice@x.com'));
        assert.ok(!err.message.toLowerCase().includes('password'));
        return true;
      }
    );
  } finally {
    restore();
  }
});

test('non-2xx throws without leaking the username', async () => {
  const restore = stubFetch(async () => ({ ok: false, status: 500, json: async () => ({}) }));
  try {
    await assert.rejects(
      () => list(URL_BASE, { timeout: 5 }),
      (err) => {
        assert.ok(!err.message.includes('alice@x.com'));
        return true;
      }
    );
  } finally {
    restore();
  }
});
