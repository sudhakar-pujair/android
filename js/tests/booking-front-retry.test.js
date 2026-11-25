/**
 * A booking POST that comes back as a fast HTML 502/503/504 was answered by
 * TTD's front end from a stored page. The booking application never saw it, so
 * the same request is resent. A slow reply, or a JSON body, is not resent:
 * that POST may already have created an order.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { Client, frontDidNotForward, BOOKING_FRONT_MAX_MS } from '../src/http.js';
import { FrontNotForwarded, UncertainResult } from '../src/errors.js';

const TOKEN = 'test-token-abc123';
const NONCE = 'nonce-1';
const PATH = '/dms/srivaniCurrentDayDarshanBooking';
const HTML = '<!DOCTYPE html><html><body>Something went wrong</body></html>';

function mockHttps(t, replies) {
  const rec = { calls: [] };
  let n = 0;
  t.mock.method(https, 'request', (options, cb) => {
    rec.calls.push(options);
    const reply = replies[Math.min(n, replies.length - 1)];
    n += 1;
    const res = new EventEmitter();
    res.statusCode = reply.status;
    res.headers = { 'content-type': reply.type || 'text/html', date: new Date().toUTCString() };
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      setTimeout(() => {
        cb(res);
        res.emit('data', Buffer.from(reply.body, 'utf8'));
        res.emit('end');
      }, reply.delayMs || 0);
    };
    return req;
  });
  return rec;
}

function clientWithFastGap() {
  const client = new Client(TOKEN);
  client.bookingFrontResends = 2;
  client.bookingFrontGapMs = 0;
  return client;
}

test('frontDidNotForward is only a fast HTML gateway page', () => {
  assert.equal(frontDidNotForward(502, 17, HTML), true);
  assert.equal(frontDidNotForward(503, 0, HTML), true);
  assert.equal(frontDidNotForward(504, 199, '<html>down</html>'), true);
  assert.equal(frontDidNotForward(502, BOOKING_FRONT_MAX_MS, HTML), false, '200 ms is slow enough to have reached TTD');
  assert.equal(frontDidNotForward(502, 17, '{"error":"quota exceeded"}'), false, 'JSON may be the booking application');
  assert.equal(frontDidNotForward(500, 17, HTML), false);
  assert.equal(frontDidNotForward(403, 17, HTML), false);
});

test('a fast HTML 502 is resent with the same nonce until the booking is accepted', async (t) => {
  const rec = mockHttps(t, [
    { status: 502, body: HTML },
    { status: 503, body: HTML },
    { status: 200, body: '{"orderId":"DNI1","message":"SUCCESS"}', type: 'application/json' },
  ]);
  const client = clientWithFastGap();
  const result = await client.call('POST', PATH, { slotId: 1 }, NONCE);
  assert.equal(result.orderId, 'DNI1');
  assert.equal(rec.calls.length, 3);
  for (const opt of rec.calls) {
    assert.equal(opt.path, PATH);
    assert.equal(opt.headers['x-payment-nonce'], NONCE);
  }
});

test('resends stop once the fast HTML page has been returned the allowed times', async (t) => {
  const rec = mockHttps(t, [{ status: 502, body: HTML }]);
  const client = clientWithFastGap();
  await assert.rejects(
    () => client.call('POST', PATH, { slotId: 1 }, NONCE),
    (err) => err instanceof FrontNotForwarded && /No order was created/.test(err.message)
  );
  assert.equal(rec.calls.length, 3, 'one send plus two resends');
});

test('a fast JSON 502 is not resent', async (t) => {
  const rec = mockHttps(t, [{ status: 502, body: '{"error":"quota exceeded"}', type: 'application/json' }]);
  const client = clientWithFastGap();
  await assert.rejects(
    () => client.call('POST', PATH, { slotId: 1 }, NONCE),
    (err) => err instanceof UncertainResult
  );
  assert.equal(rec.calls.length, 1);
});

test('a slow HTML 502 is not resent', async (t) => {
  const rec = mockHttps(t, [{ status: 502, body: HTML, delayMs: 220 }]);
  const client = clientWithFastGap();
  await assert.rejects(
    () => client.call('POST', PATH, { slotId: 1 }, NONCE),
    (err) => err instanceof UncertainResult && !(err instanceof FrontNotForwarded)
  );
  assert.equal(rec.calls.length, 1);
});
