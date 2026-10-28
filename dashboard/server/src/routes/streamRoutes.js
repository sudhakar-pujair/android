/**
 * SSE stream route: GET /stream.
 *
 * Reproduces server/app.py's generator: per-connection cursor over the
 * append-only transcript, resume via Last-Event-ID / ?from, ": connected"
 * first, id:/data: frames, a 15s-idle keep-alive timer reset on each write, and
 * an "event: end" with the exit code once finished and fully flushed. Uses
 * RunState 'line'/'end' events (no busy-wait).
 */

import express from 'express';

/**
 * Coerce a resume cursor value to an integer >= 0. Mirrors Flask's
 * int(...) inside try/except -> 0, using Number.parseInt(value, 10).
 */
export function parseCursor(value) {
  if (value == null) return 0;
  const n = Number.parseInt(value, 10);
  if (Number.isNaN(n) || n < 0) return 0;
  return n;
}

/**
 * Format a single transcript line as an SSE frame given the pre-increment
 * cursor. The id: is the 1-based index of the next line to read.
 */
export function formatLineFrame(cursor, line) {
  return `id: ${cursor + 1}\ndata: ${line}\n\n`;
}

/** Format the terminal end frame. */
export function formatEndFrame(exitCode) {
  return `event: end\ndata: ${exitCode}\n\n`;
}

/**
 * @param {object} opts
 * @param {import('../runState.js').RunState} opts.state
 */
export function createStreamRouter({ state }) {
  const router = express.Router();

  router.get('/', (req, res) => {
    const headerId = req.headers['last-event-id'];
    const fromQuery = req.query.from;
    let cursor = parseCursor(headerId != null ? headerId : fromQuery);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    res.flushHeaders?.();

    res.write(': connected\n\n');

    let keepAliveTimer = null;
    let closed = false;

    const armKeepAlive = () => {
      if (keepAliveTimer) clearTimeout(keepAliveTimer);
      keepAliveTimer = setTimeout(() => {
        if (closed) return;
        res.write(': keep-alive\n\n');
        armKeepAlive();
      }, 15000);
    };

    const flush = () => {
      if (closed) return;
      // Flush any new lines at or after the cursor.
      while (cursor < state.lines.length) {
        const line = state.lines[cursor];
        res.write(formatLineFrame(cursor, line));
        cursor += 1;
        armKeepAlive(); // reset idle timer on each write
      }
      // End only once the run is finished AND every buffered line is flushed.
      if (state.finished && cursor >= state.lines.length) {
        res.write(formatEndFrame(state.exitCode));
        cleanup();
        res.end();
      }
    };

    const onLine = () => flush();
    const onEnd = () => flush();

    function cleanup() {
      if (closed) return;
      closed = true;
      if (keepAliveTimer) clearTimeout(keepAliveTimer);
      state.removeListener('line', onLine);
      state.removeListener('end', onEnd);
    }

    state.on('line', onLine);
    state.on('end', onEnd);

    req.on('close', cleanup);
    res.on('close', cleanup);

    armKeepAlive();
    // Flush whatever is already buffered (and end if already finished).
    flush();
  });

  return router;
}
