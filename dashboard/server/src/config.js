/**
 * Server constants and branch configuration.
 *
 * Direct analogue of the top-of-file constants and `load_branch_config` in
 * server/app.py. PROJECT_ROOT is resolved from this file's location
 * (dashboard/server/src/config.js -> up three levels to the workspace root),
 * so BRANCHES.js points at <workspace>/engine and start-chrome-debug.sh is at
 * PROJECT_ROOT/start-chrome-debug.sh. ENGINE_DIR env override (legacy JS_DIR honoured).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// dashboard/server/src -> dashboard/server -> dashboard -> workspace root.
export const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');

// Python engine directory. ENGINE_DIR wins; the legacy JS_DIR env is still honoured.
export const ENGINE_DIR =
  process.env.ENGINE_DIR || process.env.JS_DIR || path.join(PROJECT_ROOT, 'engine');
// Kept as an alias so existing imports (log routes) keep working.
export const JS_DIR = ENGINE_DIR;

// Root for runtime logs and the saved TTD session (token). LOG_ROOT/TTD_SESSION_FILE
// overrides match the engine's logRoot()/session-file resolution.
export const LOG_ROOT = process.env.LOG_ROOT
  ? path.resolve(process.env.LOG_ROOT)
  : path.join(PROJECT_ROOT, 'logs');
export const SESSION_FILE = process.env.TTD_SESSION_FILE
  ? path.resolve(process.env.TTD_SESSION_FILE)
  : path.join(LOG_ROOT, 'ttd-session.json');
// Branch -> engine directory map. Only the engine exists (API key stays 'js').
export const BRANCHES = {
  js: ENGINE_DIR,
};

// Payment gateways (banks) the UI offers and the server accepts. This list is
// the server-side source of truth; load_branch_config also exposes it.
export const ALLOWED_GATEWAYS = ['UNION', 'ICICI', 'HDFC'];
export const DEFAULT_GATEWAY = 'UNION';

// Default continue_race_count ("Retry times") used when the config omits it.
export const DEFAULT_CONTINUE_RACE_COUNT = 5;

// Default continue_lead_ms used when the branch config omits it.
export const DEFAULT_CONTINUE_LEAD_MS = 0;

// Default seconds before release at which the quota is refreshed.
export const DEFAULT_QUOTA_REFRESH_SECONDS = 30;
// Default inject position; accepted but ignored (queue injection removed).
export const DEFAULT_INJECT_POSITION = 2;

// Default CDP remote-debugging port the checkout attaches to when a branch's
// srivani-config.json omits payment_remote_debugging_port.
export const DEFAULT_PAYMENT_DEBUG_PORT = 9333;

/**
 * Resolve the Python executable that runs the engine. PYTHON_BIN env wins, else
 * the engine's own venv interpreter if present, else python3 (python on Windows).
 */
function resolvePythonBin() {
  if (process.env.PYTHON_BIN) return process.env.PYTHON_BIN;
  for (const rel of [['.venv', 'bin', 'python'], ['.venv', 'Scripts', 'python.exe']]) {
    const candidate = path.join(ENGINE_DIR, ...rel);
    if (fs.existsSync(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}
export const PYTHON_BIN = resolvePythonBin();

/**
 * Resolve the "Login Details" Apps Script web app /exec URL, read FRESH on
 * every call. Resolution order:
 *   1. The LOGIN_DETAILS_WEBAPP_URL environment variable (per-deploy override).
 *   2. The `sheet.login_details_webapp` key in engine/srivani-config.json, so the
 *      URL can travel with the repo/deploy without needing an env var set on
 *      the host (e.g. an EC2 box where the var was never exported).
 * Returns undefined (and the run-end append is skipped) when neither is set.
 */
export function loginDetailsWebappUrl() {
  const envUrl = process.env.LOGIN_DETAILS_WEBAPP_URL;
  if (envUrl && envUrl.trim()) return envUrl.trim();

  // Fall back to the committed config. Read it directly (not via branchConfig)
  // to avoid a circular import, and swallow any read/parse error so a missing
  // or malformed file simply yields undefined (append skipped, never throws).
  try {
    const configPath = path.join(ENGINE_DIR, 'srivani-config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    const url = (config.sheet || {}).login_details_webapp;
    return typeof url === 'string' && url.trim() ? url.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Raised for invalid branch / tab / flag combinations. */
export class BranchError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BranchError';
  }
}

/**
 * Normalize a raw payment gateway value. If it is a string whose trimmed
 * uppercase is one of ALLOWED_GATEWAYS, use it; otherwise DEFAULT_GATEWAY.
 */
export function normalizeGateway(raw) {
  if (typeof raw === 'string' && ALLOWED_GATEWAYS.includes(raw.trim().toUpperCase())) {
    return raw.trim().toUpperCase();
  }
  return DEFAULT_GATEWAY;
}

/**
 * Read <branch dir>/srivani-config.json FRESH on every call and return the
 * UI-facing config object. Matches server/app.py load_branch_config.
 *
 * @param {string} branch
 * @throws {BranchError} on an invalid branch
 * @throws {Error} (OSError/SyntaxError analogue) on an unreadable/invalid file
 */
export function loadBranchConfig(branch) {
  if (!(branch in BRANCHES)) {
    throw new BranchError(`invalid branch: '${branch}'`);
  }

  const configPath = path.join(BRANCHES[branch], 'srivani-config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

  const sheet = config.sheet || {};
  const tabs = sheet.tabs || {};

  return {
    tabs: Object.keys(tabs).sort(),
    default_tab: sheet.default_tab ?? null,
    continue_race_count: config.continue_race_count ?? DEFAULT_CONTINUE_RACE_COUNT,
    // Retry times applies to the engine.
    supports_retry_count: branch === 'js',
    // Continue lead (ms) supported on the engine.
    continue_lead_ms: config.continue_lead_ms ?? DEFAULT_CONTINUE_LEAD_MS,
    supports_continue_lead: branch === 'js',
    quota_refresh_seconds: config.quota_refresh_seconds ?? DEFAULT_QUOTA_REFRESH_SECONDS,
    payment_gateway: normalizeGateway(config.payment_gateway),
    gateways: [...ALLOWED_GATEWAYS],
  };
}
