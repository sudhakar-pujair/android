/**
 * Auth routes: GET /login (serve SPA shell unauthenticated), POST /login
 * (content-negotiated credential check), GET|POST /logout.
 *
 * Reproduces server/app.py's login/logout. The password is never logged.
 */

import express from 'express';
import { checkCredentials, isSafeNext } from '../auth.js';
import { logger } from '../logging.js';

/**
 * @param {object} opts
 * @param {(req,res)=>void} opts.serveShell  serves the SPA shell (or dev notice)
 */
export function createAuthRouter({ serveShell }) {
  const router = express.Router();
  const urlencoded = express.urlencoded({ extended: false });

  // GET /login -> SPA shell, unauthenticated. The React app renders the login
  // screen and reads ?next= from window.location.
  router.get('/login', (req, res) => serveShell(req, res));

  router.post('/login', urlencoded, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const username = typeof body.username === 'string' ? body.username : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const next = typeof body.next === 'string' ? body.next : '';

    const wantsJson = req.accepts(['html', 'json']) === 'json' ||
      (req.headers.accept || '').includes('application/json');

    if (checkCredentials(username, password)) {
      req.session.logged_in = true;
      // Never log the password.
      logger.info(`login success for user '${username}'`);
      const redirect = isSafeNext(next) ? next : '/';
      if (wantsJson) {
        return res.status(200).json({ ok: true, redirect });
      }
      return res.redirect(redirect);
    }

    // Never log the attempted password.
    logger.warning(`login failed for user '${username}'`);
    if (wantsJson) {
      return res.status(401).json({ ok: false, error: 'Invalid username or password.' });
    }
    res.status(401);
    return serveShell(req, res);
  });

  const logout = (req, res) => {
    req.session = null;
    logger.info('logout');
    return res.redirect('/login');
  };
  router.get('/logout', logout);
  router.post('/logout', logout);

  return router;
}
