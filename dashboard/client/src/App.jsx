import React, { useEffect, useState } from 'react';
import Login from './components/Login.jsx';
import Dashboard from './components/Dashboard.jsx';
import { onUnauthorized, probeAuth } from './api.js';

// Top-level auth gate. The server catch-all is the PRIMARY gate: it redirects
// unauthenticated non-/login page GETs to /login?next= before React mounts.
// This probe only decides Login-vs-Dashboard once the shell has loaded (e.g.
// the SPA is sitting on /login, or a session expires mid-session and a later
// API call returns 401, which flips the app back to Login).
export default function App() {
  // null = probing, true = authed, false = show Login.
  const [authed, setAuthed] = useState(null);

  useEffect(() => {
    let active = true;
    probeAuth().then((ok) => {
      if (active) setAuthed(ok);
    });
    // A 401 from any later api.js call flips back to Login.
    const unsub = onUnauthorized(() => setAuthed(false));
    return () => {
      active = false;
      unsub();
    };
  }, []);

  if (authed === null) return null; // brief probe; render nothing
  return authed ? <Dashboard /> : <Login />;
}
