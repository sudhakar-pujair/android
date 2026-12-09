import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import App from '../src/App.jsx';
import Dashboard from '../src/components/Dashboard.jsx';

// Config returned by /api/config/js for the current srivani-config.json.
const CONFIG = {
  tabs: ['A1', 'A2', 'B1'],
  default_tab: null,
  continue_race_count: 10,
  supports_retry_count: true,
  continue_lead_ms: 100,
  quota_refresh_seconds: 30,
  supports_continue_lead: true,
  payment_gateway: 'UNION',
  gateways: ['UNION', 'ICICI', 'HDFC'],
};

// Build a fetch mock that routes by URL/method. `authed` controls whether the
// auth probe (GET /api/config/js) returns 200 or 401.
function makeFetch({ authed = true, startResult, lockResult, overrides = {} } = {}) {
  return vi.fn(async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    const json = (body, status = 200, ok = status < 400) => ({
      ok,
      status,
      json: async () => body,
    });

    if (url.startsWith('/api/config/js')) {
      if (!authed) return json({ error: 'authentication required' }, 401);
      return json(overrides.config || CONFIG);
    }
    if (url.startsWith('/api/usernames/js')) {
      // `usernamesSeq` (when provided) lets a test drive successive responses:
      // the first fetch returns entry 0, each later fetch advances, and the
      // last entry sticks. Falls back to the single `usernames` override.
      if (Array.isArray(overrides.usernamesSeq)) {
        const seq = overrides.usernamesSeq;
        const i = Math.min(makeFetch.usernamesCalls, seq.length - 1);
        makeFetch.usernamesCalls += 1;
        return json({ usernames: seq[i] });
      }
      return json({ usernames: overrides.usernames || ['user_a@x.com', 'user_b@x.com'] });
    }
    if (url.startsWith('/api/upi/js')) {
      return json({ upi_vpa: 'test@upi' });
    }
    if (url.startsWith('/api/pilgrims/js')) {
      return json({ pilgrims: overrides.pilgrims || [] });
    }
    if (url === '/api/lock' && method === 'POST') {
      makeFetch.lastLockBody = JSON.parse(opts.body);
      if (lockResult === 'already_locked') {
        return json({ ok: false, error: 'already_locked' }, 409);
      }
      return json({ ok: true });
    }
    // Saved TTD session (default: logged out). POST /api/login saves one.
    if (url === '/api/session') {
      return json(makeFetch.session || overrides.session || { loggedIn: false, username: '', userId: '' });
    }
    if (url === '/api/login' && method === 'POST') {
      makeFetch.lastLoginBody = JSON.parse(opts.body);
      makeFetch.loginCalls += 1;
      if (overrides.loginError) return json({ ok: false, error: overrides.loginError }, 400);
      makeFetch.session = {
        loggedIn: true,
        username: makeFetch.lastLoginBody.username,
        userId: '42',
      };
      return json({ ok: true, username: makeFetch.lastLoginBody.username, userId: '42' });
    }
    if (url === '/api/logout' && method === 'POST') {
      makeFetch.logoutCalls += 1;
      makeFetch.session = { loggedIn: false, username: '', userId: '' };
      return json({ ok: true });
    }
    if (url === '/api/start' && method === 'POST') {
      makeFetch.lastStartBody = JSON.parse(opts.body);
      return startResult || json({ ok: true });
    }
    if (url === '/api/stop' && method === 'POST') {
      return json({ ok: true, message: 'stopped' });
    }
    if (url === '/api/unlock' && method === 'POST') {
      makeFetch.lastUnlockBody = JSON.parse(opts.body);
      return json({ ok: true });
    }
    return json({}, 404);
  });
}

