/**
 * Ensure a debuggable checkout browser is live before a booking starts.
 *
 * Port of server/app.py's ensure_checkout_browser (+ _payment_debug_port and
 * _debug_port_alive). Never throws for an expected failure (missing/non-
 * executable helper, headless environment, port never comes up): those are
 * returned as {ok:false, error} so the server does not crash.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { BRANCHES, BranchError, PROJECT_ROOT, DEFAULT_PAYMENT_DEBUG_PORT } from './config.js';
import { logger } from './logging.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * CDP remote-debugging port the checkout attaches to for this branch, read
 * fresh from srivani-config.json. Falls back to DEFAULT_PAYMENT_DEBUG_PORT when
 * the key is absent or the config is unreadable/invalid.
 */
export function paymentDebugPort(branch) {
  if (!(branch in BRANCHES)) {
    throw new BranchError(`invalid branch: '${branch}'`);
  }
  const configPath = path.join(BRANCHES[branch], 'srivani-config.json');
  try {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    const port = Number(config.payment_remote_debugging_port ?? DEFAULT_PAYMENT_DEBUG_PORT);
    if (Number.isFinite(port)) return port;
    return DEFAULT_PAYMENT_DEBUG_PORT;
  } catch {
    return DEFAULT_PAYMENT_DEBUG_PORT;
  }
}

/**
 * Return true if a debuggable browser answers on the CDP port. Probes
 * http://127.0.0.1:<port>/json/version with a short timeout. Any connection
 * error / non-200 means not up.
 */
async function _debugPortAlive(port, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: controller.signal,
    });
    return resp.status === 200;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ensure a debuggable checkout browser is live. Returns {ok, error}. On
 * success error is null. On failure error is a user-facing string explaining
 * what to do. Never throws for an expected failure.
 */
export async function ensureCheckoutBrowser(branch) {
  const port = paymentDebugPort(branch);

  // Fast path: a debuggable browser is already listening.
  if (await _debugPortAlive(port)) {
    logger.info(`checkout browser already live on port ${port} for branch ${branch}`);
    return { ok: true, error: null };
  }

  // Windows has no bash: use the PowerShell port of the helper there.
  const script = path.join(
    PROJECT_ROOT,
    process.platform === 'win32' ? 'start-chrome-debug.ps1' : 'start-chrome-debug.sh'
  );
  const isPs1 = script.toLowerCase().endsWith('.ps1');
  if (!fs.existsSync(script) || !fs.statSync(script).isFile()) {
    const msg =
      `Checkout browser is not running on port ${port} and the helper ${script} ` +
      'was not found. Start a debuggable browser manually (e.g. ' +
      './start-chrome-debug.sh) before booking.';
    logger.error(`ensure_checkout_browser: helper missing at ${script}`);
    return { ok: false, error: msg };
  }
  try {
    if (!isPs1) fs.accessSync(script, fs.constants.X_OK);
  } catch {
    const msg =
      `Checkout browser is not running on port ${port} and the helper ${script} ` +
      "is not executable. Run 'chmod +x start-chrome-debug.sh' and/or start the " +
      'browser manually before booking.';
    logger.error(`ensure_checkout_browser: helper not executable: ${script}`);
    return { ok: false, error: msg };
  }

  // Launch the helper, passing the branch's port through PORT= so a customized
  // port is honored.
  logger.info(`checkout browser not on port ${port}; launching ${script} for branch ${branch}`);
  const env = { ...process.env, PORT: String(port) };
  let stderrTail = '';
  let spawnError = null;
  let child;
  try {
    const [cmd, args] = isPs1
      ? ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script]]
      : [script, []];
    child = spawn(cmd, args, {
      cwd: PROJECT_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (exc) {
    const msg =
      `Could not run the checkout browser helper ${script}: ${exc}. Start a ` +
      `debuggable browser on port ${port} manually (e.g. ./start-chrome-debug.sh) ` +
      'before booking.';
    logger.error(`ensure_checkout_browser: failed to run helper: ${exc}`);
    return { ok: false, error: msg };
  }

  const stderrChunks = [];
  child.stderr?.on('data', (d) => stderrChunks.push(d.toString()));
  child.on('error', (err) => {
    spawnError = err;
  });

  // Give the helper ~20s; if it has not exited, continue to the poll loop
  // anyway (it may background Chrome and return, or run long).
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const t = setTimeout(done, 20000);
    child.once('exit', () => {
      clearTimeout(t);
      done();
    });
    child.once('error', () => {
      clearTimeout(t);
      done();
    });
  });

  if (spawnError) {
    const msg =
      `Could not run the checkout browser helper ${script}: ${spawnError}. Start a ` +
      `debuggable browser on port ${port} manually (e.g. ./start-chrome-debug.sh) ` +
      'before booking.';
    logger.error(`ensure_checkout_browser: failed to run helper: ${spawnError}`);
    return { ok: false, error: msg };
  }

  if (stderrChunks.length > 0) {
    const lines = stderrChunks.join('').trim().split('\n');
    stderrTail = lines.slice(-3).join(' | ');
  }

  // Poll up to ~15s for the port to come up.
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await _debugPortAlive(port)) {
      logger.info(`checkout browser is now live on port ${port} for branch ${branch}`);
      return { ok: true, error: null };
    }
    await sleep(500);
  }

  let msg =
    `Could not start the payment checkout browser on port ${port}. Booking was ` +
    'not started so no unpayable order is created. Start a debuggable browser ' +
    `manually by running ./start-chrome-debug.sh (set PORT=${port} if needed) on ` +
    'a machine with a desktop, then try again.';
  if (stderrTail) {
    msg += ` Helper said: ${stderrTail}`;
  }
  logger.error(`ensure_checkout_browser: port ${port} not live after launch for branch ${branch}`);
  return { ok: false, error: msg };
}
