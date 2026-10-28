import React, { useEffect, useState } from 'react';
import { applyThemeToBody, readTheme } from '../hooks/useSettings.js';

// Mirrors server/templates/login.html: centered neumorphic card, logo, a
// "Sign in to continue" subtitle, username (autofocus, autocomplete username),
// password (autocomplete current-password), a "Sign in" button, and an inline
// error region (role="alert"). Submits via fetch to /login with
// Accept: application/json so the server replies with JSON, and reads `next`
// from the URL (the server catch-all put it there before React mounted).
export default function Login() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');

  // The login page follows the theme last picked on the dashboard (shared
  // localStorage key), defaulting to light. It has no theme switcher.
  useEffect(() => {
    document.body.classList.add('login-body');
    applyThemeToBody(readTheme());
    return () => {
      document.body.classList.remove('login-body');
    };
  }, []);

  async function handleSubmit(event) {
    event.preventDefault();
    setError('');
    const params = new URLSearchParams(window.location.search);
    const next = params.get('next') || '';
    try {
      const resp = await fetch('/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({ username, password, next }),
      });
      let data = null;
      try {
        data = await resp.json();
      } catch {
        data = null;
      }
      if (resp.ok && data && data.ok) {
        window.location.assign(data.redirect || '/');
        return;
      }
      setError((data && data.error) || 'Invalid username or password.');
    } catch {
      setError('Invalid username or password.');
    }
  }

  return (
    <main className="login-shell">
      <section className="login-card neu-card">
        <div className="brand login-brand">
          <img className="logo-img" src="/logo.png" alt="BAL" />
          <div>
            <p className="subtitle">Sign in to continue</p>
          </div>
        </div>

        {error ? (
          <p className="login-error" role="alert">
            {error}
          </p>
        ) : null}

        <form className="login-form" onSubmit={handleSubmit}>
          <div className="field">
            <label htmlFor="username">Username</label>
            <input
              type="text"
              id="username"
              name="username"
              autoComplete="username"
              autoFocus
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="password">Password</label>
            <input
              type="password"
              id="password"
              name="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>

          <button type="submit" className="neu-submit login-submit">
            Sign in
          </button>
        </form>
      </section>
    </main>
  );
}
