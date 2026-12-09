/**
 * Argv construction + run lifecycle.
 *
 * Port of server/app.py's build_argv, start_run, _reader, and stop_run. The
 * spawn function and ensureCheckoutBrowser are injectable (via createRunner)
 * so tests can substitute fakes; the real implementations are the defaults.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn as realSpawn } from 'node:child_process';
import {
  BRANCHES,
  BranchError,
  ALLOWED_GATEWAYS,
  PYTHON_BIN,
  PROJECT_ROOT,
  SESSION_FILE,
  loadBranchConfig,
} from './config.js';
import { readSession as realReadSession, clearSession as realClearSession } from './session.js';
import { logger } from './logging.js';
import { ensureCheckoutBrowser as realEnsureCheckoutBrowser } from './chrome.js';
import os from 'node:os';
import * as realAppsScript from './appsScript.js';
import * as realLockState from './lockState.js';
import * as realLoginDetails from './loginDetailsSheet.js';
import { webappUrlFor as realWebappUrlFor } from './branchConfig.js';
import { loginDetailsWebappUrl as realLoginDetailsWebappUrl } from './config.js';

// The engine prints this line only when payment completion is observed
// (engine/srivani_booking). It is the dashboard's booking-success signal.
const BOOKING_SUCCESS_MARKER = 'Payment completion observed.';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Marker files the engine writes in the branch dir. When present from a prior
// run they trip the engine's "Attempt already exists" guard. On every Start we
// MOVE (not delete) any that exist into <logs>/attempt/ and <logs>/payment/ with a
// timestamp, so a fresh run is never blocked and the old markers are retained
// for review. These names match the engine's DEFAULT_ATTEMPT_FILE /
// DEFAULT_PAYMENT_FILE (and their lockfiles).
// Only the real DATA markers are archived. The ".<name>.lock" sidecar files are
// active advisory lock targets (newtab-style locking locks a sidecar, not the
// data file), so they must NOT be moved — archiving them is pointless and could
// disturb an in-progress lock. With the sidecar-lock fix, the data files exist
// only when they hold a real record, so a move here only ever archives real
// content, never an empty placeholder.
const MARKER_NAMES = ['srivani-attempt.json', 'srivani-payment.json'];

/**
 * Move any existing booking marker files out of the branch dir into
 * <logs>/attempt/ and <logs>/payment/ before a run, so the engine's "Attempt already
 * exists" guard never blocks a fresh Start. Markers are MOVED (archived with a
 * UTC timestamp prefix), never deleted, so a prior attempt can still be
 * reviewed. Best-effort: any failure is logged and does not abort the start
 * (the engine's own guard remains the backstop).
 *
 * @param {string} branch
 * @returns {string[]} archived destination paths (for logging/tests)
 */
export function archiveMarkers(branch) {
  const dir = BRANCHES[branch];
  if (!dir) return [];
  // Archive under the single root logs dir (<repo>/logs), matching the engine:
  // srivani-attempt.json -> logs/attempt, srivani-payment.json -> logs/payment.
  // PROJECT_ROOT comes from config.js.
  const logsDir = process.env.LOG_ROOT
    ? path.resolve(process.env.LOG_ROOT)
    : path.join(PROJECT_ROOT, 'logs');
  const archiveDirs = {
    'srivani-attempt.json': path.join(logsDir, 'attempt'),
    'srivani-payment.json': path.join(logsDir, 'payment'),
  };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const moved = [];
  for (const name of MARKER_NAMES) {
    const src = path.join(dir, name);
    let exists = false;
    try {
      // lstat so a symlink marker (mid-flight) is also detected.
      fs.lstatSync(src);
      exists = true;
    } catch {
      exists = false;
    }
    if (!exists) continue;
    try {
      const archiveDir = archiveDirs[name];
      fs.mkdirSync(archiveDir, { recursive: true });
      const dest = path.join(archiveDir, `${stamp}-${name}`);
      fs.renameSync(src, dest);
      moved.push(dest);
      logger.info(`archived booking marker ${name} -> ${dest}`);
    } catch (err) {
      logger.warning(`could not archive booking marker ${name}: ${err.message || err}`);
    }
  }
  return moved;
}