describe('Dashboard auth gate (App)', () => {
  beforeEach(() => {
    localStorage.clear();
    global.EventSource = class {
      constructor() {}
      close() {}
      addEventListener() {}
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows Login when the auth probe returns 401', async () => {
    vi.stubGlobal('fetch', makeFetch({ authed: false }));
    render(<App />);
    expect(await screen.findByText('Sign in to continue')).toBeInTheDocument();
  });

  it('renders the Dashboard when the auth probe returns 200', async () => {
    vi.stubGlobal('fetch', makeFetch({ authed: true }));
    render(<App />);
    expect(await screen.findByText('Booking Automation Launcher')).toBeInTheDocument();
  });
});

describe('Dashboard panels and data', () => {
  beforeEach(() => {
    localStorage.clear();
    makeFetch.usernamesCalls = 0;
    global.EventSource = class {
      constructor() {}
      close() {}
      addEventListener() {}
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders tabs, usernames, and a gateway dropdown that includes HDFC', async () => {
    vi.stubGlobal('fetch', makeFetch());
    render(<Dashboard />);

    // Sheet tabs from the mocked config.
    await waitFor(() => expect(screen.getByRole('option', { name: 'A1' })).toBeInTheDocument());
    expect(screen.getByRole('option', { name: 'B1' })).toBeInTheDocument();

    // Gateway dropdown contains all three banks, including HDFC.
    const gateway = document.getElementById('gateway');
    const optionValues = Array.from(gateway.options).map((o) => o.value);
    expect(optionValues).toContain('UNION');
    expect(optionValues).toContain('ICICI');
    expect(optionValues).toContain('HDFC');
    // Default-selected to the config's payment_gateway.
    expect(gateway.value).toBe('UNION');

    // Usernames from the mocked endpoint.
    await waitFor(() =>
      expect(screen.getByRole('option', { name: 'user_a@x.com' })).toBeInTheDocument()
    );
  });

  it('shows the booking form on the page and Settings in a dialog', async () => {
    vi.stubGlobal('fetch', makeFetch());
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');

    // The booking form is always on the page; there are no sidebar tabs.
    const configPanel = document.getElementById('tab-configuration');
    const settingsPanel = document.getElementById('tab-settings');
    expect(configPanel.hidden).toBe(false);
    expect(screen.queryByRole('tab')).toBeNull();
    // Settings stay in the page (so their values are readable) but the dialog
    // is closed.
    expect(settingsPanel.hidden).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();

    // Open it from the top bar.
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(settingsPanel.hidden).toBe(false);
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
    // There is no NTP control anywhere.
    expect(document.body.textContent.toLowerCase()).not.toContain('ntp');

    // Esc closes it again.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(settingsPanel.hidden).toBe(true);
  });

  it('has no terminal-style output on the page', async () => {
    vi.stubGlobal('fetch', makeFetch());
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');
    expect(document.getElementById('log')).toBeNull();
    expect(screen.queryByText('Live output')).toBeNull();
    // The run status card is there instead, empty until the first run.
    expect(await screen.findByText(/No run yet/)).toBeInTheDocument();
  });

  it('prefills retry/lead from the config values (10 and 100), not the static 5/0', async () => {
    vi.stubGlobal('fetch', makeFetch());
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');

    await waitFor(() => expect(document.getElementById('retry-count').value).toBe('10'));
    expect(document.getElementById('continue-lead').value).toBe('100');
  });

  it('blocks Start until Save and until a tab and username are chosen; Start body omits no_ntp', async () => {
    const fetchMock = makeFetch();
    vi.stubGlobal('fetch', fetchMock);
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');

    const startBtn = document.getElementById('start');
    // Clean on load, but no tab/username chosen yet.
    expect(startBtn.disabled).toBe(false);

    // Choosing a tab marks the form dirty -> Start disabled.
    fireEvent.change(document.getElementById('tab'), { target: { value: 'A1' } });
    await waitFor(() => expect(startBtn.disabled).toBe(true));
    fireEvent.change(document.getElementById('username'), {
      target: { value: 'user_a@x.com' },
    });
    expect(startBtn.disabled).toBe(true);

    // Locking the username reserves it and clears dirty -> Start enabled. Save
    // alone does not lock, so it cannot enable Start.
    fireEvent.click(document.getElementById('save-settings'));
    await waitFor(() =>
      expect(document.getElementById('status').textContent).toMatch(/configuration saved/i)
    );
    expect(startBtn.disabled).toBe(true);
    fireEvent.click(document.getElementById('lock'));
    await waitFor(() => expect(startBtn.disabled).toBe(false));

    makeFetch.lastStartBody = undefined;
    fireEvent.click(startBtn);
    await waitFor(() => expect(makeFetch.lastStartBody).toBeTruthy());
    const body = makeFetch.lastStartBody;
    expect(Object.keys(body).sort()).toEqual(
      [
        'branch',
        'continue_lead_ms',
        'continue_race_count',
        'gateway',
        'quota_refresh',
        'quota_refresh_seconds',
        'show_aadhaar',
        'tab',
        'username',
      ].sort()
    );
    expect('no_ntp' in body).toBe(false);
    expect(body.tab).toBe('A1');
    expect(body.username).toBe('user_a@x.com');
  });

  it('selecting a username does NOT POST /api/lock; clicking Lock POSTs it and enables Start', async () => {
    vi.stubGlobal('fetch', makeFetch());
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');

    fireEvent.change(document.getElementById('tab'), { target: { value: 'A1' } });

    makeFetch.lastLockBody = undefined;
    fireEvent.change(document.getElementById('username'), {
      target: { value: 'user_a@x.com' },
    });

    // Selection is passive: no /api/lock call, and Start is blocked (dirty).
    expect(makeFetch.lastLockBody).toBeUndefined();
    expect(document.getElementById('start').disabled).toBe(true);

    // Clicking Lock POSTs /api/lock with the branch + username and reserves it.
    fireEvent.click(document.getElementById('lock'));
    await waitFor(() => expect(makeFetch.lastLockBody).toBeTruthy());
    expect(makeFetch.lastLockBody).toEqual({ branch: 'js', username: 'user_a@x.com' });
    await waitFor(() =>
      expect(document.getElementById('username-status').textContent).toMatch(/locked/i)
    );
    // The lock clears dirty -> Start enabled.
    await waitFor(() => expect(document.getElementById('start').disabled).toBe(false));
  });

  it('Lock shows "just taken" and reverts to the placeholder when /api/lock returns already_locked', async () => {
    vi.stubGlobal('fetch', makeFetch({ lockResult: 'already_locked' }));
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');

    fireEvent.change(document.getElementById('tab'), { target: { value: 'A1' } });
    fireEvent.change(document.getElementById('username'), {
      target: { value: 'user_a@x.com' },
    });
    fireEvent.click(document.getElementById('lock'));

    await waitFor(() =>
      expect(document.getElementById('username-status').textContent).toMatch(/just taken/i)
    );
    // The selection reverts to the placeholder so the user picks again, and
    // Start stays disabled because nothing is reserved.
    expect(document.getElementById('username').value).toBe('');
    expect(document.getElementById('start').disabled).toBe(true);
  });

  it('Start stays blocked until Lock is clicked', async () => {
    vi.stubGlobal('fetch', makeFetch());
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');

    const startBtn = document.getElementById('start');
    fireEvent.change(document.getElementById('tab'), { target: { value: 'A1' } });
    fireEvent.change(document.getElementById('username'), {
      target: { value: 'user_a@x.com' },
    });
    // Selected but not locked -> Start blocked.
    expect(startBtn.disabled).toBe(true);

    fireEvent.click(document.getElementById('lock'));
    await waitFor(() => expect(startBtn.disabled).toBe(false));
  });

  it('Save with no username selected does not POST /api/lock and prompts to pick one', async () => {
    vi.stubGlobal('fetch', makeFetch());
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');

    makeFetch.lastLockBody = undefined;
    fireEvent.click(document.getElementById('save-settings'));

    await waitFor(() =>
      expect(document.getElementById('username-status').textContent).toMatch(/select a username/i)
    );
    expect(makeFetch.lastLockBody).toBeUndefined();
  });

  it('renders exactly the usernames from /api/usernames (locked ones are absent)', async () => {
    // The server list hides locked usernames; the client renders exactly what
    // it receives, so a non-listed username must not appear as an option.
    vi.stubGlobal('fetch', makeFetch({ overrides: { usernames: ['free@x.com'] } }));
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');

    await waitFor(() =>
      expect(screen.getByRole('option', { name: 'free@x.com' })).toBeInTheDocument()
    );
    expect(screen.queryByRole('option', { name: 'locked@x.com' })).toBeNull();
  });

  it('re-fetches the dropdown and drops a username a peer just locked', async () => {
    // First fetch lists both users; a later refresh (triggered by focusing the
    // username select) reflects a peer having locked user_b, so user_b is gone
    // while the untouched user_a remains.
    vi.stubGlobal(
      'fetch',
      makeFetch({
        overrides: {
          usernamesSeq: [
            ['user_a@x.com', 'user_b@x.com'],
            ['user_a@x.com'],
          ],
        },
      })
    );
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');

    await waitFor(() =>
      expect(screen.getByRole('option', { name: 'user_b@x.com' })).toBeInTheDocument()
    );

    // Opening the dropdown re-fetches; user_b (now locked by a peer) drops out.
    fireEvent.focus(document.getElementById('username'));
    await waitFor(() =>
      expect(screen.queryByRole('option', { name: 'user_b@x.com' })).toBeNull()
    );
    // The other, unaffected username is still offered.
    expect(screen.getByRole('option', { name: 'user_a@x.com' })).toBeInTheDocument();
  });

  it('keeps this session\u2019s own locked username in its dropdown after a refresh drops it', async () => {
    // user_a selects + Saves (locks) user_a@x.com. The server then hides it
    // from action=list (as it does for peers), so the next refresh omits it —
    // but it must remain visible/selected for THIS user and not wipe the lock.
    vi.stubGlobal(
      'fetch',
      makeFetch({
        overrides: {
          usernamesSeq: [
            ['user_a@x.com', 'user_b@x.com'], // initial load
            ['user_b@x.com'], // after our own lock, server hides user_a
          ],
        },
      })
    );
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');

    fireEvent.change(document.getElementById('tab'), { target: { value: 'A1' } });
    fireEvent.change(document.getElementById('username'), {
      target: { value: 'user_a@x.com' },
    });
    // Clicking Lock reserves the username and enables Start.
    fireEvent.click(document.getElementById('lock'));
    await waitFor(() =>
      expect(document.getElementById('username-status').textContent).toMatch(/locked/i)
    );
    await waitFor(() => expect(document.getElementById('start').disabled).toBe(false));

    // A refresh now returns a list without our locked username.
    fireEvent.focus(document.getElementById('username'));

    // Our own selection is preserved: the option stays, the select keeps it,
    // and the locked state (Start enabled) is not regressed.
    await waitFor(() =>
      expect(screen.getByRole('option', { name: 'user_a@x.com' })).toBeInTheDocument()
    );
    expect(document.getElementById('username').value).toBe('user_a@x.com');
    expect(document.getElementById('start').disabled).toBe(false);
  });

  it('changing the username after a successful Save re-blocks Start until the next Save', async () => {
    vi.stubGlobal('fetch', makeFetch());
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');

    fireEvent.change(document.getElementById('tab'), { target: { value: 'A1' } });
    fireEvent.change(document.getElementById('username'), {
      target: { value: 'user_a@x.com' },
    });
    // Clicking Lock reserves the username and enables Start.
    fireEvent.click(document.getElementById('lock'));
    await waitFor(() => expect(document.getElementById('start').disabled).toBe(false));

    // Switching username clears the lock and marks dirty -> Start blocked until
    // the user Locks the new selection.
    fireEvent.change(document.getElementById('username'), {
      target: { value: 'user_b@x.com' },
    });
    await waitFor(() => expect(document.getElementById('start').disabled).toBe(true));
  });

  it('Release POSTs /api/unlock and resets the username selection', async () => {
    vi.stubGlobal('fetch', makeFetch());
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');

    // One toggle button: it reads Lock until a username is locked, then Release.
    expect(document.getElementById('release')).toBeNull();
    expect(document.getElementById('lock').disabled).toBe(true);

    fireEvent.change(document.getElementById('tab'), { target: { value: 'A1' } });
    fireEvent.change(document.getElementById('username'), {
      target: { value: 'user_a@x.com' },
    });
    // Selecting enables Release (a selection exists); locking reserves it.
    fireEvent.click(document.getElementById('lock'));
    await waitFor(() =>
      expect(document.getElementById('username-status').textContent).toMatch(/locked/i)
    );
    expect(document.getElementById('username-status')).toHaveClass('locked'); // red
    await waitFor(() => expect(document.getElementById('release')).not.toBeNull());
    const releaseBtn = document.getElementById('release');
    expect(releaseBtn.disabled).toBe(false);
    expect(document.getElementById('lock')).toBeNull();

    // Releasing POSTs /api/unlock with the branch + the reserved username.
    makeFetch.lastUnlockBody = undefined;
    fireEvent.click(releaseBtn);
    await waitFor(() => expect(makeFetch.lastUnlockBody).toBeTruthy());
    expect(makeFetch.lastUnlockBody).toEqual({ branch: 'js', username: 'user_a@x.com' });

    // The selection resets to the placeholder, Start is re-blocked, and the
    // status reports the release.
    await waitFor(() => expect(document.getElementById('username').value).toBe(''));
    expect(document.getElementById('start').disabled).toBe(true);
    expect(document.getElementById('username-status').textContent).toMatch(/released/i);
    expect(document.getElementById('username-status')).toHaveClass('success');
    // With nothing reserved, the button flips back to a (disabled) Lock.
    expect(document.getElementById('release')).toBeNull();
    expect(document.getElementById('lock').disabled).toBe(true);
  });

  it('forces an explicit tab/username choice via placeholders', async () => {
    const fetchMock = makeFetch();
    vi.stubGlobal('fetch', fetchMock);
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');

    // Placeholders have empty values and are the current selection on load.
    expect(document.getElementById('tab').value).toBe('');
    expect(document.getElementById('username').value).toBe('');

    // Clicking Start with nothing chosen must not POST /api/start.
    makeFetch.lastStartBody = undefined;
    fireEvent.click(document.getElementById('start'));
    await waitFor(() =>
      expect(document.getElementById('status').textContent).toMatch(/select a sheet tab/i)
    );
    expect(makeFetch.lastStartBody).toBeUndefined();
  });
});

describe('TTD pre-login', () => {
  const LOGGED_IN = { loggedIn: true, username: 'user_a@x.com', userId: '42' };
  let eventSources;
  beforeEach(() => {
    localStorage.clear();
    makeFetch.session = undefined;
    makeFetch.loginCalls = 0;
    makeFetch.logoutCalls = 0;
    makeFetch.lastLoginBody = undefined;
    makeFetch.lastStartBody = undefined;
    makeFetch.usernamesCalls = 0;
    eventSources = 0;
    global.EventSource = class {
      constructor() {
        eventSources += 1;
      }
      addEventListener() {}
      close() {}
    };
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const status = () => document.getElementById('ttd-session-status');
  const toggle = () => document.getElementById('ttd-session-toggle');
  async function renderReady(opts) {
    vi.stubGlobal('fetch', makeFetch(opts));
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');
    await waitFor(() => expect(document.querySelector('#username option[value="user_a@x.com"]')).not.toBeNull());
  }
  const pickUser = (name = 'user_a@x.com') =>
    fireEvent.change(document.getElementById('username'), { target: { value: name } });
  async function chooseAndSave(name = 'user_a@x.com') {
    fireEvent.change(document.getElementById('tab'), { target: { value: 'A1' } });
    pickUser(name);
    fireEvent.click(document.getElementById('save-settings'));
    await waitFor(() =>
      expect(document.getElementById('status').textContent).toMatch(/configuration saved/i)
    );
  }
  it('shows "Not logged in to TTD" by default, with Login disabled until a username is picked', async () => {
    await renderReady();
    await waitFor(() => expect(status().textContent).toBe('Not logged in to TTD'));
    expect(toggle().textContent).toBe('Login');
    expect(toggle()).toBeDisabled();
    pickUser();
    expect(toggle()).toBeEnabled();
  });
  it('Login POSTs {branch, username}, shows who is logged in and flips to Logout without opening a stream', async () => {
    await renderReady();
    pickUser();
    fireEvent.click(toggle());
    await waitFor(() => expect(makeFetch.lastLoginBody).toBeTruthy());
    expect(makeFetch.lastLoginBody).toEqual({ branch: 'js', username: 'user_a@x.com' });
    await waitFor(() => expect(toggle().textContent).toBe('Logout'));
    expect(status().textContent).toBe('Logged in as user_a@x.com (userId 42).');
    expect(eventSources).toBe(0);
    expect(document.getElementById('run-status')).not.toBeNull();
    expect(document.body.textContent).not.toMatch(/Finished \(exit code/);
  });
  it('reads an existing session on load and shows it', async () => {
    await renderReady({ overrides: { session: LOGGED_IN } });
    pickUser();
    await waitFor(() => expect(status().textContent).toBe('Logged in as user_a@x.com (userId 42)'));
    expect(toggle().textContent).toBe('Logout');
  });
  it('a failed login shows the server error and keeps Start disabled', async () => {
    await renderReady({ overrides: { loginError: 'Login failed: bad credentials' } });
    await chooseAndSave();
    fireEvent.click(toggle());
    await waitFor(() => expect(status().textContent).toBe('Login failed: bad credentials'));
    expect(status()).toHaveClass('error');
    expect(toggle().textContent).toBe('Login');
    expect(document.getElementById('start')).toBeDisabled();
  });
  it('Logout POSTs /api/logout and returns to "Not logged in to TTD"', async () => {
    await renderReady({ overrides: { session: LOGGED_IN } });
    pickUser();
    await waitFor(() => expect(toggle().textContent).toBe('Logout'));
    fireEvent.click(toggle());
    await waitFor(() => expect(makeFetch.logoutCalls).toBe(1));
    await waitFor(() => expect(toggle().textContent).toBe('Login'));
    expect(status().textContent).toBe('Logged out of TTD.');
    fireEvent.change(document.getElementById('username'), { target: { value: 'user_b@x.com' } });
    await waitFor(() => expect(status().textContent).toBe('Not logged in to TTD'));
  });
  it('Start is blocked, with a reason, while the session belongs to another username; Clear TTD session logs out', async () => {
    await renderReady({ overrides: { session: LOGGED_IN } });
    await chooseAndSave('user_b@x.com');
    expect(document.getElementById('start')).toBeDisabled();
    expect(document.getElementById('start').title).toBe(
      'Log in to TTD as the selected username before starting'
    );
    const clear = document.getElementById('ttd-session-clear');
    expect(clear).not.toBeNull();
    expect(clear.textContent).toBe('Clear TTD session');
    fireEvent.click(clear);
    await waitFor(() => expect(makeFetch.logoutCalls).toBe(1));
    await waitFor(() => expect(document.getElementById('ttd-session-clear')).toBeNull());
  });
  it('Start is enabled when the session matches (case-insensitive) and the form is saved, and sends no login field', async () => {
    await renderReady({
      overrides: { session: { loggedIn: true, username: 'USER_A@x.com', userId: '42' } },
    });
    await chooseAndSave();
    await waitFor(() => expect(document.getElementById('start')).toBeEnabled());
    fireEvent.click(document.getElementById('start'));
    await waitFor(() => expect(makeFetch.lastStartBody).toBeTruthy());
    expect(makeFetch.lastStartBody.username).toBe('user_a@x.com');
    expect(Object.keys(makeFetch.lastStartBody)).not.toContain('password');
  });
  it('logging in with the form saved enables Start', async () => {
    await renderReady();
    await chooseAndSave();
    expect(document.getElementById('start')).toBeDisabled();
    fireEvent.click(toggle());
    await waitFor(() => expect(document.getElementById('start')).toBeEnabled());
  });
});
