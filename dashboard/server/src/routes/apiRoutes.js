/**
 * API routes: /api/config, /api/usernames, /api/upi, /api/pilgrims,
 * /api/start, /api/stop.
 *
 * Reproduces server/app.py's endpoints 1:1 (except the documented
 * /api/pilgrims auth divergence, which is handled by mounting requireAuth on
 * this whole router in app.js). The password is never logged, never placed on
 * argv, never returned in any response.
 */

import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import {
  BRANCHES,
  BranchError,
  ALLOWED_GATEWAYS,
  DEFAULT_GATEWAY,
  DEFAULT_INJECT_POSITION,
  loadBranchConfig,
} from '../config.js';
import { logger } from '../logging.js';
import * as realSheet from '../sheet.js';

/** Wrap an async handler so rejections reach the error-handling middleware. */
function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

/** Read the sheet doc id fresh from a branch's srivani-config.json. */
function _docId(branch) {
  if (!(branch in BRANCHES)) {
    throw new BranchError(`invalid branch: '${branch}'`);
  }
  const configPath = path.join(BRANCHES[branch], 'srivani-config.json');
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  return (raw.sheet || {}).doc;
}

/** Read the raw config fresh (for resolveTabUrl). */
function _rawConfig(branch) {
  const configPath = path.join(BRANCHES[branch], 'srivani-config.json');
  return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
}

/**
 * @param {object} opts
 * @param {object} opts.runner     { startRun, stopRun }
 * @param {object} [opts.sheet]    overrides for sheet functions (tests)
 */