/**
 * Validate inputs and build the argv list for the js engine (Node). Matches
 * server/app.py build_argv 1:1. Raises BranchError on an unknown branch/tab,
 * an out-of-range race count or continue lead, or an invalid gateway.
 */
export function buildArgv(
  branch,
  tab,
  no_ntp,
  show_aadhaar,
  inject,
  inject_position,
  continue_race_count = null,
  gateway = null,
  continue_lead_ms = null,
  quota_refresh = true,
  quota_refresh_seconds = null,
  continue_parallel = true
) {
  if (!(branch in BRANCHES)) {
    throw new BranchError(`invalid branch: '${branch}'`);
  }

  const config = loadBranchConfig(branch);

  if (!config.tabs.includes(tab)) {
    throw new BranchError(`invalid tab: '${tab}'`);
  }

  const argv = [
    PYTHON_BIN,
    '-u',
    '-X',
    'utf8',
    '-m',
    'srivani_booking',
    '--config',
    'srivani-config.json',
    '--submit',
    '--tab',
    tab,
  ];
  if (no_ntp) argv.push('--no-ntp');
  if (show_aadhaar) argv.push('--show-aadhaar');
  // inject / inject_position are accepted but ignored: --inject is never passed.
  if (branch === 'js' && continue_race_count != null) {
    const count = _toInt(continue_race_count);
    if (count === null || count < 1 || count > 100) {
      throw new BranchError('Retry times must be an integer between 1 and 100');
    }
    argv.push('--continue-race-count', String(count));
  }
  if (branch === 'js' && continue_lead_ms != null) {
    const lead = _toInt(continue_lead_ms);
    if (lead === null || lead < 0 || lead > 10000) {
      throw new BranchError('continue lead (ms) must be an integer between 0 and 10000');
    }
    argv.push('--lead-ms', String(lead));
  }
  if (gateway != null) {
    if (!ALLOWED_GATEWAYS.includes(gateway)) {
      throw new BranchError(`invalid bank: '${gateway}'`);
    }
    argv.push('--gateway', gateway);
  }
  // Quota refresh 30 s before release is on by default; the js engine skips it
  // when this flag is passed.
  if (branch === 'js' && quota_refresh === false) argv.push('--no-quota-refresh');
  if (branch === 'js' && quota_refresh !== false && quota_refresh_seconds != null) {
    const secs = _toInt(quota_refresh_seconds);
    if (secs === null || secs < 1 || secs > 600) {
      throw new BranchError('Quota refresh (s) must be an integer between 1 and 600');
    }
    argv.push('--quota-refresh-seconds', String(secs));
  }
  // No --slot-name: the engine reads the reporting time (slottime) from the
  // quota refresh before release, so a fixed Slot name is no longer offered.
  // Parallel Continue unticked: send the /dms/continue attempts one at a time.
  if (branch === 'js' && continue_parallel === false) argv.push('--continue-sequential');
  return argv;
}

/**
 * Parse an integer with Python int()-like strictness for the UI inputs: accepts
 * a safe integer Number, or a string that is exactly an optionally-signed run
 * of digits. Returns null when not an integer.
 */
function _toInt(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) return null;
    const n = Number.parseInt(trimmed, 10);
    return Number.isNaN(n) ? null : n;
  }
  return null;
}

/**
 * Create a runner bound to a RunState and injectable deps. Exposes startRun and
 * stopRun. `deps.spawn` and `deps.ensureCheckoutBrowser` default to the real
 * implementations.
 */
