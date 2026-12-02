/**
 * Request time limit: the booking POST and every other TTD call use the client's
 * socket timeout (default 30 s), so a hung TTD reply cannot block a run forever.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { Client } from '../src/http.js';

test('booking POST and other calls are sent with the client socket timeout', async (t) => {
  const seen = {};
  t.mock.method(https, 'request', (o, cb) => {
    const req = new EventEmitter();
    req.setTimeout = (ms) => { seen[o.path] = ms; return req; };
    req.write = () => {}; req.destroy = () => {};
    req.end = () => setImmediate(() => {
      const res = new EventEmitter(); res.statusCode = 200; res.headers = { date: new Date().toUTCString() };
      cb(res); res.emit('data', Buffer.from('{"orderId":"X"}')); res.emit('end');
    });
    return req;
  });
  const c = new Client('tok');
  await c.call('POST', '/dms/srivaniCurrentDayDarshanBooking', { a: 1 }, 'n');
  await c.call('POST', '/dms/darshansummarySrivaniCurrentDay');
  assert.equal(seen['/dms/srivaniCurrentDayDarshanBooking'], 30000);
  assert.equal(seen['/dms/darshansummarySrivaniCurrentDay'], 30000);
});
