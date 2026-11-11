/**
 * Single global current-run state.
 *
 * Direct analogue of server/app.py's RunState (which used a lock + condition
 * variable). Node is single-threaded for JS execution so there is no data race
 * on the transcript; the coordination the condition variable provided (wake SSE
 * readers on a new line or on run end) is done with an EventEmitter.
 *
 * Output is an append-only transcript (never destructively consumed) so every
 * /stream consumer replays from its own cursor and no line is missed. runId is
 * bumped on each start so stale streams end.
 */

import { EventEmitter } from 'node:events';
import { RunSummary } from './runSummary.js';

export class RunState extends EventEmitter {
  constructor() {
    super();
    this.process = null; // ChildProcess or null
    this.lines = []; // append-only transcript of every output line
    this.running = false;
    this.finished = false; // true once the run has ended
    this.exitCode = null;
    this.runId = 0; // bumped each start so stale streams end
    // Structured view of the same transcript (steps, quota, result) for the UI.
    this.summary = new RunSummary();
  }

  append(line) {
    this.lines.push(line);
    try {
      this.summary.feed(line);
    } catch {
      /* the summary is a convenience; it must never break the raw transcript */
    }
    this.emit('line');
  }

  finish(code) {
    this.running = false;
    this.finished = true;
    this.exitCode = code;
    try {
      this.summary.finish(code);
    } catch {
      /* see append() */
    }
    this.emit('end');
  }
}

// Single shared instance, the analogue of module-level `state` in app.py.
export const state = new RunState();