/** <LOG_ROOT or repo/logs>: the same root the log viewer and /api/runs read. */
function defaultLogRoot() {
  if (process.env.LOG_ROOT && process.env.LOG_ROOT.trim()) {
    return path.resolve(process.env.LOG_ROOT.trim());
  }
  return path.join(PROJECT_ROOT, 'logs');
}
/** Filesystem-safe per-run token "YYYYMMDD-HHMMSS-mmm" in IST (matches /api/runs). */
export function bookingLogStamp(nowMs = Date.now()) {
  const ist = new Date(nowMs + 19800 * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${ist.getUTCFullYear()}${p(ist.getUTCMonth() + 1)}${p(ist.getUTCDate())}-` +
    `${p(ist.getUTCHours())}${p(ist.getUTCMinutes())}${p(ist.getUTCSeconds())}-${p(nowMs % 1000, 3)}`
  );
}
/**
 * Open <logRoot>/booking/run-<stamp>.log (owner-only, a fresh file per run) for
 * the engine's stdout/stderr transcript. Feeds Logs > Recent runs and
 * GET /api/runs. Never throws; write/close are no-ops if the file can't open.
 */
export function openBookingLog(root = defaultLogRoot(), nowMs = Date.now()) {
  const target = path.join(root, 'booking', `run-${bookingLogStamp(nowMs)}.log`);
  let fd = null;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fd = fs.openSync(target, 'wx', 0o600);
    } catch {
      fd = fs.openSync(target, 'a', 0o600); // same-millisecond collision
    }
  } catch (exc) {
    logger.warning(`booking log: could not open ${target}: ${exc.message}`);
    fd = null;
  }
  return {
    path: fd === null ? null : target,
    write(line) {
      if (fd === null) return;
      try {
        fs.writeSync(fd, line + '\n');
      } catch {
        /* a log-file problem must never break a booking run */
      }
    },
    close() {
      if (fd === null) return;
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
      fd = null;
    },
  };
}
export function createRunner(state, deps = {}) {
  const spawn = deps.spawn || realSpawn;
  const logRoot = deps.logRoot || defaultLogRoot;
  const ensureCheckoutBrowser = deps.ensureCheckoutBrowser || realEnsureCheckoutBrowser;
  // Saved TTD session (pre-login). The engine writes it; we only read metadata.
  const sessionFile = deps.sessionFile || SESSION_FILE;
  const readSession = deps.readSession || realReadSession;
  const clearSession = deps.clearSession || realClearSession;
  // Login / session keep-alive children (separate from the booking child in
  // state.process, so stopRun() semantics are unchanged), plus guards for the
  // async windows before they are spawned.
  let loginChild = null;
  let keepAliveChild = null;
  let startingLogin = false;
  let startingRun = false;
  // Reservation wiring (all injectable for tests).
  const appsScript = deps.appsScript || realAppsScript;
  const lockState = deps.lockState || realLockState;
  const webappUrlFor = deps.webappUrlFor || realWebappUrlFor;
  // Login Details sheet client + its web app URL source (both injectable for
  // tests). The run-end hook appends exactly one row per run via these.
  const loginDetails = deps.loginDetails || realLoginDetails;
  const getLoginDetailsUrl = deps.getLoginDetailsUrl || realLoginDetailsWebappUrl;

  // The branch of the run in progress, resolved at startRun so the booked/
  // unlock hooks can look up the web app URL without re-parsing the body.
  let currentBranch = null;

  // Login Details captured at startRun so the run-end hook can append one row
  // [hostname, username, password, tickets] without re-reading the sheet. The
  // password lives here and in the child's env only; it is NEVER logged, never
  // put on argv, never returned in a response.
  let currentLoginDetails = null;

  // The in-flight "release the username" call from a run ending, so a shutdown
  // can wait for it instead of exiting before the sheet is updated.
  let pendingUnlock = null;

  /** Resolve the web app URL for the current run, or null (best-effort). */
  function currentWebappUrl() {
    if (!currentBranch) return null;
    try {
      return webappUrlFor(currentBranch) || null;
    } catch {
      return null;
    }
  }

  /**
   * Best-effort append of one Login Details row at run end. Uses the username/
   * password/tickets captured at startRun (currentLoginDetails) plus the host's
   * hostname. Fires regardless of exit code / booking success. Any failure (or
   * an unset LOGIN_DETAILS_WEBAPP_URL) only logs a warning (never the password)
   * and never throws out of the exit handler.
   */
  async function appendLoginDetailsOnEnd() {
    try {
      const url = getLoginDetailsUrl();
      if (!url) return; // Login Details web app not configured -> skip silently.
      const details = currentLoginDetails || {};
      let hostname = '';
      try {
        hostname = os.hostname() || '';
      } catch (exc) {
        logger.warning(`login details: could not read hostname: ${exc.message}`);
      }
      await loginDetails.appendLoginDetails(
        url,
        {
          hostname,
          username: details.username || '',
          password: details.password || '',
          tickets: details.tickets || 0,
        },
        { timeout: 15 }
      );
    } catch (exc) {
      // Best-effort: log a warning only (no password) and swallow.
      logger.warning(`login details: run-end append failed: ${exc.message}`);
    }
  }

  /** Drain the child's combined output line-by-line into the transcript. */
  function attachReader(child, runId) {
    let bookedFired = false; // guard so action=booked fires at most once per run
    let loginDetailsFired = false; // guard so the run-end append fires at most once
    // The JS engine wrote logs/booking/run-<stamp>.log itself; the Python engine
    // does not, so the dashboard saves the transcript (Logs > Recent runs).
    const bookingLog = openBookingLog(logRoot());

    const feed = (line) => {
      const clean = line.replace(/\n$/, '');
      bookingLog.write(clean);
      if (state.runId !== runId) return; // superseded run
      state.append(clean);

      // Booking-success signal: when the engine reports payment completion and
      // a username is locked, record the booking (clears the lock). Best-effort.
      if (!bookedFired && clean.includes(BOOKING_SUCCESS_MARKER)) {
        const locked = lockState.getLocked();
        const webappUrl = currentWebappUrl();
        if (locked && webappUrl) {
          bookedFired = true;
          lockState.clearLocked();
          Promise.resolve()
            .then(() => appsScript.booked(webappUrl, locked, 0, { timeout: 15 }))
            .catch((exc) => logger.warning(`booked call failed: ${exc.message}`));
        }
      }
    };
    if (child.stdout) {
      readline.createInterface({ input: child.stdout }).on('line', feed);
    }
    if (child.stderr) {
      readline.createInterface({ input: child.stderr }).on('line', feed);
    }
    const onEnd = (code) => {
      if (state.runId !== runId) return;
      const exitCode = code == null ? null : code;
      state.finish(exitCode);
      if (exitCode === 0) {
        logger.info(`run ${runId} finished with exit code 0`);
      } else {
        logger.warning(`run ${runId} exited with code ${exitCode}`);
      }

      // Append exactly one Login Details row per run, regardless of booking
      // success/failure or exit code. Guarded so it fires at most once.
      if (!loginDetailsFired) {
        loginDetailsFired = true;
        Promise.resolve()
          .then(() => appendLoginDetailsOnEnd())
          .catch((exc) => logger.warning(`login details: run-end append failed: ${exc.message}`));
      }

      // Release the reservation on run finish if it is still held (i.e. the run
      // did not end in a confirmed booking). Best-effort, never throws.
      const locked = lockState.getLocked();
      const webappUrl = currentWebappUrl();
      if (locked && webappUrl) {
        lockState.clearLocked();
        pendingUnlock = Promise.resolve()
          .then(() => appsScript.unlock(webappUrl, locked, { timeout: 15 }))
          .catch((exc) => logger.warning(`unlock on finish failed: ${exc.message}`));
      }
    };
    child.on('exit', onEnd);
    // 'close' fires after stdout/stderr are drained, so no trailing lines are lost.
    child.on('close', () => bookingLog.close());
    child.on('error', () => bookingLog.close());
  }

  /**
   * Log in to TTD in a separate engine process. The password is passed through
   * the child env only, never argv or logs. The engine writes the saved session
   * file; the dashboard reads only its non-secret metadata. The transcript is
   * streamed to state.lines for /stream but is NOT fed to state.summary (it is
   * not a booking run) and NOT saved to logs/booking (it would show up as an
   * incomplete row in Logs > Recent runs).
   *
   * @param {string} username
   * @param {string} password
   * @returns {Promise<{ok:boolean,error:string|null}>}
   */
  function startLogin(username, password) {
    if (state.running || startingRun) {
      return Promise.resolve({ ok: false, error: 'a run is already in progress' });
    }
    if (loginChild || startingLogin) {
      return Promise.resolve({ ok: false, error: 'a login is already in progress' });
    }
    const spawnLoginNow = () => {
      if (state.running || startingRun) {
        return Promise.resolve({ ok: false, error: 'a run is already in progress' });
      }
      if (loginChild) {
        return Promise.resolve({ ok: false, error: 'a login is already in progress' });
      }
      const argv = [
        PYTHON_BIN,
        '-u',
        '-X',
        'utf8',
        '-m',
        'srivani_booking',
        '--config',
        'srivani-config.json',
        '--login-only',
        '--session-file',
        sessionFile,
        '--no-debug',
      ];
      let child;
      try {
        child = spawn(argv[0], argv.slice(1), {
          cwd: BRANCHES.js,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            TTD_USERNAME: username,
            TTD_PASSWORD: password,
            TTD_SESSION_FILE: sessionFile,
          },
        });
      } catch (exc) {
        return Promise.resolve({ ok: false, error: `failed to start login: ${exc.message || exc}` });
      }
      loginChild = child;
      logger.info(`TTD login started for ${username}`);
      // Reset the transcript like a run start, but leave state.summary and
      // state.running alone so Run Status / Run Result are not affected.
      state.lines = [];
      state.finished = false;
      state.exitCode = null;
      state.runId += 1;
      const loginRunId = state.runId;
      const forwardLine = (line) => {
        if (state.runId !== loginRunId) return;
        state.lines.push(line);
        state.emit('line');
      };
      const endLoginStream = (code) => {
        if (state.runId !== loginRunId) return;
        state.running = false;
        state.finished = true;
        state.exitCode = code;
        state.emit('end');
      };
      const isRealChild = typeof child.pid === 'number';
      const rlOut = child.stdout ? readline.createInterface({ input: child.stdout }) : null;
      const rlErr = child.stderr ? readline.createInterface({ input: child.stderr }) : null;
      rlOut?.on('line', forwardLine);
      rlErr?.on('line', forwardLine);
      return new Promise((resolve) => {
        let output = '';
        let settled = false;
        let closeFallbackTimer = null;
        let sawExitCode = null;
        const append = (chunk) => {
          output = (output + chunk.toString()).slice(-8000);
        };
        const finish = (result) => {
          if (settled) return;
          settled = true;
          if (closeFallbackTimer) {
            clearTimeout(closeFallbackTimer);
            closeFallbackTimer = null;
          }
          rlOut?.close();
          rlErr?.close();
          if (loginChild === child) loginChild = null;
          resolve(result);
        };
        const finishFromExit = (code) => {
          const exitCode = code === null ? 130 : code;
          endLoginStream(exitCode);
          if (code === 0) {
            finish({ ok: true, error: null });
            return;
          }
          const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
          finish({
            ok: false,
            error: lines[lines.length - 1] || `TTD login exited with code ${code}`,
          });
        };
        if (child.stdout) child.stdout.on('data', append);
        if (child.stderr) child.stderr.on('data', append);
        child.on('error', (err) => {
          endLoginStream(1);
          finish({ ok: false, error: `failed to start login: ${err.message || err}` });
        });
        child.on('close', (code) => {
          finishFromExit(code ?? sawExitCode);
        });
        child.on('exit', (code) => {
          sawExitCode = code;
          if (!isRealChild) {
            finishFromExit(code);
            return;
          }
          closeFallbackTimer = setTimeout(() => finishFromExit(code), 250);
          closeFallbackTimer.unref?.();
        });
      });
    };
    if (!keepAliveChild) {
      return spawnLoginNow();
    }
    startingLogin = true;
    const ka = keepAliveChild;
    keepAliveChild = null;
    return terminateChild(ka)
      .catch(() => {})
      .then(() => {
        startingLogin = false;
        return spawnLoginNow();
      });
  }
  /** Stop an in-progress login or keep-alive process. The saved session is cleared by the route. */
  async function logout() {
    const child = loginChild;
    loginChild = null;
    const ka = keepAliveChild;
    keepAliveChild = null;
    await Promise.all([terminateChild(child), terminateChild(ka)]);
    return { ok: true };
  }
  /**
   * Quietly ping TTD for the saved session while idle so it stays active
   * between login and Start. Never touches state.lines.
   */
  function keepSessionAlive() {
    if (state.running || startingRun || loginChild || startingLogin || keepAliveChild) {
      return Promise.resolve({ ok: false, skipped: 'busy' });
    }
    const session = readSession(sessionFile);
    if (!session) {
      return Promise.resolve({ ok: false, skipped: 'no-session' });
    }
    const argv = [
      PYTHON_BIN,
      '-u',
      '-X',
      'utf8',
      '-m',
      'srivani_booking',
      '--config',
      'srivani-config.json',
      '--session-keepalive',
      '--session-file',
      sessionFile,
      '--no-debug',
    ];
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: BRANCHES.js,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          TTD_SESSION_FILE: sessionFile,
        },
      });
    } catch (exc) {
      logger.warning(`TTD session keep-alive spawn failed: ${exc.message || exc}`);
      return Promise.resolve({ ok: false, transient: true });
    }
    keepAliveChild = child;
    return new Promise((resolve) => {
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        if (keepAliveChild === child) keepAliveChild = null;
        resolve(res);
      };
      if (child.stdout) child.stdout.on('data', () => {});
      if (child.stderr) child.stderr.on('data', () => {});
      child.on('error', (err) => {
        logger.warning(`TTD session keep-alive error: ${err.message || err}`);
        done({ ok: false, transient: true });
      });
      child.on('exit', (code) => {
        if (code === 0) {
          logger.info(`TTD session keep-alive OK for ${session.username}`);
          done({ ok: true, expired: false });
        } else if (code === 4) {
          clearSession(sessionFile);
          logger.warning(`Saved TTD session for ${session.username} expired on TTD server; cleared.`);
          done({ ok: false, expired: true });
        } else {
          logger.warning(`TTD session keep-alive exited with code ${code}; keeping saved session.`);
          done({ ok: false, transient: true });
        }
      });
    });
  }
  /**
   * Start the branch's book script. Returns {ok, error}. `env`, when given, is
   * merged onto process.env for the child (e.g. TTD_USERNAME/TTD_PASSWORD). It
   * is never logged; only the argv is logged, and the password is never on argv.
   *
   * Ordering matches Flask: ensureCheckoutBrowser runs BEFORE the running check.
   */
  async function startRun(
    branch,
    tab,
    no_ntp,
    show_aadhaar,
    inject,
    inject_position,
    continue_race_count = null,
    gateway = null,
    env = null,
    continue_lead_ms = null,
    tickets = 0,
    quota_refresh = true,
    quota_refresh_seconds = null,
    continue_parallel = true
  ) {
    // Remember the branch so the booked/unlock hooks can resolve its web app.
    currentBranch = branch;

    // Capture the Login Details for the run-end append from what startRun was
    // already given: username/password come from the child's env (never argv),
    // tickets is passed by the caller. Re-using env avoids an extra sheet read.
    currentLoginDetails = {
      username: (env && env.TTD_USERNAME) || '',
      password: (env && env.TTD_PASSWORD) || '',
      tickets: Number(tickets) || 0,
    };

    // build_argv may throw BranchError; the caller maps it to 400.
    const argv = buildArgv(
      branch,
      tab,
      no_ntp,
      show_aadhaar,
      inject,
      inject_position,
      continue_race_count,
      gateway,
      continue_lead_ms,
      quota_refresh,
      quota_refresh_seconds,
      continue_parallel
    );

    if (state.running || startingRun) {
      return { ok: false, error: 'a run is already in progress' };
    }
    if (loginChild || startingLogin) {
      return { ok: false, error: 'TTD login is in progress' };
    }
    startingRun = true;
    try {
      // Ensure the payment checkout browser is live BEFORE we create any order.
      const browser = await ensureCheckoutBrowser(branch);
      if (!browser.ok) {
        return { ok: false, error: browser.error };
      }
      // Single-threaded critical section (Node JS thread).
      if (state.running) {
        return { ok: false, error: 'a run is already in progress' };
      }
      if (loginChild || startingLogin) {
        return { ok: false, error: 'TTD login is in progress' };
      }
      if (keepAliveChild) {
        const ka = keepAliveChild;
        keepAliveChild = null;
        await terminateChild(ka);
      }
      // Move any leftover markers from a prior run into logs/attempt and logs/payment so the
      // engine's "Attempt already exists" guard does not block this fresh Start.
      // Archived (not deleted), so a prior attempt can still be reviewed.
      archiveMarkers(branch);
      // Fresh transcript for this run.
      state.lines = [];
      state.finished = false;
      state.exitCode = null;
      state.runId += 1;
      if (state.summary) state.summary.start();
      const runId = state.runId;
      let child;
      try {
        // The booking reuses the saved session from the pre-login (never logs in itself).
        child = spawn(argv[0], argv.slice(1).concat(['--session-file', sessionFile, '--require-session']), {
          cwd: BRANCHES[branch],
          stdio: ['ignore', 'pipe', 'pipe'],
          // VERBOSE=1 makes the engine print its full numbered transcript, which
          // the dashboard turns into the step bar. The engine's behaviour is the
          // same; only how much it prints changes (the booking log is written
          // either way).
          env: { ...process.env, ...(env || {}), TTD_SESSION_FILE: sessionFile, VERBOSE: '1' },
        });
      } catch (exc) {
        logger.error(`failed to start process ${JSON.stringify(argv)}: ${exc}`);
        return { ok: false, error: `failed to start process: ${exc.message || exc}` };
      }
      state.process = child;
      state.running = true;
      logger.info(`run ${runId} started: branch=${branch} tab=${tab} argv=${JSON.stringify(argv)}`);
      attachReader(child, runId);
      return { ok: true, error: null };
    } finally {
      startingRun = false;
    }
  }
  /** Wait up to `ms` for the child to exit; resolves true if it exited. */
  function waitForExit(child, ms) {
    return new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(true);
        return;
      }
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.removeListener('exit', onExit);
        resolve(val);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(false), ms);
      child.once('exit', onExit);
    });
  }

  /** Gracefully terminate a spawned child process: SIGINT -> ~5s -> SIGTERM -> ~3s -> SIGKILL. */
  async function terminateChild(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    try {
      child.kill('SIGINT');
    } catch {
      return;
    }
    if (await waitForExit(child, 5000)) {
      return;
    }
    try {
      child.kill('SIGTERM');
    } catch {
      return;
    }
    if (await waitForExit(child, 3000)) {
      return;
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
  /**
   * Terminate the running process. SIGINT -> ~5s -> SIGTERM -> ~3s -> SIGKILL.
   * Returns {ok, message}.
   */
  async function stopRun() {
    const child = state.process;
    const running = state.running;

    if (!running || child == null) {
      return { ok: false, message: 'no run is in progress' };
    }

    try {
      child.kill('SIGINT');
    } catch {
      return { ok: true, message: 'stopped' };
    }
    if (await waitForExit(child, 5000)) {
      return { ok: true, message: 'stopped' };
    }
    child.kill('SIGTERM');
    if (await waitForExit(child, 3000)) {
      return { ok: true, message: 'stopped' };
    }
    child.kill('SIGKILL');
    return { ok: true, message: 'stopped' };
  }

  /**
   * Called when the service is stopping or restarting. Stops a booking that is
   * in progress (so no orphaned engine keeps running with nobody watching),
   * then releases the locked username so it is free for others straight away.
   * Best-effort and never throws.
   */
  async function shutdown() {
    try {
      if (state.running && state.process) {
        logger.warning('service stopping: stopping the booking in progress');
        await stopRun();
      }
      await Promise.all([terminateChild(loginChild), terminateChild(keepAliveChild)]);
      // The run-end hook releases the username; wait for that call to finish.
      if (pendingUnlock) await pendingUnlock;
      // Still locked (a username was locked but no run was started, or the
      // run-end release did not happen): release it here.
      const locked = lockState.getLocked();
      if (locked) {
        let url = currentWebappUrl();
        if (!url && typeof lockState.getLockedBranch === 'function') {
          const lockBranch = lockState.getLockedBranch();
          try {
            url = lockBranch ? webappUrlFor(lockBranch) || null : null;
          } catch {
            url = null;
          }
        }
        lockState.clearLocked();
        if (url) {
          await appsScript.unlock(url, locked, { timeout: 15 });
          logger.info('service stopping: released the locked username');
        } else {
          logger.warning('service stopping: could not release the username (no web app URL)');
        }
      }
    } catch (exc) {
      logger.warning(`shutdown cleanup failed: ${exc.message}`);
    }
  }

  /**
   * "Clear previous attempt": archive the branch's leftover attempt/payment
   * marker files out of the engine folder (same move a Start does), so the
   * engine's "Attempt already exists" guard no longer applies. They are moved to
   * logs/srivani-log, not deleted, so the attempt can still be checked later.
   * Refused while a run is active.
   */
  function clearAttempt(branch) {
    if (state.running) {
      return { ok: false, error: 'A run is in progress. Stop it before clearing the attempt.' };
    }
    if (!(branch in BRANCHES)) return { ok: false, error: 'unknown branch' };
    const moved = archiveMarkers(branch);
    return { ok: true, cleared: moved.length };
  }

  return { startRun, stopRun, shutdown, clearAttempt, startLogin, logout, keepSessionAlive };
}
