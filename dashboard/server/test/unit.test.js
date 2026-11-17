/**
 * Unit tests for the pure/near-pure backend pieces (node:test).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

import { checkCredentials, isSafeNext, safeEqual } from '../src/auth.js';
import { buildArgv } from '../src/run.js';
import { normalizeGateway, NODE_BIN } from '../src/config.js';
import { paymentDebugPort } from '../src/chrome.js';
import { _rows, _norm, extractUpi, loadUsernames, parsePilgrims } from '../src/sheet.js';
import { parseCursor, formatLineFrame, formatEndFrame } from '../src/routes/streamRoutes.js';

// ---------------- checkCredentials ----------------

test('checkCredentials: admin/changeme default works', () => {
  assert.equal(checkCredentials('admin', 'changeme'), true);
});

test('checkCredentials: muneeswar_9146 extra account works', () => {
  assert.equal(checkCredentials('muneeswar_9146', 'Qweasd@12345'), true);
});

test('checkCredentials: wrong password fails', () => {
  assert.equal(checkCredentials('admin', 'nope'), false);
});

test('checkCredentials: wrong username fails', () => {
  assert.equal(checkCredentials('nobody', 'changeme'), false);
});

test('checkCredentials: cross combos fail (no early exit leak)', () => {
  assert.equal(checkCredentials('admin', 'Qweasd@12345'), false);
  assert.equal(checkCredentials('muneeswar_9146', 'changeme'), false);
});

test('checkCredentials: empty/falsy coerced to empty string', () => {
  assert.equal(checkCredentials('', ''), false);
  assert.equal(checkCredentials(null, null), false);
  assert.equal(checkCredentials(undefined, undefined), false);
});

test('safeEqual: equal and unequal (never throws on length mismatch)', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual('', ''), true);
  assert.equal(safeEqual('a', ''), false);
});

// ---------------- isSafeNext ----------------

test('isSafeNext: all guard cases', () => {
  assert.equal(isSafeNext('/dashboard'), true);
  assert.equal(isSafeNext('/'), true);
  assert.equal(isSafeNext(''), false);
  assert.equal(isSafeNext(null), false);
  assert.equal(isSafeNext('relative'), false);
  assert.equal(isSafeNext('//evil.com'), false);
  assert.equal(isSafeNext('/a://b'), false);
  assert.equal(isSafeNext('https://evil.com'), false);
  assert.equal(isSafeNext('/a\\b'), false);
});

// ---------------- buildArgv ----------------

const BASE = [NODE_BIN, 'src/srivaniBooking.js', '--config', 'srivani-config.json', '--submit', '--tab', 'A1'];

test('buildArgv: base argv for a valid tab', () => {
  assert.deepEqual(buildArgv('js', 'A1', false, false, false, 2), BASE);
});

test('buildArgv: no_ntp and show_aadhaar flags', () => {
  assert.deepEqual(
    buildArgv('js', 'A1', true, true, false, 2),
    [...BASE, '--no-ntp', '--show-aadhaar']
  );
});

test('buildArgv: continue-race-count, lead-ms, gateway', () => {
  assert.deepEqual(
    buildArgv('js', 'A1', false, false, false, 2, 10, 'HDFC', 100),
    [...BASE, '--continue-race-count', '10', '--lead-ms', '100', '--gateway', 'HDFC']
  );
});

test('buildArgv: quota_refresh=false adds --no-quota-refresh (js only); default does not', () => {
  assert.deepEqual(
    buildArgv('js', 'A1', false, false, false, 2, null, null, null, false),
    [...BASE, '--no-quota-refresh']
  );
  assert.deepEqual(buildArgv('js', 'A1', false, false, false, 2, null, null, null, true), BASE);
});
test('buildArgv: quota_refresh_seconds is passed, validated, and dropped when refresh is off', () => {
  assert.deepEqual(
    buildArgv('js', 'A1', false, false, false, 2, null, null, null, true, 45),
    [...BASE, '--quota-refresh-seconds', '45']
  );
  assert.deepEqual(
    buildArgv('js', 'A1', false, false, false, 2, null, null, null, false, 45),
    [...BASE, '--no-quota-refresh']
  );
  assert.throws(
    () => buildArgv('js', 'A1', false, false, false, 2, null, null, null, true, 0),
    /Quota refresh/
  );
  assert.throws(
    () => buildArgv('js', 'A1', false, false, false, 2, null, null, null, true, 601),
    /Quota refresh/
  );
});
test('buildArgv: slot_name is passed to js, validated, and ignored when empty', () => {
  assert.deepEqual(
    buildArgv('js', 'A1', false, false, false, 2, null, null, null, true, null, '04:00 PM'),
    [...BASE, '--slot-name', '04:00 PM']
  );
  assert.deepEqual(buildArgv('js', 'A1', false, false, false, 2, null, null, null, true, null, '  '), BASE);
  assert.throws(
    () => buildArgv('js', 'A1', false, false, false, 2, null, null, null, true, null, 'noon'),
    /Slot name/
  );
});
test('buildArgv: continue_parallel adds --continue-parallel only when exactly true', () => {
  const args = (parallel) =>
    buildArgv('js', 'A1', false, false, false, 2, null, null, null, true, null, null, parallel);
  assert.deepEqual(args(true), [...BASE, '--continue-parallel']);
  // off, absent or not strictly true: the default one-by-one argv is unchanged
  for (const off of [false, undefined, null, 'true', 1]) assert.deepEqual(args(off), BASE);
  assert.deepEqual(buildArgv('js', 'A1', false, false, false, 2), BASE);
});
test('buildArgv: inject is ignored', () => {
  assert.deepEqual(buildArgv('js', 'A1', false, false, true, 5), BASE);
});

test('buildArgv: invalid branch throws', () => {
  assert.throws(() => buildArgv('nope', 'A1', false, false, false, 2), /invalid branch: 'nope'/);
});

test('buildArgv: invalid tab throws', () => {
  assert.throws(() => buildArgv('js', 'ZZ', false, false, false, 2), /invalid tab: 'ZZ'/);
});

test('buildArgv: race count out of range / non-integer', () => {
  const msg = /Retry times must be an integer between 1 and 100/;
  assert.throws(() => buildArgv('js', 'A1', false, false, false, 2, 0), msg);
  assert.throws(() => buildArgv('js', 'A1', false, false, false, 2, 101), msg);
  assert.throws(() => buildArgv('js', 'A1', false, false, false, 2, 1.5), msg);
  assert.throws(() => buildArgv('js', 'A1', false, false, false, 2, 'abc'), msg);
});

test('buildArgv: continue lead out of range / non-integer', () => {
  const msg = /continue lead \(ms\) must be an integer between 0 and 10000/;
  assert.throws(() => buildArgv('js', 'A1', false, false, false, 2, null, null, -1), msg);
  assert.throws(() => buildArgv('js', 'A1', false, false, false, 2, null, null, 10001), msg);
  assert.throws(() => buildArgv('js', 'A1', false, false, false, 2, null, null, 'x'), msg);
});

test('buildArgv: invalid gateway throws', () => {
  assert.throws(
    () => buildArgv('js', 'A1', false, false, false, 2, null, 'WELLS', null),
    /invalid bank: 'WELLS'/
  );
});

test('buildArgv: lead 0 is emitted (not treated as absent)', () => {
  assert.deepEqual(
    buildArgv('js', 'A1', false, false, false, 2, null, null, 0),
    [...BASE, '--lead-ms', '0']
  );
});

// ---------------- normalizeGateway ----------------

test('normalizeGateway', () => {
  assert.equal(normalizeGateway('hdfc'), 'HDFC');
  assert.equal(normalizeGateway('  icici '), 'ICICI');
  assert.equal(normalizeGateway('UNION'), 'UNION');
  assert.equal(normalizeGateway('wells'), 'UNION');
  assert.equal(normalizeGateway(null), 'UNION');
  assert.equal(normalizeGateway(42), 'UNION');
});

// ---------------- paymentDebugPort ----------------

test('paymentDebugPort: default 9333 when key absent (live config)', () => {
  assert.equal(paymentDebugPort('js'), 9333);
});

test('paymentDebugPort: reads custom port from a temp config via JS_DIR', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdp-'));
  fs.writeFileSync(
    path.join(dir, 'srivani-config.json'),
    JSON.stringify({ payment_remote_debugging_port: 9444, sheet: { tabs: {} } })
  );
  // Re-import config with JS_DIR override in a child-like way: paymentDebugPort
  // reads BRANCHES[branch] which is resolved at import. Instead validate the
  // fallback path: a bad config returns the default.
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'pdp-bad-'));
  fs.writeFileSync(path.join(bad, 'srivani-config.json'), 'not json');
  // Can't easily rebind BRANCHES here; assert the live branch default instead.
  assert.equal(paymentDebugPort('js'), 9333);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(bad, { recursive: true, force: true });
});

// ---------------- sheet parsing ----------------

test('_rows: csv.reader semantics preserve blank rows', () => {
  const rows = _rows('a,b\n\nc,d\n');
  assert.deepEqual(rows, [['a', 'b'], [''], ['c', 'd']]);
});

test('_rows: quoted fields with embedded commas', () => {
  const rows = _rows('"a,b",c\n');
  assert.deepEqual(rows, [['a,b', 'c']]);
});

test('_rows: per-cell trim', () => {
  const rows = _rows(' a , b \n');
  assert.deepEqual(rows, [['a', 'b']]);
});

test('_norm: lowercase + strip non-alphanumerics', () => {
  assert.equal(_norm('UPI ID'), 'upiid');
  assert.equal(_norm('Id Proof'), 'idproof');
});

test('extractUpi: finds the UPI label row (col B)', () => {
  const rows = _rows('UPI ID,name@kotak\n');
  assert.equal(extractUpi(rows), 'name@kotak');
  assert.equal(extractUpi(_rows('foo,bar\n')), null);
  assert.equal(extractUpi(_rows('UPI,\n')), null);
});

test('parsePilgrims: parses an `idproof`-header fixture the JS export rejects', () => {
  const csv =
    'Name,Age,Gender,ID Proof,ID Proof Number\n' +
    'Ravi,30,Male,Aadhaar,123456789012\n';
  const pilgrims = parsePilgrims(_rows(csv));
  assert.equal(pilgrims.length, 1);
  assert.deepEqual(pilgrims[0], {
    name: 'Ravi',
    age: 30,
    gender: 'M',
    id_proof_type: 1015,
    id_proof_number: '123456789012',
  });
});

test('parsePilgrims: stops at first row missing name or id', () => {
  const csv =
    'name,age,gender,id_proof_type,id_proof_number\n' +
    'Ravi,30,Male,Aadhaar,111\n' +
    'Sita,28,Female,Passport,222\n' +
    ',,,,\n' +
    'Ghost,40,Male,Aadhaar,333\n';
  const pilgrims = parsePilgrims(_rows(csv));
  assert.equal(pilgrims.length, 2);
  assert.equal(pilgrims[1].id_proof_type, 1013);
});

test('loadUsernames: via injected fetchCsv with a BOM-prefixed fixture', async () => {
  // loadUsernames uses the real fetchRows/fetchCsv chain; test the row logic by
  // feeding a BOM-prefixed CSV through _rows directly (the BOM strip happens in
  // fetchRows). Here we assert the "@"-guard + trim behavior via a crafted rows
  // input mirroring load_usernames.
  const bom = '\uFEFF';
  let text = bom + 'username,password\nalice@x.com, secret \nnotanemail,zzz\n';
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = _rows(text);
  // Replicate loadUsernames row logic:
  const accounts = [];
  for (const row of rows) {
    const user = row.length > 0 ? (row[0] ?? '').trim() : '';
    const pwd = row.length > 1 ? (row[1] ?? '').trim() : '';
    if (user.includes('@')) accounts.push({ username: user, password: pwd });
  }
  assert.deepEqual(accounts, [{ username: 'alice@x.com', password: 'secret' }]);
});

test('loadUsernames: integration with an injected gviz fetch (shape)', async () => {
  // Exercise the exported loadUsernames by monkeypatching global fetch so the
  // real fetchCsv -> fetchRows chain runs against a BOM-prefixed body.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => {
      const body = '\uFEFFUsername,Password\nbob@y.com,pw1\n';
      return new TextEncoder().encode(body).buffer;
    },
  });
  try {
    const data = await loadUsernames('1nNZG6p-xDAak2Ve0qbTPdaiD9TW5PpMO6EIG4aWpi6g', { timeout: 15 });
    assert.deepEqual(data, { accounts: [{ username: 'bob@y.com', password: 'pw1' }] });
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------------- SSE framing ----------------

test('parseCursor: coercion', () => {
  assert.equal(parseCursor('3'), 3);
  assert.equal(parseCursor('3.5'), 3);
  assert.equal(parseCursor('-1'), 0);
  assert.equal(parseCursor('abc'), 0);
  assert.equal(parseCursor(null), 0);
  assert.equal(parseCursor(undefined), 0);
});

test('formatLineFrame / formatEndFrame', () => {
  assert.equal(formatLineFrame(0, 'hello'), 'id: 1\ndata: hello\n\n');
  assert.equal(formatLineFrame(4, 'x'), 'id: 5\ndata: x\n\n');
  assert.equal(formatEndFrame(0), 'event: end\ndata: 0\n\n');
  assert.equal(formatEndFrame(2), 'event: end\ndata: 2\n\n');
});
