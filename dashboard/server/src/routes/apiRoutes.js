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
import os from 'node:os';
import path from 'node:path';
import {
  BRANCHES,
  BranchError,
  ALLOWED_GATEWAYS,
  DEFAULT_GATEWAY,
  DEFAULT_INJECT_POSITION,
  loadBranchConfig,
  loginDetailsWebappUrl,
} from '../config.js';
import { logger } from '../logging.js';
import * as realSheet from '../sheet.js';
import * as realAppsScript from '../appsScript.js';
import * as realLoginDetails from '../loginDetailsSheet.js';
import * as realLockState from '../lockState.js';
import { docIdFor, webappUrlFor } from '../branchConfig.js';

/** Wrap an async handler so rejections reach the error-handling middleware. */
function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

/** Read the sheet doc id fresh from a branch's srivani-config.json. */
function _docId(branch) {
  return docIdFor(branch);
}

/** Read the Apps Script /exec web app URL fresh (undefined when absent). */
function _webappUrl(branch) {
  return webappUrlFor(branch);
}

/** Read the raw config fresh (for resolveTabUrl). */
function _rawConfig(branch) {
  const configPath = path.join(BRANCHES[branch], 'srivani-config.json');
  return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
}

/**
 * @param {object} opts
 * @param {object} opts.runner        { startRun, stopRun }
 * @param {object} [opts.sheet]       overrides for sheet functions (tests)
 * @param {object} [opts.appsScript]  overrides for Apps Script client (tests)
 * @param {object} [opts.lockState]   overrides for the lock-state holder (tests)
 * @param {object} [opts.loginDetails] overrides for the Login Details client (tests)
 * @param {function} [opts.getLoginDetailsUrl] override the web app URL source (tests)
 */