export function createApiRouter({ runner, state = null, sheet = {} }) {
  const router = express.Router();

  // ---- GET /status: the server's true current run state ----
  // Lets a freshly loaded / reconnected UI re-sync the Start/Stop button state
  // with the actual server, instead of assuming nothing is running. Without
  // this, a page reload during an active run leaves Stop disabled and Start
  // enabled, so a user hits "a run is already in progress" with no way to stop.
  router.get('/status', (req, res) => {
    const running = !!(state && state.running);
    return res.json({
      running,
      finished: !!(state && state.finished),
      runId: state ? state.runId : 0,
      lineCount: state && Array.isArray(state.lines) ? state.lines.length : 0,
    });
  });

  const loadUsernames = sheet.loadUsernames || realSheet.loadUsernames;
  const fetchRows = sheet.fetchRows || realSheet.fetchRows;
  const resolveTabUrl = sheet.resolveTabUrl || realSheet.resolveTabUrl;
  const extractUpi = sheet.extractUpi || realSheet.extractUpi;
  const parsePilgrims = sheet.parsePilgrims || realSheet.parsePilgrims;

  // get_json(silent=True) parity: parse any content type and never surface a
  // raw 400 for a malformed/empty/mistyped body. A body-parser SyntaxError is
  // swallowed into the empty-{} path so validation errors surface instead.
  const _jsonParser = express.json({ type: () => true });
  const jsonBody = (req, res, next) =>
    _jsonParser(req, res, (err) => {
      if (err) req.body = {}; // malformed/invalid -> treat as empty, like get_json(silent=True)
      next();
    });

  // ---- GET /api/config/:branch ----
  router.get('/config/:branch', (req, res) => {
    const branch = req.params.branch;
    try {
      return res.json(loadBranchConfig(branch));
    } catch (exc) {
      if (exc instanceof BranchError) {
        logger.warning(`config request rejected for '${branch}': ${exc.message}`);
        return res.status(400).json({ error: exc.message });
      }
      logger.error(`could not read config for '${branch}': ${exc.message}`, exc);
      return res.status(500).json({ error: `could not read config: ${exc.message}` });
    }
  });

  // ---- GET /api/usernames/:branch ----
  router.get(
    '/usernames/:branch',
    asyncHandler(async (req, res) => {
      const branch = req.params.branch;
      try {
        loadBranchConfig(branch);
      } catch (exc) {
        if (exc instanceof BranchError) {
          logger.warning(`usernames request rejected for '${branch}': ${exc.message}`);
          return res.status(400).json({ error: exc.message });
        }
        logger.error(`could not read config for '${branch}': ${exc.message}`, exc);
        return res.status(400).json({ error: `could not read config: ${exc.message}` });
      }

      try {
        const docId = _docId(branch);
        const data = await loadUsernames(docId, { timeout: 15 });
        const usernames = (data.accounts || []).map((a) => a.username);
        return res.json({ usernames });
      } catch (exc) {
        // Do NOT log or return passwords; log only branch and the error.
        logger.warning(`usernames lookup failed for branch=${branch}: ${exc.message}`);
        return res.status(200).json({ usernames: [], error: 'usernames unavailable' });
      }
    })
  );

  // ---- GET /api/upi/:branch?tab= ----
  router.get(
    '/upi/:branch',
    asyncHandler(async (req, res) => {
      const branch = req.params.branch;
      const tab = req.query.tab;
      let config;
      try {
        config = loadBranchConfig(branch);
      } catch (exc) {
        if (exc instanceof BranchError) {
          logger.warning(`upi request rejected for '${branch}': ${exc.message}`);
          return res.status(400).json({ error: exc.message });
        }
        logger.error(`could not read config for '${branch}': ${exc.message}`, exc);
        return res.status(400).json({ error: `could not read config: ${exc.message}` });
      }

      if (!config.tabs.includes(tab)) {
        logger.warning(`upi request rejected: invalid tab '${tab}' for branch '${branch}'`);
        return res.status(400).json({ error: `invalid tab: '${tab}'` });
      }

      try {
        const rawConfig = _rawConfig(branch);
        const url = resolveTabUrl(rawConfig, tab);
        const rows = await fetchRows(url, { timeout: 15 });
        return res.json({ upi_vpa: extractUpi(rows) });
      } catch (exc) {
        logger.warning(`upi lookup failed for branch=${branch} tab=${tab}: ${exc.message}`);
        return res.status(200).json({ upi_vpa: null, error: 'upi unavailable' });
      }
    })
  );

  // ---- GET /api/pilgrims/:branch?tab= ----
  router.get(
    '/pilgrims/:branch',
    asyncHandler(async (req, res) => {
      const branch = req.params.branch;
      const tab = req.query.tab;
      let config;
      try {
        config = loadBranchConfig(branch);
      } catch (exc) {
        if (exc instanceof BranchError) {
          logger.warning(`pilgrims request rejected for '${branch}': ${exc.message}`);
          return res.status(400).json({ error: exc.message });
        }
        logger.error(`could not read config for '${branch}': ${exc.message}`, exc);
        return res.status(400).json({ error: `could not read config: ${exc.message}` });
      }

      if (!config.tabs.includes(tab)) {
        logger.warning(`pilgrims request rejected: invalid tab '${tab}' for branch '${branch}'`);
        return res.status(400).json({ error: `invalid tab: '${tab}'` });
      }

      try {
        const rawConfig = _rawConfig(branch);
        const url = resolveTabUrl(rawConfig, tab);
        const rows = await fetchRows(url, { timeout: 15 });
        const pilgrims = parsePilgrims(rows);
        const proofLabel = { 1015: 'Aadhaar', 1013: 'Passport' };
        const out = pilgrims.map((p) => ({
          name: p.name,
          age: p.age,
          gender: p.gender,
          id_proof_type: proofLabel[p.id_proof_type] ?? String(p.id_proof_type),
          id_proof_number: p.id_proof_number,
        }));
        return res.json({ pilgrims: out });
      } catch (exc) {
        logger.warning(`pilgrims lookup failed for branch=${branch} tab=${tab}: ${exc.message}`);
        return res.status(200).json({ pilgrims: [], error: 'pilgrims unavailable' });
      }
    })
  );

  // ---- POST /api/start ----
  router.post(
    '/start',
    jsonBody,
    asyncHandler(async (req, res) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const branch = body.branch;
      const tab = body.tab;
      const no_ntp = Boolean(body.no_ntp);
      const show_aadhaar = Boolean(body.show_aadhaar);
      const inject = Boolean(body.inject);
      const inject_position = body.inject_position ?? DEFAULT_INJECT_POSITION;
      const continue_race_count = body.continue_race_count ?? null;
      const continue_lead_ms = body.continue_lead_ms ?? null;

      // Bank (payment gateway): default when omitted, else must be allowed.
      let gateway = body.gateway;
      if (gateway == null) {
        gateway = DEFAULT_GATEWAY;
      } else if (!ALLOWED_GATEWAYS.includes(gateway)) {
        logger.warning(`start request rejected: invalid bank: '${gateway}'`);
        return res.status(400).json({ ok: false, error: `invalid bank: ${gateway}` });
      }

      // Username: the password is looked up here and passed via env only.
      let username = body.username;
      if (typeof username !== 'string' || !username.trim()) {
        logger.warning('start request rejected: missing username');
        return res.status(400).json({ ok: false, error: 'select a username' });
      }
      username = username.trim();

      let accountsData;
      try {
        const docId = _docId(branch);
        accountsData = await loadUsernames(docId, { timeout: 15 });
      } catch (exc) {
        if (exc instanceof BranchError) {
          logger.warning(`start request rejected: ${exc.message}`);
          return res.status(400).json({ ok: false, error: exc.message });
        }
        logger.warning(
          `start request: could not read Usernames tab for '${branch}': ${exc.message}`
        );
        return res.status(400).json({ ok: false, error: 'could not read the Usernames sheet' });
      }
      const account = (accountsData.accounts || []).find((a) => a.username === username);
      if (account == null) {
        logger.warning('start request rejected: unknown username');
        return res.status(400).json({ ok: false, error: 'unknown username' });
      }
      const password = account.password || '';
      if (!password) {
        logger.warning('start request rejected: empty password for selected username');
        return res.status(400).json({
          ok: false,
          error: 'no password configured for that username in the Usernames sheet',
        });
      }
      const runEnv = { TTD_USERNAME: username, TTD_PASSWORD: password };

      let result;
      try {
        result = await runner.startRun(
          branch,
          tab,
          no_ntp,
          show_aadhaar,
          inject,
          inject_position,
          continue_race_count,
          gateway,
          runEnv,
          continue_lead_ms
        );
      } catch (exc) {
        if (exc instanceof BranchError) {
          logger.warning(`start request rejected: ${exc.message}`);
          return res.status(400).json({ ok: false, error: exc.message });
        }
        throw exc;
      }

      if (!result.ok) {
        const status = result.error === 'a run is already in progress' ? 409 : 400;
        logger.warning(`start request failed: ${result.error}`);
        return res.status(status).json({ ok: false, error: result.error });
      }
      return res.json({ ok: true });
    })
  );

  // ---- POST /api/stop ----
  router.post(
    '/stop',
    asyncHandler(async (req, res) => {
      const { ok, message } = await runner.stopRun();
      const status = ok ? 200 : 409;
      return res.status(status).json({ ok, message });
    })
  );

  return router;
}
