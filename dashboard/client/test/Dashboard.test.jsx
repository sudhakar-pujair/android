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
  supports_continue_lead: true,
  payment_gateway: 'UNION',
  gateways: ['UNION', 'ICICI', 'HDFC'],
};

// Build a fetch mock that routes by URL/method. `authed` controls whether the
// auth probe (GET /api/config/js) returns 200 or 401.
function makeFetch({ authed = true, startResult, overrides = {} } = {}) {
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
      return json({ usernames: overrides.usernames || ['user_a@x.com', 'user_b@x.com'] });
    }
    if (url.startsWith('/api/upi/js')) {
      return json({ upi_vpa: 'test@upi' });
    }
    if (url.startsWith('/api/pilgrims/js')) {
      return json({ pilgrims: overrides.pilgrims || [] });
    }
    if (url === '/api/start' && method === 'POST') {
      makeFetch.lastStartBody = JSON.parse(opts.body);
      return startResult || json({ ok: true });
    }
    if (url === '/api/stop' && method === 'POST') {
      return json({ ok: true, message: 'stopped' });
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

  it('shows exactly one panel at a time with Configuration active on load', async () => {
    vi.stubGlobal('fetch', makeFetch());
    render(<Dashboard />);
    await screen.findByText('Booking Automation Launcher');

    const configPanel = document.getElementById('tab-configuration');
    const settingsPanel = document.getElementById('tab-settings');
    expect(configPanel.hidden).toBe(false);
    expect(settingsPanel.hidden).toBe(true);
    expect(screen.getByRole('tab', { name: 'Configuration' })).toHaveAttribute(
      'aria-selected',
      'true'
    );

    // There is no NTP control anywhere.
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(configPanel.hidden).toBe(true);
    expect(settingsPanel.hidden).toBe(false);
    expect(document.body.textContent.toLowerCase()).not.toContain('ntp');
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

    // Choosing a tab marks the form dirty -> Start disabled until Save.
    fireEvent.change(document.getElementById('tab'), { target: { value: 'A1' } });
    await waitFor(() => expect(startBtn.disabled).toBe(true));
    fireEvent.change(document.getElementById('username'), {
      target: { value: 'user_a@x.com' },
    });
    expect(startBtn.disabled).toBe(true);

    // Saving clears dirty -> Start enabled.
    fireEvent.click(document.getElementById('save-settings'));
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
        'show_aadhaar',
        'tab',
        'username',
      ].sort()
    );
    expect('no_ntp' in body).toBe(false);
    expect(body.tab).toBe('A1');
    expect(body.username).toBe('user_a@x.com');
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
