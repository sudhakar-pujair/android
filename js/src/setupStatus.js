#!/usr/bin/env node
/**
 * Node-world environment checker for the SRIVANI booking engine.
 *
 * Port of setup_status.py, re-specified for the Node.js toolchain (no venv,
 * no pip requirements, no importlib.metadata). Same output vocabulary:
 * [PASS] / [FAIL] / [SKIP] / [WARN], and exit code 1 on any [FAIL].
 *
 * Usage: node src/setupStatus.js [project-dir]
 *   project-dir  Optional path to the directory containing package.json.
 *                Defaults to the directory containing this script.
 *
 * Checks:
 *  1. Node >=18                       [PASS/FAIL]
 *  2. node_modules + dependencies     [PASS/FAIL]
 *  3. Playwright Chromium headless    [PASS/FAIL]
 *  4. srivani-config.json presence    [PASS/WARN]  (Node addition, no Python equivalent)
 *  5. Linux display variable          [WARN if absent]
 */

import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let failed = false;

function report(status, message) {
  process.stdout.write(`[${status}] ${message}\n`);
  if (status === 'FAIL') failed = true;
}

function detail(message) {
  const trimmed = message.trim();
  if (trimmed) {
    const indented = trimmed.split('\n').map(l => `       ${l}`).join('\n');
    process.stdout.write(indented + '\n');
  }
}

// ---------------------------------------------------------------------------
// Resolve project directory
// ---------------------------------------------------------------------------

// Optional positional argument: path to project dir (contains package.json)
const argDir = process.argv[2];
const projectDir = argDir
  ? resolve(argDir)
  : resolve(__dirname, '..');  // src/ is one level below the project root

// ---------------------------------------------------------------------------
// Check 1: Node >=18
// ---------------------------------------------------------------------------

const versionMatch = process.version.match(/^v(\d+)/);
const nodeMajor = versionMatch ? parseInt(versionMatch[1], 10) : 0;

if (nodeMajor < 18) {
  report('FAIL', `Node 18+ is required (found ${process.version}).`);
  report('SKIP', 'Package and browser checks require Node 18+.');
  process.exitCode = 1;
  process.exit();
}

report('PASS', `Node runtime: ${process.version}`);

// ---------------------------------------------------------------------------
// Check 2: node_modules and required dependencies
// ---------------------------------------------------------------------------

const nodeModulesPath = resolve(projectDir, 'node_modules');
if (!existsSync(nodeModulesPath)) {
  report('FAIL', 'node_modules not found. Run: npm install');
  report('SKIP', 'Browser check requires installed packages.');
  process.exitCode = failed ? 1 : 0;
  process.exit();
}

// Read package.json to get the required dependencies list.
let packageJson;
try {
  const req = createRequire(import.meta.url);
  packageJson = req(resolve(projectDir, 'package.json'));
} catch {
  report('FAIL', 'Could not read package.json to determine dependencies.');
  packageJson = { dependencies: {} };
}

const deps = Object.keys(packageJson.dependencies || {});
let allDepsOk = true;
for (const dep of deps) {
  const depPath = resolve(projectDir, 'node_modules', dep);
  if (!existsSync(depPath)) {
    report('FAIL', `Required package missing: ${dep}. Run: npm install`);
    allDepsOk = false;
  }
}

if (allDepsOk) {
  report('PASS', `Dependencies installed: ${deps.join(', ')}`);
} else {
  report('SKIP', 'Browser check requires all packages to be installed.');
  // Continue to config and display checks even if some deps are missing.
}

// ---------------------------------------------------------------------------
// Check 3: Playwright Chromium installed and runnable
// ---------------------------------------------------------------------------

if (allDepsOk) {
  let playwrightMod;
  try {
    playwrightMod = await import('playwright');
  } catch (err) {
    report('FAIL', `Cannot import playwright: ${err.message}. Run: npm install`);
    playwrightMod = null;
  }

  if (playwrightMod) {
    const { chromium } = playwrightMod;
    let execPath;
    try {
      execPath = chromium.executablePath();
    } catch (err) {
      execPath = null;
    }

    if (!execPath || !existsSync(execPath)) {
      report('FAIL', 'Playwright Chromium browser not installed. Run: npx playwright install chromium');
      report('SKIP', 'Chromium runtime check requires the installed browser.');
    } else {
      report('PASS', `Playwright Chromium executable: ${execPath}`);
      let browser = null;
      try {
        browser = await chromium.launch({ headless: true, timeout: 15000 });
        const page = await browser.newPage();
        const result = await page.evaluate(() => 1 + 1);
        if (result !== 2) {
          throw new Error('Chromium did not respond to the blank-page check.');
        }
        report('PASS', 'Chromium runtime and system dependencies (headless blank-page check)');
      } catch (err) {
        report('FAIL', 'Playwright/Chromium runtime check');
        const lines = String(err.message || err).split('\n');
        detail(lines.filter(l => !l.includes('<launching>')).join('\n'));
      } finally {
        if (browser !== null) {
          try { await browser.close(); } catch { /* ignore */ }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Check 4: srivani-config.json presence (Node-world addition, no Python equiv)
// ---------------------------------------------------------------------------

const configPath = resolve(projectDir, 'srivani-config.json');
if (existsSync(configPath)) {
  report('PASS', 'srivani-config.json found (contents not checked)');
} else {
  report('WARN', 'srivani-config.json not found. Create it before running the booking engine.');
}

// ---------------------------------------------------------------------------
// Check 5: Linux display (mirrors Python's WARN)
// ---------------------------------------------------------------------------

if (process.platform === 'linux') {
  const hasDisplay = process.env.DISPLAY || process.env.WAYLAND_DISPLAY;
  if (!hasDisplay) {
    report('WARN', 'No graphical display configured; visible capture and checkout need a display session.');
  }
}

// ---------------------------------------------------------------------------
// Exit
// ---------------------------------------------------------------------------

process.exitCode = failed ? 1 : 0;
