/**
 * Run summary API for the home page.
 *
 *   GET /api/run   -> the current (or last) run as structured steps + result
 *   GET /api/runs  -> recent runs, newest first, each summarised from its saved
 *                     booking log (logs/booking/run-<timestamp>.log)
 *
 * Both are read-only and mounted behind requireAuth. Nothing here changes how a
 * booking runs; it only reads the transcript the engine already produces.
 */

import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { summarizeLog } from '../runSummary.js';
import { defaultLogRoot } from './logRoutes.js';

const MAX_RUNS = 20;
const MAX_PARSE_BYTES = 1024 * 1024; // booking logs are small; skip anything odd
const NAME_RE = /^run-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})\.log$/;

/** run-20261111-153545-218.log -> ISO time (the engine stamps these in IST). */
export function startedAtFromName(name) {
  const m = NAME_RE.exec(name);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}+05:30`;
}

/**
 * @param {object} opts
 * @param {import('../runState.js').RunState} opts.state
 * @param {() => string} [opts.logRoot]
 */
export function createRunRouter({ state, logRoot = defaultLogRoot }) {
  const router = express.Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  router.get('/run', (req, res) => {
    const snap = state.summary ? state.summary.snapshot() : {};
    // The run state's own flags are authoritative for running / finished.
    return res.json({
      ...snap,
      runId: state.runId,
      running: !!state.running,
      finished: !!state.finished,
      exitCode: state.exitCode,
    });
  });

  router.get('/runs', (req, res) => {
    const dir = path.join(logRoot(), 'booking');
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return res.json({ runs: [] });
    }
    const files = [];
    for (const e of entries) {
      if (!e.isFile() || !NAME_RE.test(e.name)) continue;
      try {
        const st = fs.lstatSync(path.join(dir, e.name));
        files.push({ name: e.name, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        /* vanished */
      }
    }
    files.sort((a, b) => (a.name < b.name ? 1 : -1)); // names sort by time
    const runs = files.slice(0, MAX_RUNS).map((f) => {
      let summary = null;
      if (f.size <= MAX_PARSE_BYTES) {
        try {
          summary = summarizeLog(fs.readFileSync(path.join(dir, f.name), 'utf8'));
        } catch {
          summary = null;
        }
      }
      return {
        name: f.name,
        startedAt: startedAtFromName(f.name),
        size: f.size,
        username: summary ? summary.username : null,
        bank: summary && summary.bank ? summary.bank.name : null,
        orderId: summary ? summary.orderId : null,
        result: summary
          ? {
              status: summary.result.status,
              title: summary.result.title,
              message: summary.result.message,
            }
          : { status: 'incomplete', title: 'Incomplete', message: '' },
      };
    });
    return res.json({ runs });
  });

  return router;
}
