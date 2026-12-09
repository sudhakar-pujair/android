/**
 * Express app factory. buildApp({ state, deps }) wires middleware and routers
 * but does NOT call listen, so tests can drive it with supertest.
 *
 * deps (all optional, default to real implementations):
 *   - spawn, ensureCheckoutBrowser  -> injected into the runner (run.js)
 *   - sheet                          -> overrides for sheet functions (apiRoutes)
 *   - clientDist                     -> path to the built React client
 */

import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { state as defaultState } from './runState.js';
import { sessionMiddleware, requireAuth } from './auth.js';
import { requestLogger, logger } from './logging.js';
import { createRunner } from './run.js';
import { SESSION_FILE } from './config.js';
import { createAuthRouter } from './routes/authRoutes.js';
import { createApiRouter } from './routes/apiRoutes.js';
import { createStreamRouter } from './routes/streamRoutes.js';
import { createLogRouter } from './routes/logRoutes.js';
import { createRunRouter } from './routes/runRoutes.js';

export function buildApp({ state = defaultState, deps = {} } = {}) {
  const app = express();
  app.disable('x-powered-by');

  const clientDist = deps.clientDist || null;

  const runner = createRunner(state, {
    spawn: deps.spawn,
    ensureCheckoutBrowser: deps.ensureCheckoutBrowser,
    ...(deps.sessionFile ? { sessionFile: deps.sessionFile } : {}),
    appsScript: deps.appsScript,
    lockState: deps.lockState,
    webappUrlFor: deps.webappUrlFor,
    // Login Details append now fires at run end (inside the runner), not from
    // the Booked button, so the client + URL source are wired here.
    loginDetails: deps.loginDetails,
    ...(deps.getLoginDetailsUrl ? { getLoginDetailsUrl: deps.getLoginDetailsUrl } : {}),
    // Where run transcripts are saved (logs/booking); tests point it at a temp dir.
    ...(deps.bookingLogRoot ? { logRoot: deps.bookingLogRoot } : {}),
  });

  // Exposed so index.js can stop a running booking and release the username
  // when the service is asked to stop or restart.
  app.locals.runner = runner;
  // Serve the SPA shell (or a dev notice when the build is absent). Reused by
  // the login route and the auth-gated catch-all.
  let warnedNoDist = false;
  function serveShell(req, res) {
    if (clientDist) {
      const indexFile = path.join(clientDist, 'index.html');
      if (fs.existsSync(indexFile)) {
        return res.sendFile(indexFile);
      }
    }
    if (!warnedNoDist) {
      warnedNoDist = true;
      logger.warning(
        'client build not found; serving a dev notice. Run ' +
        '`npm --prefix client run build` or use the Vite dev server.'
      );
    }
    return res
      .status(200)
      .type('html')
      .send(
        '<!doctype html><title>Booking Dashboard</title>' +
        '<p>The React client has not been built yet. Run ' +
        '<code>npm --prefix client run build</code> or use the Vite dev server ' +
        '(the API still works).</p>'
      );
  }

  app.use(sessionMiddleware);
  app.use(requestLogger);

  // Auth routes (always reachable, no gate).
  app.use(createAuthRouter({ serveShell }));

  // Read-only log viewer for the Settings tab (debug logs + payment record).
  app.use('/api/logs', requireAuth, createLogRouter({ isRunning: () => !!state.running, ...(deps.logs || {}) }));

  // Structured view of the current run (steps, quota, result) and recent runs.
  app.use('/api', requireAuth, createRunRouter({ state, ...(deps.runs || {}) }));

  // API + stream routers, gated with JSON 401 when unauthenticated. This
  // includes /api/pilgrims (the one documented divergence from Flask).
  app.use(
    '/api',
    requireAuth,
    createApiRouter({
      runner,
      state,
      sheet: deps.sheet,
      appsScript: deps.appsScript,
      lockState: deps.lockState,
      sessionFile: deps.sessionFile || SESSION_FILE,
      requireSession: deps.requireSession !== false,
    })
  );
  app.use('/stream', requireAuth, createStreamRouter({ state }));

  // Static assets (does not intercept the routes mounted above).
  if (clientDist) {
    app.use(express.static(clientDist));
  }

  // Auth-gated SPA catch-all for any non-API GET that is not /login or /logout.
  app.get(/.*/, (req, res) => {
    if (!req.session || !req.session.logged_in) {
      return res.redirect(`/login?next=${encodeURIComponent(req.path)}`);
    }
    return serveShell(req, res);
  });

  // Final error-handling middleware: log stack to error.log, respond 500.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    logger.error(`Unhandled exception on ${req.method} ${req.path}`, err);
    if (res.headersSent) {
      return next(err);
    }
    return res.status(500).json({ ok: false, error: 'internal server error' });
  });

  return app;
}
