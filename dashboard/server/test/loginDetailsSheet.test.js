/**
 * Unit tests for the Login Details web app client (node:test).
 *
 * Stubs global fetch (as appsScript.test.js does) to assert:
 *   - appendLoginDetails() sends hostname/username/password/tickets as encoded
 *     query params and returns {ok:true} on a {ok:true} body
 *   - a {ok:false, error} body is passed through
 *   - thrown-error messages never carry the username or password value
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { appendLoginDetails } from '../src/loginDetailsSheet.js';

const URL_BASE = 'https://script.test/exec';

function stubFetch(handler) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = handler;
  return () => {
    globalThis.fetch = realFetch;
  };
}

test('appendLoginDetails: success sends encoded params and returns {ok:true}', async () => {
  let seenUrl;
  const restore = stubFetch(async (url) => {
    seenUrl = new URL(url);
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
  try {
    const res = await appendLoginDetails(
      URL_BASE,
      { hostname: 'host-1', username: 'alice@x.com', password: 'secret', tickets: 3 },
      { timeout: 5 }
    );
    assert.deepEqual(res, { ok: true });
    assert.equal(seenUrl.searchParams.get('hostname'), 'host-1');
    assert.equal(seenUrl.searchParams.get('username'), 'alice@x.com');
    assert.equal(seenUrl.searchParams.get('password'), 'secret');
    assert.equal(seenUrl.searchParams.get('tickets'), '3');
  } finally {
    restore();
  }
});

test('appendLoginDetails: passes an {ok:false, error} body through', async () => {
  const restore = stubFetch(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: false, error: 'sheet not found' }),
  }));
  try {
    const res = await appendLoginDetails(
      URL_BASE,
      { hostname: 'h', username: 'alice@x.com', password: 'secret', tickets: 1 },
      { timeout: 5 }
    );
    assert.deepEqual(res, { ok: false, error: 'sheet not found' });
  } finally {
    restore();
  }
});

test('appendLoginDetails: transport error throws without leaking username/password', async () => {
  const restore = stubFetch(async () => {
    throw new Error('network down');
  });
  try {
    await assert.rejects(
      () =>
        appendLoginDetails(
          URL_BASE,
          { hostname: 'h', username: 'alice@x.com', password: 'secret', tickets: 1 },
          { timeout: 5 }
        ),
      (err) => {
        assert.ok(!err.message.includes('alice@x.com'));
        assert.ok(!err.message.includes('secret'));
        assert.ok(!err.message.toLowerCase().includes('password'));
        return true;
      }
    );
  } finally {
    restore();
  }
});

test('appendLoginDetails: non-2xx throws without leaking username/password', async () => {
  const restore = stubFetch(async () => ({ ok: false, status: 500, json: async () => ({}) }));
  try {
    await assert.rejects(
      () =>
        appendLoginDetails(
          URL_BASE,
          { hostname: 'h', username: 'alice@x.com', password: 'secret', tickets: 1 },
          { timeout: 5 }
        ),
      (err) => {
        assert.ok(!err.message.includes('alice@x.com'));
        assert.ok(!err.message.includes('secret'));
        return true;
      }
    );
  } finally {
    restore();
  }
});
