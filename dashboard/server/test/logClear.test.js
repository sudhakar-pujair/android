/**
 * DELETE /api/logs/:kind clears one kind of log. It must only touch files that
 * match the kind's name pattern in the kind's own folders, and refuse while a
 * run is active.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { createLogRouter } from '../src/routes/logRoutes.js';

function setup({ running = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'logclear-'));
  const engine = fs.mkdtempSync(path.join(os.tmpdir(), 'logclear-engine-'));
  for (const d of ['booking', 'debug', 'srivani-log']) fs.mkdirSync(path.join(root, d));
  const put = (dir, name) => fs.writeFileSync(path.join(dir, name), 'x');
  put(path.join(root, 'booking'), 'run-1.log');
  put(path.join(root, 'booking'), 'run-2.log');
  put(path.join(root, 'booking'), 'notes.txt'); // not a log: must survive
  put(path.join(root, 'debug'), 'run-1.log');
  put(path.join(root, 'srivani-log'), 'srivani-payment-1.json');
  put(engine, 'srivani-payment.json');
  put(engine, 'package.json'); // unrelated engine file: must survive
  const app = express();
  app.use(
    '/api/logs',
    createLogRouter({ logRoot: () => root, markerDirs: () => [engine], isRunning: () => running })
  );
  const cleanup = () => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(engine, { recursive: true, force: true });
  };
  return { app, root, engine, cleanup };
}

test('clearing booking logs removes only booking *.log files', async () => {
  const { app, root, cleanup } = setup();
  try {
    const res = await request(app).delete('/api/logs/booking');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, deleted: 2, failed: 0 });
    assert.deepEqual(fs.readdirSync(path.join(root, 'booking')), ['notes.txt']);
    assert.deepEqual(fs.readdirSync(path.join(root, 'debug')), ['run-1.log']); // other kinds untouched
  } finally {
    cleanup();
  }
});

test('clearing the payment log removes the markers but not other engine files', async () => {
  const { app, root, engine, cleanup } = setup();
  try {
    const res = await request(app).delete('/api/logs/payment');
    assert.equal(res.status, 200);
    assert.equal(res.body.deleted, 2);
    assert.deepEqual(fs.readdirSync(engine), ['package.json']);
    assert.deepEqual(fs.readdirSync(path.join(root, 'srivani-log')), []);
  } finally {
    cleanup();
  }
});

test('clearing is refused while a run is active, and nothing is deleted', async () => {
  const { app, root, cleanup } = setup({ running: true });
  try {
    const res = await request(app).delete('/api/logs/debug');
    assert.equal(res.status, 409);
    assert.deepEqual(fs.readdirSync(path.join(root, 'debug')), ['run-1.log']);
  } finally {
    cleanup();
  }
});

test('an unknown kind is a 404, and clearing an empty folder is fine', async () => {
  const { app, cleanup } = setup();
  try {
    assert.equal((await request(app).delete('/api/logs/everything')).status, 404);
    await request(app).delete('/api/logs/debug');
    const again = await request(app).delete('/api/logs/debug');
    assert.deepEqual(again.body, { ok: true, deleted: 0, failed: 0 });
  } finally {
    cleanup();
  }
});

test('payment API logs and Srivani logs are listed and cleared as their own kinds', async () => {
  const { app, root, cleanup } = setup();
  try {
    fs.mkdirSync(path.join(root, 'payment-api-logs'));
    fs.writeFileSync(path.join(root, 'payment-api-logs', 'payment-api-capture-1.json'), '{}');
    fs.writeFileSync(path.join(root, 'srivani-log', 'srivani-attempt-1.json'), '{}');
    // markers archived by "Clear previous attempt" get a timestamp prefix
    fs.writeFileSync(path.join(root, 'srivani-log', '2026-11-12T00-01-12-079Z-srivani-attempt.json'), '{}');
    fs.writeFileSync(path.join(root, 'srivani-log', '2026-11-12T00-01-12-079Z-srivani-payment.json'), '{}');
    const list = (await request(app).get('/api/logs')).body;
    assert.deepEqual(list.payapi.map((f) => f.name), ['payment-api-capture-1.json']);
    // srivani-log: attempts under "srivani", payment markers stay under "payment" only.
    assert.deepEqual(list.srivani.map((f) => f.name).sort(), [
      '2026-11-12T00-01-12-079Z-srivani-attempt.json',
      'srivani-attempt-1.json',
    ]);
    assert.ok(list.payment.some((f) => f.name === 'srivani-payment-1.json'));
    assert.ok(list.payment.some((f) => f.name === '2026-11-12T00-01-12-079Z-srivani-payment.json'));
    assert.deepEqual((await request(app).delete('/api/logs/payapi')).body, { ok: true, deleted: 1, failed: 0 });
    assert.deepEqual((await request(app).delete('/api/logs/srivani')).body, { ok: true, deleted: 2, failed: 0 });
    assert.deepEqual(fs.readdirSync(path.join(root, 'srivani-log')).sort(), [
      '2026-11-12T00-01-12-079Z-srivani-payment.json',
      'srivani-payment-1.json',
    ]);
  } finally {
    cleanup();
  }
});

test('DELETE /api/logs clears every kind, and is refused during a run', async () => {
  const { app, root, engine, cleanup } = setup();
  try {
    const res = await request(app).delete('/api/logs');
    assert.deepEqual(res.body, { ok: true, deleted: 5, failed: 0 });
    assert.deepEqual(fs.readdirSync(path.join(root, 'booking')), ['notes.txt']);
    assert.deepEqual(fs.readdirSync(engine), ['package.json']);
  } finally {
    cleanup();
  }
  const busy = setup({ running: true });
  try {
    assert.equal((await request(busy.app).delete('/api/logs')).status, 409);
    assert.deepEqual(fs.readdirSync(path.join(busy.root, 'debug')), ['run-1.log']);
  } finally {
    busy.cleanup();
  }
});

test('server logs: rotated files are deleted, the live access/error logs are emptied in place', async () => {
  const { app, root, cleanup } = setup();
  try {
    const dir = path.join(root, 'server');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'access.log'), 'line\n');
    fs.writeFileSync(path.join(dir, 'error.log'), '');
    fs.writeFileSync(path.join(dir, '20261101-0001-1-access.log'), 'old\n');
    const list = (await request(app).get('/api/logs')).body;
    assert.equal(list.server.length, 3);
    const res = await request(app).delete('/api/logs/server');
    assert.deepEqual(res.body, { ok: true, deleted: 2, failed: 0 }); // access emptied + rotated removed
    assert.deepEqual(fs.readdirSync(dir).sort(), ['access.log', 'error.log']);
    assert.equal(fs.statSync(path.join(dir, 'access.log')).size, 0);
  } finally {
    cleanup();
  }
});

test('the new archive folders are listed: logs/attempt under Srivani logs, logs/payment under Payment log', async () => {
  const { app, root, cleanup } = setup();
  try {
    fs.mkdirSync(path.join(root, 'attempt'));
    fs.mkdirSync(path.join(root, 'payment'));
    fs.writeFileSync(path.join(root, 'attempt', 'srivani-attempt-20261115-110609-89ed43e1.json'), '{}');
    fs.writeFileSync(path.join(root, 'payment', 'srivani-payment-20261115-110609-89ed43e1.json'), '{}');
    const list = (await request(app).get('/api/logs')).body;
    assert.ok(list.srivani.some((f) => f.name === 'srivani-attempt-20261115-110609-89ed43e1.json'));
    assert.ok(list.payment.some((f) => f.name === 'srivani-payment-20261115-110609-89ed43e1.json'));
    // older archives in srivani-log are still listed too
    assert.ok(list.payment.some((f) => f.name === 'srivani-payment-1.json'));
    // and Clear all empties the new folders
    await request(app).delete('/api/logs');
    assert.deepEqual(fs.readdirSync(path.join(root, 'attempt')), []);
    assert.deepEqual(fs.readdirSync(path.join(root, 'payment')), []);
  } finally {
    cleanup();
  }
});
