/**
 * Entry point: resolve CLIENT_DIST, create the shared RunState, build the app,
 * and listen on HOST/PORT (defaults 127.0.0.1:5001, matching Flask).
 */

import path from 'node:path';
import { buildApp } from './app.js';
import { state } from './runState.js';
import { PROJECT_ROOT } from './config.js';

const CLIENT_DIST =
  process.env.CLIENT_DIST || path.join(PROJECT_ROOT, 'dashboard', 'client', 'dist');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number.parseInt(process.env.PORT || '5001', 10);

const app = buildApp({ state, deps: { clientDist: CLIENT_DIST } });

app.listen(PORT, HOST, () => {
  // eslint-disable-next-line no-console
  console.log(`Booking dashboard listening on http://${HOST}:${PORT}`);
});
