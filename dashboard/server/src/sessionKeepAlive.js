/**
 * Background scheduler that keeps a saved TTD session alive while the
 * dashboard sits idle between "Log in to TTD" and "Start".
 *
 * Pings via `--session-keepalive` (`/dms/darshansummarySrivaniCurrentDay`)
 * whenever `lastActiveAt` reaches `maxIdleMs` (default 8 minutes), preventing
 * idle token expiry without interfering with running jobs or unit tests.
 */

import { SESSION_FILE } from './config.js';
import { readSession as realReadSession } from './session.js';

export function startSessionKeepAlive({
  runner,
  state = null,
  sessionFile = SESSION_FILE,
  maxIdleMs = 8 * 60 * 1000,
  checkEveryMs = 60 * 1000,
  readSessionFn = realReadSession,
  nowFn = () => Date.now(),
} = {}) {
  let inFlight = null;

  async function tick() {
    if (state && state.running) {
      return { ran: false, reason: 'running' };
    }
    if (!runner || typeof runner.keepSessionAlive !== 'function') {
      return { ran: false, reason: 'no-runner' };
    }
    const session = readSessionFn(sessionFile);
    if (!session) {
      return { ran: false, reason: 'no-session' };
    }
    const lastActiveMs = Date.parse(session.lastActiveAt || session.createdAt || '');
    const due = !Number.isFinite(lastActiveMs) || nowFn() - lastActiveMs >= maxIdleMs;
    if (!due) {
      return { ran: false, reason: 'fresh' };
    }
    if (inFlight) {
      return inFlight;
    }
    inFlight = (async () => {
      try {
        const result = await runner.keepSessionAlive();
        return { ran: true, result };
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  let timer = null;
  if (checkEveryMs > 0) {
    timer = setInterval(() => {
      tick().catch(() => {});
    }, checkEveryMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  return {
    tick,
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