export function createApiRouter({
  runner,
  state = null,
  sheet = {},
  appsScript = {},
  lockState = {},
  loginDetails = {},
  getLoginDetailsUrl = loginDetailsWebappUrl,
}) {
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

  // Apps Script reservation client + lock-state holder (injectable for tests).
  const listUsernames = appsScript.list || realAppsScript.list;
  const lockUsername = appsScript.lock || realAppsScript.lock;
  const unlockUsername = appsScript.unlock || realAppsScript.unlock;
  const getLocked = lockState.getLocked || realLockState.getLocked;
  const setLocked = lockState.setLocked || realLockState.setLocked;
  const clearLocked = lockState.clearLocked || realLockState.clearLocked;

  // Login Details sheet client (injectable for tests). Appends one row to the
  // "Login Details" tab on a successful Booked action; see loginDetailsSheet.js.
  const appendLoginDetails =
    loginDetails.appendLoginDetails || realLoginDetails.appendLoginDetails;

  /**
   * Best-effort append of one row to the Login Details sheet after a Booked
   * action. Collects the host's hostname, the booked username, the
   * server-looked-up password for that username, and the tickets count. Any
   * failure is swallowed with a warning (never the password) so it cannot fail
   * the Booked response. Does nothing when LOGIN_DETAILS_WEBAPP_URL is unset.
   */
  async function appendLoginDetailsRow(branch, username, tickets) {
    try {
      const url = getLoginDetailsUrl();
      if (!url) return; // Login Details web app not configured -> skip silently.

      let hostname = '';
      try {
        hostname = os.hostname() || '';
      } catch (exc) {
        logger.warning(`login details: could not read hostname: ${exc.message}`);
      }

      // Look up the password server-side the same way /api/start does. Never
      // log it, never put it in a response.
      let password = '';
      try {
        const docId = _docId(branch);
        const accountsData = await loadUsernames(docId, { timeout: 15 });
        const account = (accountsData.accounts || []).find((a) => a.username === username);
        password = (account && account.password) || '';
      } catch (exc) {
        logger.warning(`login details: could not read password for the booked username: ${exc.message}`);
      }

      await appendLoginDetails(
        url,
        { hostname, username, password, tickets },
        { timeout: 15 }
      );
    } catch (exc) {
      // Best-effort: log a warning only (no password) and swallow.
      logger.warning(`login details: append failed for branch=${branch}: ${exc.message}`);
    }
  }

  // get_json(silent=True) parity: parse any content type and never surface a
  // raw 400 for a malformed/empty/mistyped body. A body-parser SyntaxError is
  // swallowed into the empty-{} path so validation errors surface instead.
  const _jsonParser = express.json({ type: () => true });
  const jsonBody = (req, res, next) =>
    _jsonParser(req, res, (err) => {
      if (err) req.body = {}; // malformed/invalid -> treat as empty, like get_json(silent=True)
      next();
    });

  // ---- GET /api/hostname: the dashboard server machine's hostname ----
  // Surfaced in the UI (red box) so the operator can see which host this
  // dashboard is running on. Falls back to an empty string if unavailable.
  router.get('/hostname', (req, res) => {
    let hostname = '';
    try {
      hostname = os.hostname() || '';
    } catch (exc) {
      logger.warning(`could not read hostname: ${exc.message}`);
    }
    return res.json({ hostname });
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
        const webappUrl = _webappUrl(branch);
        if (webappUrl) {
          // Preferred source: the Apps Script action=list already hides rows
          // whose lock is active/expired, and the client module strips the
          // password before it ever reaches this handler.
          const rows = await listUsernames(webappUrl, { timeout: 15 });
          const usernames = rows.map((r) => r.username).filter(Boolean);
          // Also pass bookedCount per username so the UI can display Booked (N).
          const bookedCounts = {};
          for (const r of rows) {
            if (r.username) bookedCounts[r.username] = r.bookedCount || 0;
          }
          return res.json({ usernames, bookedCounts });
        }
        // Fallback when the web app is not configured: the public gviz CSV.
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

  // ---- POST /api/lock (atomic reserve at Save) ----
  router.post(
    '/lock',
    jsonBody,
    asyncHandler(async (req, res) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const branch = body.branch;
      try {
        loadBranchConfig(branch);
      } catch (exc) {
        if (exc instanceof BranchError) {
          logger.warning(`lock request rejected for '${branch}': ${exc.message}`);
          return res.status(400).json({ ok: false, error: exc.message });
        }
        logger.error(`could not read config for '${branch}': ${exc.message}`, exc);
        return res.status(400).json({ ok: false, error: `could not read config: ${exc.message}` });
      }

      let username = body.username;
      if (typeof username !== 'string' || !username.trim()) {
        logger.warning('lock request rejected: missing username');
        return res.status(400).json({ ok: false, error: 'select a username' });
      }
      username = username.trim();

      const webappUrl = _webappUrl(branch);
      if (!webappUrl) {
        logger.warning(`lock request rejected: no webapp configured for '${branch}'`);
        return res.status(400).json({ ok: false, error: 'username reservation is not configured' });
      }

      // If a DIFFERENT username is currently locked by this session, release it
      // first (best-effort) so the swap is atomic from the user's point of view.
      const previous = getLocked();
      if (previous && previous !== username) {
        try {
          await unlockUsername(webappUrl, previous, { timeout: 15 });
        } catch (exc) {
          logger.warning(`lock swap: could not unlock previous username: ${exc.message}`);
        }
        clearLocked();
      }

      let result;
      try {
        result = await lockUsername(webappUrl, username, { timeout: 15 });
      } catch (exc) {
        logger.warning(`lock request failed for branch=${branch}: ${exc.message}`);
        return res.status(502).json({ ok: false, error: 'lock failed' });
      }

      if (result && result.ok) {
        setLocked(username);
        return res.json({ ok: true });
      }
      if (result && result.error === 'already_locked') {
        // Do NOT set lock state; the client shows a "pick another" error.
        return res.status(409).json({ ok: false, error: 'already_locked' });
      }
      // Any other failure shape: never echo raw error text that could leak.
      logger.warning(`lock request not granted for branch=${branch}`);
      return res.status(502).json({ ok: false, error: 'lock failed' });
    })
  );

  // ---- POST /api/unlock (release this session's reservation) ----
  router.post(
    '/unlock',
    jsonBody,
    asyncHandler(async (req, res) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const branch = body.branch;
      try {
        loadBranchConfig(branch);
      } catch (exc) {
        if (exc instanceof BranchError) {
          logger.warning(`unlock request rejected for '${branch}': ${exc.message}`);
          return res.status(400).json({ ok: false, error: exc.message });
        }
        logger.error(`could not read config for '${branch}': ${exc.message}`, exc);
        return res.status(400).json({ ok: false, error: `could not read config: ${exc.message}` });
      }

      const webappUrl = _webappUrl(branch);
      if (!webappUrl) {
        logger.warning(`unlock request rejected: no webapp configured for '${branch}'`);
        return res.status(400).json({ ok: false, error: 'username reservation is not configured' });
      }

      // Only this session's own locked username may be released. If the body
      // names a username, it must match what this session holds — a session
      // can never release someone else's lock.
      const locked = getLocked();
      if (!locked) {
        // Nothing reserved: idempotent no-op.
        return res.json({ ok: true });
      }
      const requested = body.username;
      if (typeof requested === 'string' && requested.trim() && requested.trim() !== locked) {
        logger.warning('unlock request rejected: username does not match this session\u2019s lock');
        return res.status(400).json({ ok: false, error: 'not your reservation' });
      }

      try {
        await unlockUsername(webappUrl, locked, { timeout: 15 });
      } catch (exc) {
        logger.warning(`unlock request failed for branch=${branch}: ${exc.message}`);
        return res.status(502).json({ ok: false, error: 'unlock failed' });
      }
      clearLocked();
      return res.json({ ok: true });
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

  // ---- POST /api/booked (mark username as Booked and clear lock) ----
  router.post(
    '/booked',
    jsonBody,
    asyncHandler(async (req, res) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const branch = body.branch;
      try {
        loadBranchConfig(branch);
      } catch (exc) {
        if (exc instanceof BranchError) {
          logger.warning(`booked request rejected for '${branch}': ${exc.message}`);
          return res.status(400).json({ ok: false, error: exc.message });
        }
        logger.error(`could not read config for '${branch}': ${exc.message}`, exc);
        return res.status(400).json({ ok: false, error: `could not read config: ${exc.message}` });
      }

      const webappUrl = _webappUrl(branch);
      if (!webappUrl) {
        logger.warning(`booked request rejected: no webapp configured for '${branch}'`);
        return res.status(400).json({ ok: false, error: 'username reservation is not configured' });
      }

      // Only this session's own locked username may be marked booked.
      const locked = getLocked();
      const requestedUsername = typeof body.username === 'string' ? body.username.trim() : '';
      const target = requestedUsername || locked;

      if (!target) {
        logger.warning('booked request rejected: no username locked by this session');
        return res.status(400).json({ ok: false, error: 'no username is locked by this session' });
      }

      if (locked && requestedUsername && requestedUsername !== locked) {
        logger.warning('booked request rejected: username does not match this session\'s lock');
        return res.status(400).json({ ok: false, error: 'not your reservation' });
      }

      const bookedFn = appsScript.booked || realAppsScript.booked;
      const tickets = Number(body.tickets) || 0;
      try {
        const result = await bookedFn(webappUrl, target, tickets, { timeout: 15 });
        if (result && result.ok) {
          clearLocked();
          // Best-effort: copy the booking login details to the Login Details
          // sheet. A failure here must NOT fail the Booked response (same
          // discipline as the runner's booked/unlock hooks). The password is
          // looked up server-side and NEVER logged / returned.
          await appendLoginDetailsRow(branch, target, tickets);
          return res.json({ ok: true });
        }
        return res.status(502).json({ ok: false, error: 'booked action failed' });
      } catch (exc) {
        logger.warning(`booked request failed for branch=${branch}: ${exc.message}`);
        return res.status(502).json({ ok: false, error: 'booked action failed' });
      }
    })
  );

  // ---- POST /api/stop ----
  router.post(
    '/stop',
    asyncHandler(async (req, res) => {
      const { ok, message } = await runner.stopRun();

      // Release the reservation on Stop (best-effort). The runner's onEnd
      // unlock is idempotent with this: both guard on getLocked() being
      // non-null, and clearLocked() makes the second call a no-op.
      const locked = getLocked();
      if (locked) {
        try {
          const webappUrl = _webappUrl('js');
          if (webappUrl) await unlockUsername(webappUrl, locked, { timeout: 15 });
        } catch (exc) {
          logger.warning(`stop: could not unlock username: ${exc.message}`);
        }
        clearLocked();
      }

      const status = ok ? 200 : 409;
      return res.status(status).json({ ok, message });
    })
  );

  return router;
}
