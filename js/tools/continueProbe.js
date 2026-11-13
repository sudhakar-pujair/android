#!/usr/bin/env node
/**
 * Diagnostic probe for TTD's /dms/continue behaviour. It does NOT book anything
 * and is not used by the booking engine.
 *
 * Two tests:
 *
 *   rate  Send /dms/continue at a fixed interval and report:
 *           - how many requests are accepted before "Too many hits"
 *           - whether "booking not open" replies count toward that limit
 *             (run while the gate is closed: if the limit still trips,
 *              closed-gate replies are being counted)
 *           - how long the rate limit lasts before replies return to normal
 *         Stops early if the gate turns out to be OPEN (SUCCESS).
 *
 *   hold  Check whether TTD's front end tolerates a request that is only
 *         partly sent for N seconds (headers held back, finished later).
 *         Uses a read-only GET by default so it never touches the
 *         /dms/continue hit counter.
 *
 * Auth (first match wins):
 *   TTD_TOKEN                          existing ttd-auth-token value
 *   TTD_USERNAME + TTD_PASSWORD        logs in via POST /v1/authenticate
 *
 * Usage:
 *   node tools/continueProbe.js rate [--count 20] [--interval-ms 500]
 *                                    [--recover-poll-ms 2000] [--recover-max-s 120]
 *   node tools/continueProbe.js hold [--holds 1,2,3,5] [--method GET]
 *                                    [--path /common/getlinkstatus]
 *
 * The token is never printed.
 */

import https from 'node:https';
import tls from 'node:tls';

