/**
 * Entry point: resolve CLIENT_DIST, create the shared RunState, build the app,
 * and listen on HOST/PORT (defaults 127.0.0.1:5005).
 */

import path from 'node:path';
import { buildApp } from './app.js';
import { state } from './runState.js';
import { PROJECT_ROOT, SESSION_FILE } from './config.js';
import { startSessionKeepAlive } from './sessionKeepAlive.js';

const CLIENT_DIST =
  process.env.CLIENT_DIST || path.join(PROJECT_ROOT, 'dashboard', 'client', 'dist');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number.parseInt(process.env.PORT || '5005', 10);

const app = buildApp({ state, deps: { clientDist: CLIENT_DIST } });

// Keep a saved TTD session alive while the dashboard sits idle after Login.
const keepAlive = startSessionKeepAlive({
  runner: app.locals.runner,
  state,
  sessionFile: SESSION_FILE,
});
keepAlive.tick().catch(() => {});
const server = app.listen(PORT, HOST, () => {
  // eslint-disable-next-line no-console
  console.log(`Booking dashboard listening on http://${HOST}:${PORT}`);
});

// When the service is stopped or restarted (Ctrl+C, `kill`, systemd/launchd
// restart), stop a booking that is in progress and release the locked
// username before exiting, so nothing is left running and the name is free.
let shuttingDown = false;
async function shutDown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  keepAlive.stop();
  // eslint-disable-next-line no-console
  console.log(`${signal} received: stopping the booking and releasing the username...`);
  server.close();
  // Never hang the restart: give the cleanup a bounded time, then exit.
  const hardExit = setTimeout(() => process.exit(1), 30000);
  hardExit.unref();
  await app.locals.runner.shutdown();
  process.exit(0);
}
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => shutDown(signal));
}
