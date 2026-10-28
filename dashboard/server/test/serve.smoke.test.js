/**
 * Build+serve smoke test (node:test + supertest).
 *
 * Proves the single production service: one Express process serves the Vite
 * build output (dashboard/client/dist) AND the JSON API on the same app/port.
 *
 * It (1) ensures the client build exists -- running `vite build` once if the
 * dist is missing -- and asserts dist/index.html plus an assets entry are
 * present, then (2) drives a buildApp instance pointed at that dist with an
 * authenticated session cookie and asserts GET / returns the dist index.html
 * while GET /api/config/js returns JSON on the SAME app.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import request from 'supertest';

import { buildApp } from '../src/app.js';
import { RunState } from '../src/runState.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// dashboard/server/test -> dashboard/server -> dashboard -> client.
const CLIENT_DIR = path.resolve(__dirname, '..', '..', 'client');
const CLIENT_DIST = path.join(CLIENT_DIR, 'dist');
const INDEX_HTML = path.join(CLIENT_DIST, 'index.html');
const ASSETS_DIR = path.join(CLIENT_DIST, 'assets');

/** Ensure the client build output exists; build it once if it does not. */
function ensureBuild() {
  if (fs.existsSync(INDEX_HTML)) {
    return;
  }
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npm, ['run', 'build'], { cwd: CLIENT_DIR, stdio: 'inherit' });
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

test('vite build produces dist/index.html and an assets entry', () => {
  ensureBuild();

  assert.ok(fs.existsSync(INDEX_HTML), 'dist/index.html exists after build');
  assert.ok(fs.existsSync(ASSETS_DIR), 'dist/assets exists after build');
  const assets = fs.readdirSync(ASSETS_DIR);
  assert.ok(assets.length > 0, 'dist/assets has at least one entry');
});

test('one app serves the dist SPA shell and the JSON API on the same port', async () => {
  ensureBuild();

  const state = new RunState();
  const app = buildApp({ state, deps: { clientDist: CLIENT_DIST } });
  const agent = await authedAgent(app);

  // GET / -> the built dist index.html.
  const page = await agent.get('/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'] || '', /text\/html/);
  const indexHtml = fs.readFileSync(INDEX_HTML, 'utf-8');
  assert.equal(page.text, indexHtml);

  // GET /api/config/js -> JSON on the SAME app/port.
  const api = await agent.get('/api/config/js');
  assert.equal(api.status, 200);
  assert.match(api.headers['content-type'] || '', /application\/json/);
  assert.ok(Array.isArray(api.body.tabs));
  assert.ok(api.body.tabs.includes('A1'));
});