const HOST = 'tirupatibalaji.ap.gov.in';
const BASE = `https://${HOST}`;
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const agent = new https.Agent({ keepAlive: true, maxSockets: 4 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

function request(method, path, { token = null, form = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {
      Accept: 'application/json, text/plain, */*',
      Origin: BASE,
      Referer: BASE + '/',
      'User-Agent': UA,
      'Cache-Control': 'no-cache, no-store, max-age=0',
      Pragma: 'no-cache',
    };
    if (token) headers['ttd-auth-token'] = token;
    let body = null;
    if (form) {
      body = Buffer.from(form, 'utf8');
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = String(body.length);
    } else if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
    }
    const started = Date.now();
    const req = https.request(
      { method, hostname: HOST, port: 443, path, headers, agent },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
            ms: Date.now() - started,
          })
        );
        res.on('error', reject);
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function getToken() {
  if (process.env.TTD_TOKEN) return process.env.TTD_TOKEN.trim();
  const u = process.env.TTD_USERNAME;
  const p = process.env.TTD_PASSWORD;
  if (!u || !p) {
    throw new Error('Set TTD_TOKEN, or TTD_USERNAME and TTD_PASSWORD.');
  }
  const res = await request('POST', '/v1/authenticate', {
    form: `username=${encodeURIComponent(u)}&password=${encodeURIComponent(p)}`,
    timeoutMs: 30000,
  });
  const token = res.headers['ttd-auth-token'];
  if (res.status < 200 || res.status >= 300 || !token) {
    throw new Error(`Login failed (HTTP ${res.status}).`);
  }
  return token;
}

/** Turn an HTML error page into its visible text so output stays short. */
function plain(body) {
  const s = body || '';
  if (!/<\s*(!doctype|html|body)\b/i.test(s)) return s.trim();
  return s
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function classify(status, body) {
  const text = plain(body);
  if (/too many hits/i.test(text)) return 'RATE_LIMITED';
  if (status === 403 && /booking opens at|try again later/i.test(text)) return 'NOT_OPEN';
  if (status === 401 || status === 403) return 'SESSION_REJECTED';
  if (status >= 500) return `SERVER_${status}`;
  try {
    const d = JSON.parse(body);
    if (d && d.message === 'SUCCESS' && d.paymentNonce) return 'SUCCESS';
  } catch { /* not JSON */ }
  return 'OTHER';
}

function short(body, n = 120) {
  const t = plain(body).replace(/"paymentNonce"\s*:\s*"[^"]*"/g, '"paymentNonce":"<hidden>"');
  return t.length > n ? t.slice(0, n) + '...' : t;
}

async function rateTest(opts) {
  const count = Number(opts.count || 20);
  const interval = Number(opts['interval-ms'] || 500);
  const recoverPoll = Number(opts['recover-poll-ms'] || 2000);
  const recoverMax = Number(opts['recover-max-s'] || 120) * 1000;
  const token = await getToken();

  console.log(`RATE TEST: up to ${count} x POST /dms/continue, one every ${interval} ms.`);
  const tally = {};
  const t0 = Date.now();
  let limitedAt = null;

  for (let i = 1; i <= count; i++) {
    let cls;
    let line;
    try {
      const r = await request('POST', '/dms/continue', { token });
      cls = classify(r.status, r.body);
      line = `HTTP ${r.status} in ${r.ms} ms  ${short(r.body)}`;
    } catch (e) {
      cls = 'NO_RESPONSE';
      line = e.message;
    }
    tally[cls] = (tally[cls] || 0) + 1;
    console.log(`#${String(i).padStart(2)} +${String(Date.now() - t0).padStart(6)} ms  ${cls.padEnd(14)} ${line}`);
    if (cls === 'SUCCESS' && !opts['continue-on-success']) {
      console.log('\nGate is OPEN (got a nonce). Stopping. Re-run this test while the gate is closed.');
      break;
    }
    if (cls === 'SESSION_REJECTED') {
      console.log('\nSession rejected. Stopping.');
      break;
    }
    if (cls === 'RATE_LIMITED') { limitedAt = i; break; }
    if (i < count) await sleep(interval);
  }

  console.log('\nSummary:', JSON.stringify(tally));
  if (limitedAt === null) {
    console.log(`No "Too many hits" within ${count} requests at ${interval} ms. Try a higher --count or a lower --interval-ms.`);
    return;
  }
  const before = limitedAt - 1;
  const closedOnly = (tally.NOT_OPEN || 0) === before;
  console.log(`"Too many hits" on request #${limitedAt}, after ${before} accepted reply(ies) in ${Date.now() - t0} ms.`);
  if (closedOnly && before > 0) {
    console.log('All earlier replies were NOT_OPEN, so closed-gate replies DO count toward the limit.');
  }

  console.log(`\nMeasuring how long the limit lasts (poll every ${recoverPoll} ms, max ${recoverMax / 1000} s)...`);
  const tLimit = Date.now();
  while (Date.now() - tLimit < recoverMax) {
    await sleep(recoverPoll);
    try {
      const r = await request('POST', '/dms/continue', { token });
      const cls = classify(r.status, r.body);
      const waited = ((Date.now() - tLimit) / 1000).toFixed(1);
      if (cls !== 'RATE_LIMITED') {
        console.log(`Limit cleared after ~${waited} s (now ${cls}).`);
        return;
      }
    } catch { /* keep polling */ }
  }
  console.log(`Still limited after ${recoverMax / 1000} s.`);
}

/** Send a request in two parts and report whether the server tolerated the pause. */
function holdOnce({ method, path, token, holdMs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let finished = false;
    let released = false;
    let data = '';
    const done = (result) => {
      if (finished) return;
      finished = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve({ holdMs, totalMs: Date.now() - started, ...result });
    };

    const sock = tls.connect({ host: HOST, port: 443, servername: HOST }, () => {
      const lines = [
        `${method} ${path} HTTP/1.1`,
        `Host: ${HOST}`,
        'Accept: application/json, text/plain, */*',
        `Origin: ${BASE}`,
        `Referer: ${BASE}/`,
        `User-Agent: ${UA}`,
        `ttd-auth-token: ${token}`,
        'Connection: close',
      ];
      if (method === 'POST') {
        lines.push('Content-Type: application/json', 'Content-Length: 0');
      }
      // Everything except the final blank line: the request is incomplete.
      sock.write(lines.join('\r\n') + '\r\n');
      setTimeout(() => {
        if (finished) return;
        released = true;
        sock.write('\r\n');
      }, holdMs);
    });

    sock.setTimeout(holdMs + 15000, () => done({ outcome: 'TIMEOUT', note: 'no reply after release' }));
    sock.on('data', (c) => {
      data += c.toString('utf8');
      if (!released) {
        // Server replied before we finished the request (e.g. 408 / 400).
        const m = /^HTTP\/1\.\d (\d{3})/.exec(data);
        done({ outcome: 'REPLIED_EARLY', note: `HTTP ${m ? m[1] : '?'} before release` });
      }
    });
    sock.on('end', () => {
      const m = /^HTTP\/1\.\d (\d{3})/.exec(data);
      if (released && m) {
        const bodyStart = data.indexOf('\r\n\r\n');
        const body = bodyStart >= 0 ? data.slice(bodyStart + 4) : '';
        done({ outcome: 'OK', note: `HTTP ${m[1]} ${short(body, 80)}` });
      } else {
        done({ outcome: released ? 'CLOSED_NO_REPLY' : 'CLOSED_DURING_HOLD', note: 'server closed the connection' });
      }
    });
    sock.on('close', () => {
      if (!finished) {
        done({ outcome: released ? 'CLOSED_NO_REPLY' : 'CLOSED_DURING_HOLD', note: 'connection closed' });
      }
    });
    sock.on('error', (e) => done({ outcome: 'ERROR', note: e.message }));
  });
}

async function holdTest(opts) {
  const holds = String(opts.holds || '1,2,3,5').split(',').map((s) => Number(s.trim())).filter((n) => n > 0);
  const method = String(opts.method || 'GET').toUpperCase();
  const path = String(opts.path || '/common/getlinkstatus');
  const token = await getToken();

  console.log(`HOLD TEST: ${method} ${path}, headers held back for ${holds.join(', ')} s, then finished.`);
  if (path === '/dms/continue') console.log('Note: each hold sends one real /dms/continue, so it counts as a hit.');

  for (const h of holds) {
    const r = await holdOnce({ method, path, token, holdMs: h * 1000 });
    console.log(`hold ${String(h).padStart(2)} s  ${r.outcome.padEnd(18)} total ${r.totalMs} ms  ${r.note}`);
    await sleep(1000);
  }
  console.log('\nOK means TTD processed the request normally after the pause.');
  console.log('REPLIED_EARLY / CLOSED_DURING_HOLD give the longest safe hold time.');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cmd = opts._[0];
  try {
    if (cmd === 'rate') await rateTest(opts);
    else if (cmd === 'hold') await holdTest(opts);
    else {
      console.log('Usage: node tools/continueProbe.js <rate|hold> [options]  (see the header of this file)');
      process.exitCode = 1;
    }
  } catch (e) {
    console.error(`ERROR: ${e.message}`);
    process.exitCode = 2;
  } finally {
    agent.destroy();
  }
}

import { fileURLToPath } from 'node:url';
if (process.argv[1] === fileURLToPath(import.meta.url)) main();
