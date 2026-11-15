/**
 * Every execution starts with fresh srivani-attempt.json / srivani-payment.json.
 * The previous run's markers are MOVED (not deleted): the attempt marker to
 * <logs>/attempt and the payment marker to <logs>/payment. Old markers (even an
 * in-flight "unknown" attempt or a payment record) never block the next run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareSubmissionFiles } from '../src/srivaniBooking.js';

test('previous markers move to logs/attempt and logs/payment, keeping their content', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'markers-'));
  const logs = path.join(dir, 'logs');
  process.env.LOG_ROOT = logs;
  const attempt = path.join(dir, 'srivani-attempt.json');
  const payment = path.join(dir, 'srivani-payment.json');
  fs.writeFileSync(attempt, JSON.stringify({ state: 'unknown', orderId: 'OLD-A' }));
  fs.writeFileSync(payment, JSON.stringify({ orderId: 'OLD-P' }));

  await prepareSubmissionFiles(attempt, payment);

  // Working files are clean (gone or an empty lock placeholder).
  for (const f of [attempt, payment]) {
    const size = fs.existsSync(f) ? fs.statSync(f).size : 0;
    assert.equal(size, 0, `${path.basename(f)} should be gone or an empty placeholder`);
  }
  // Old content is kept in the right folder.
  const a = fs.readdirSync(path.join(logs, 'attempt'));
  const p = fs.readdirSync(path.join(logs, 'payment'));
  assert.equal(a.length, 1);
  assert.equal(p.length, 1);
  assert.match(a[0], /^srivani-attempt-\d{8}-\d{6}-[0-9a-f]{8}\.json$/);
  assert.match(p[0], /^srivani-payment-\d{8}-\d{6}-[0-9a-f]{8}\.json$/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(logs, 'attempt', a[0]), 'utf8')).orderId, 'OLD-A');
  assert.equal(JSON.parse(fs.readFileSync(path.join(logs, 'payment', p[0]), 'utf8')).orderId, 'OLD-P');
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.LOG_ROOT;
});

test('a run with no earlier markers still works and archives nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'markers-'));
  process.env.LOG_ROOT = path.join(dir, 'logs');
  await prepareSubmissionFiles(path.join(dir, 'srivani-attempt.json'), path.join(dir, 'srivani-payment.json'));
  assert.equal(fs.existsSync(path.join(dir, 'logs', 'attempt')), false);
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.LOG_ROOT;
});

test('an existing marker that cannot be moved stops the run with a clear error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'markers-'));
  const logs = path.join(dir, 'logs');
  process.env.LOG_ROOT = logs;
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'attempt'), 'a file, not a folder'); // blocks mkdir
  const attempt = path.join(dir, 'srivani-attempt.json');
  fs.writeFileSync(attempt, JSON.stringify({ state: 'unknown' }));
  await assert.rejects(
    prepareSubmissionFiles(attempt, path.join(dir, 'srivani-payment.json')),
    /Could not move the previous srivani-attempt\.json/
  );
  assert.ok(fs.statSync(attempt).size > 0, 'the old marker is left untouched');
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.LOG_ROOT;
});

test('empty and failed markers are moved too, whatever they hold', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'markers-'));
  const logs = path.join(dir, 'logs');
  process.env.LOG_ROOT = logs;
  const attempt = path.join(dir, 'srivani-attempt.json');
  const payment = path.join(dir, 'srivani-payment.json');
  fs.writeFileSync(attempt, JSON.stringify({ state: 'failed' }));
  fs.writeFileSync(payment, ''); // empty
  await prepareSubmissionFiles(attempt, payment);
  assert.equal(fs.existsSync(attempt), false);
  assert.equal(fs.existsSync(payment), false);
  assert.equal(fs.readdirSync(path.join(logs, 'attempt')).length, 1);
  assert.equal(fs.readdirSync(path.join(logs, 'payment')).length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.LOG_ROOT;
});
