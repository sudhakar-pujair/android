import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within, act } from '@testing-library/react';
import RunStatus from '../src/components/RunStatus.jsx';
import RecentRuns from '../src/components/RecentRuns.jsx';
import Modal from '../src/components/Modal.jsx';
import Dashboard from '../src/components/Dashboard.jsx';
import ConfigurationPanel from '../src/components/ConfigurationPanel.jsx';
import SettingsPanel from '../src/components/SettingsPanel.jsx';
import CopyButton from '../src/components/CopyButton.jsx';

// jsdom has no scrolling; page changes call window.scrollTo.
window.scrollTo = () => {};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.pushState({}, '', '/'); // tests visit /logs
});

const STEP_IDS = ['signin', 'account', 'quota', 'release', 'reserve', 'book', 'payment'];
const LABELS = ['Sign in', 'Account', 'Quota', 'Release', 'Reserve slot', 'Book', 'Payment'];

function snapshot(statuses, extra = {}) {
  return {
    running: false,
    startedAt: Date.UTC(2026, 10, 11, 10, 5),
    username: 'anand091987@gmail.com',
    bank: { name: 'ICICI', pgId: 11 },
    orderId: null,
    quota: { available: '0', releaseTime: '09:03:00', reporting: 'N/A', pending: '0', success: '691' },
    countdown: null,
    latest: '',
    steps: STEP_IDS.map((id, i) => ({ id, label: LABELS[i], status: statuses[i], detail: '' })),
    result: { status: 'running', title: 'Running', message: '' },
    ...extra,
  };
}

describe('RunStatus', () => {
  it('shows an empty state before any run', () => {
    render(<RunStatus run={null} />);
    expect(screen.getByText(/No run yet/)).toBeInTheDocument();
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('renders the seven steps with their state, and the rejection banner', () => {
    const run = snapshot(['done', 'done', 'done', 'done', 'done', 'failed', 'skipped'], {
      steps: STEP_IDS.map((id, i) => ({
        id,
        label: LABELS[i],
        status: ['done', 'done', 'done', 'done', 'done', 'failed', 'skipped'][i],
        detail: id === 'reserve' ? 'Won in 182 ms' : id === 'book' ? 'Rejected' : '',
      })),
      result: {
        status: 'failed',
        title: 'Booking not completed',
        message: 'TTD says: "Cannot book as quota exceeded". No payment was started.',
      },
    });
    render(<RunStatus run={run} />);

    const items = within(screen.getByRole('list', { name: 'Booking progress' })).getAllByRole('listitem');
    expect(items).toHaveLength(7);
    expect(items[4]).toHaveTextContent('Reserve slot');
    expect(items[4]).toHaveTextContent('Won in 182 ms');
    expect(items[5]).toHaveTextContent('Book');
    expect(items[5]).toHaveTextContent('(failed)');
    expect(items[6]).toHaveTextContent('(skipped)');

    const banner = screen.getByRole('alert');
    expect(banner).toHaveTextContent('Booking not completed');
    expect(banner).toHaveTextContent('Cannot book as quota exceeded');
    // The quota snapshot is on the header line, right after the bank.
    expect(document.querySelector('.card-meta').textContent).toMatch(
      /ICICI \| Quota Release Time: 09:03:00 \| Remaining Time: N\/A \| Available Quota \(Current Day\): 0 \| Reporting Time: N\/A \| Payment Pending: 0 \| Success: 691$/
    );
    // the quota values are the red ones
    expect([...document.querySelectorAll('.card-meta .quota-value')].map((e) => e.textContent)).toEqual([
      '09:03:00',
      'N/A',
      '0',
      'N/A',
      '0',
      '691',
    ]);
    expect(screen.queryByRole('list', { name: 'Quota' })).toBeNull();
    expect(screen.getByText('Not booked')).toBeInTheDocument();

    // The full log lives on the Logs page; the banner has no button for it.
    expect(screen.queryByRole('button', { name: /view full log/i })).toBeNull();
  });

  it('shows the countdown and the latest message while running, with no result banner', () => {
    const run = snapshot(['done', 'done', 'done', 'active', 'pending', 'pending', 'pending'], {
      running: true,
      countdown: '00:12:03',
      latest: 'Waiting for release',
    });
    render(<RunStatus run={run} />);
    // the big "Booking opens in" timer is commented out; the countdown shows in the
    // Release step (server text) and in the header's Remaining Time (checked below)
    expect(screen.queryByRole('timer')).toBeNull();
    expect(screen.getByText('Running')).toBeInTheDocument();
    // the same countdown feeds Remaining Time on the header line
    expect(document.querySelector('.card-meta').textContent).toMatch(/Remaining Time: 00:12:03 \|/);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'View full log' })).toBeNull();
    // the active step is marked for assistive tech
    expect(screen.getAllByRole('listitem')[3]).toHaveAttribute('aria-current', 'step');
  });

  it('has no "Now:" line under the steps while a run is going', () => {
    const run = snapshot(['done', 'done', 'done', 'active', 'pending', 'pending', 'pending'], {
      running: true,
      latest: 'Release time 09:03:00 IST (server clock). /dms/continue target: release -100 ms.',
    });
    render(<RunStatus run={run} />);
    expect(screen.queryByText(/^Now:/)).toBeNull();
    expect(screen.queryByText(/continue target/)).toBeNull();
  });

  it('prints Remaining Time as the TTD page does: the server value, else the countdown, else N/A', () => {
    const meta = () => document.querySelector('.card-meta').textContent;
    const base = snapshot(['done', 'done', 'done', 'done', 'pending', 'pending', 'pending'], { running: true });
    const { rerender } = render(<RunStatus run={{ ...base, remaining: 'N/A' }} />);
    expect(meta()).toMatch(/Remaining Time: N\/A \|/);
    rerender(<RunStatus run={{ ...base, remaining: '00:00:41', countdown: '00:00:41' }} />);
    expect(meta()).toMatch(/Remaining Time: 00:00:41 \|/);
  });

  it('shows the order id on success', () => {
    const run = snapshot(['done', 'done', 'done', 'done', 'done', 'done', 'done'], {
      orderId: 'DNI123456',
      result: { status: 'success', title: 'Payment completed', message: 'Payment completion observed.' },
    });
    render(<RunStatus run={run} />);
    expect(screen.getByRole('status')).toHaveTextContent('Order ID: DNI123456');
    expect(screen.getByText('Completed')).toBeInTheDocument();
  });

  it('prints the end-of-run note inside the result banner', () => {
    const run = snapshot(['done', 'done', 'done', 'done', 'done', 'failed', 'skipped'], {
      result: { status: 'failed', title: 'Booking not completed', message: 'TTD says: no.' },
    });
    const note = 'Finished (exit code 2). Click Lock to run this username again.';
    render(<RunStatus run={run} note={note} />);
    const banner = screen.getByRole('alert');
    expect(banner).toHaveTextContent('Booking not completed');
    expect(banner).toHaveTextContent('TTD says: no.');
    expect(banner).toHaveTextContent(note);
  });

  it('warns (alert) when the outcome is unknown', () => {
    const run = snapshot(['done', 'done', 'done', 'done', 'done', 'failed', 'skipped'], {
      result: { status: 'uncertain', title: 'Result unknown. Check TTD history', message: 'Check TTD transaction history.' },
    });
    render(<RunStatus run={run} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Check TTD history');
  });
});

describe('RecentRuns', () => {
  const runs = [
    {
      name: 'run-20261111-153545-218.log',
      startedAt: '2026-11-11T15:35:45.218+05:30',
      username: 'anand091987@gmail.com',
      bank: 'ICICI',
      result: { status: 'failed', title: 'Booking not completed', message: '' },
    },
    {
      name: 'run-20261110-090000-001.log',
      startedAt: '2026-11-10T09:00:00.001+05:30',
      username: null,
      bank: null,
      result: { status: 'incomplete', title: 'Incomplete', message: '' },
    },
  ];

  it('lists runs and opens the chosen log', () => {
    const onViewLog = vi.fn();
    render(<RecentRuns runs={runs} loading={false} onRefresh={() => {}} onViewLog={onViewLog} />);
    const rows = screen.getAllByRole('row');
    expect(rows).toHaveLength(3); // header + 2
    expect(rows[1]).toHaveTextContent('anand091987@gmail.com');
    expect(rows[1]).toHaveTextContent('ICICI');
    expect(rows[1]).toHaveTextContent('Booking not completed');
    expect(rows[2]).toHaveTextContent('—');
    fireEvent.click(within(rows[2]).getByRole('button', { name: 'View log' }));
    expect(onViewLog).toHaveBeenCalledWith('run-20261110-090000-001.log');
  });

  it('has an empty state and a Refresh button', () => {
    const onRefresh = vi.fn();
    render(<RecentRuns runs={[]} loading={false} onRefresh={onRefresh} onViewLog={() => {}} />);
    expect(screen.getByText(/No runs yet/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(onRefresh).toHaveBeenCalled();
  });
});

describe('Modal', () => {
  it('renders nothing while closed (unless kept mounted), closes on Esc and backdrop', () => {
    const onClose = vi.fn();
    const { rerender, container } = render(
      <Modal open={false} title="Logs" onClose={onClose}>
        <p>inside</p>
      </Modal>
    );
    expect(screen.queryByText('inside')).toBeNull();

    rerender(
      <Modal open title="Logs" onClose={onClose}>
        <p>inside</p>
      </Modal>
    );
    expect(screen.getByRole('dialog', { name: 'Logs' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(container.querySelector('.modal-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(2);
    // a click inside the dialog does not close it
    fireEvent.mouseDown(screen.getByText('inside'));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('puts actions and the red X in one header row, and the X closes it', () => {
    const onClose = vi.fn();
    render(
      <Modal open title="Logs" onClose={onClose} wide actions={<button type="button">Refresh</button>}>
        <p>inside</p>
      </Modal>
    );
    const head = document.querySelector('.modal-head');
    expect([...head.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Refresh', '✕']);
    expect(document.querySelector('.modal.wide')).not.toBeNull();
    expect(document.querySelector('.modal-backdrop.wide')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close Logs' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keepMounted keeps children in the page, hidden', () => {
    render(
      <Modal open={false} title="Settings" onClose={() => {}} keepMounted>
        <p>kept</p>
      </Modal>
    );
    expect(screen.getByText('kept', { hidden: true })).toBeInTheDocument();
    expect(document.querySelector('.modal-backdrop').hidden).toBe(true);
  });
});

describe('Dashboard home page', () => {
  const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

  function fetchWith(runBody, runsBody) {
    return vi.fn(async (url) => {
      if (url.startsWith('/api/config/js')) {
        return json({ tabs: ['A1'], gateways: ['ICICI'], payment_gateway: 'ICICI', supports_retry_count: true, supports_continue_lead: true });
      }
      if (url.startsWith('/api/usernames/js')) return json({ usernames: [] });
      if (url.startsWith('/api/hostname')) return json({ hostname: 'Mac' });
      if (url === '/api/run') return json(runBody);
      if (url === '/api/runs') return json(runsBody);
      if (url === '/api/logs') {
        return json({
          booking: [{ name: 'run-1.log', size: 5, mtimeMs: 1 }],
          debug: [{ name: 'run-20261111-153545-218.log', size: 2048, mtimeMs: 2 }],
          payment: [{ name: 'srivani-payment.json', size: 300, mtimeMs: 3 }],
        });
      }
      const logFile = /^\/api\/logs\/(booking|debug|payment)\/(.+)$/.exec(url);
      if (logFile) {
        const [, kind, name] = logFile;
        const text = kind === 'booking' ? 'FULL LOG TEXT' : `${kind.toUpperCase()} CONTENTS of ${decodeURIComponent(name)}`;
        return json({ name: decodeURIComponent(name), kind, size: 5, mtimeMs: 1, truncated: false, text });
      }
      return json({});
    });
  }

  const failedRun = () =>
    snapshot(['done', 'done', 'done', 'done', 'done', 'failed', 'skipped'], {
      result: {
        status: 'failed',
        title: 'Booking not completed',
        message: 'TTD says: "Cannot book as quota exceeded". No payment was started.',
      },
    });
  const oneRun = {
    runs: [
      {
        name: 'run-1.log',
        startedAt: '2026-11-11T15:35:45.218+05:30',
        username: 'anand091987@gmail.com',
        bank: 'ICICI',
        result: { status: 'failed', title: 'Booking not completed', message: '' },
      },
    ],
  };

  it('home shows the last run, with no Recent runs and no View full log', async () => {
    // `running: true` so the page picks the run up on load (a finished run is
    // cleared on reload; see the reload test above).
    vi.stubGlobal('fetch', fetchWith({ ...failedRun(), running: true }, oneRun));
    render(<Dashboard />);

    expect(await screen.findByRole('list', { name: 'Booking progress' })).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot book as quota exceeded');
    expect(document.getElementById('log')).toBeNull();
    expect(screen.queryByRole('button', { name: /view full log/i })).toBeNull();
    // Recent runs moved to the Logs page.
    expect(screen.queryByText('Recent runs')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    // The page links are in the top bar, Home is current.
    expect(screen.getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Logs' })).toHaveAttribute('href', '/logs');
  });

  it('puts Home, Logs, Settings and Log out together in the middle of the header, status at the right', async () => {
    vi.stubGlobal('fetch', fetchWith({ steps: [], result: { status: 'idle' } }, { runs: [] }));
    render(<Dashboard />);
    await screen.findByText(/No run yet/);

    const header = document.querySelector('.topbar');
    // three areas in order: brand, menu (centre), status (right)
    expect([...header.children].map((el) => el.className)).toEqual(['brand', 'topbar-menu', 'topbar-actions']);

    const menu = header.querySelector('.topbar-menu');
    const labels = [...menu.querySelectorAll('a, button')].map((el) => el.textContent.trim());
    expect(labels).toEqual(['Home', 'Logs', 'Settings', 'Log out']);
    expect(menu.querySelector('form[action="/logout"]')).not.toBeNull();

    // the status pill is on the right, not among the page buttons
    expect(menu.querySelector('#pill')).toBeNull();
    expect(header.querySelector('.topbar-actions #pill')).not.toBeNull();
  });

  it('the logo is a link to Home, like the Home button', async () => {
    window.history.pushState({}, '', '/logs');
    vi.stubGlobal('fetch', fetchWith({ steps: [], result: { status: 'idle' } }, { runs: [] }));
    render(<Dashboard />);
    expect(await screen.findByText('Recent runs')).toBeInTheDocument(); // on the Logs page

    const logo = screen.getByRole('link', { name: /logo/i });
    expect(logo).toHaveAttribute('href', '/');
    expect(logo.querySelector('img')).not.toBeNull();
    // It is not the "current page" marker; only the Home button is.
    expect(logo).not.toHaveAttribute('aria-current');

    fireEvent.click(logo);
    expect(window.location.pathname).toBe('/');
    expect(screen.queryByText('Recent runs')).toBeNull();
    expect(document.getElementById('tab-configuration').closest('main').hidden).toBe(false);
    expect(screen.getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page');

    // On Home already, clicking it just stays on Home.
    fireEvent.click(screen.getByRole('link', { name: /logo/i }));
    expect(window.location.pathname).toBe('/');
  });

  it('shows the hostname under the title, in place of the old tagline', async () => {
    vi.stubGlobal('fetch', fetchWith({ steps: [], result: { status: 'idle' } }, { runs: [] }));
    render(<Dashboard />);
    await screen.findByText(/No run yet/);

    expect(screen.queryByText(/Set up a booking, press Start/)).toBeNull();
    await waitFor(() => expect(document.querySelector('.brand')).toHaveTextContent('Hostname: Mac'));
    // shown once, under the title, and no longer among the buttons on the right
    expect(document.querySelectorAll('.hostname-box')).toHaveLength(1);
    expect(document.querySelector('.topbar-actions').textContent).not.toContain('Hostname');
  });

  it('keeps full details on hover for the parts that shrink on a narrow window', async () => {
    vi.stubGlobal('fetch', fetchWith({ steps: [], result: { status: 'idle' } }, { runs: [] }));
    render(<Dashboard />);
    await screen.findByText(/No run yet/);
    // The Hostname label and the status text can be hidden by the stylesheet on a
    // small screen, so the full text must be available as a tooltip.
    await waitFor(() =>
      expect(document.querySelector('.hostname-box')).toHaveAttribute('title', 'Hostname: Mac')
    );
    expect(document.getElementById('pill')).toHaveAttribute('title', 'Idle');
    // and the text itself stays in the page for screen readers
    expect(document.getElementById('pill')).toHaveTextContent('Idle');
  });

  it('clears a finished run after a page reload, but keeps a run that is still going', async () => {
    const finished = snapshot(['done', 'done', 'done', 'done', 'done', 'failed', 'skipped'], {
      result: { status: 'failed', title: 'Booking not completed', message: '' },
    });
    vi.stubGlobal('fetch', fetchWith(finished, { runs: [] }));
    const first = render(<Dashboard />);
    await screen.findByText(/No run yet/); // the old result is not shown
    expect(screen.queryByText('Booking not completed')).toBeNull();
    first.unmount();
    cleanup();

    const live = snapshot(['done', 'active', 'pending', 'pending', 'pending', 'pending', 'pending'], {
      running: true,
    });
    vi.stubGlobal('fetch', fetchWith(live, { runs: [] }));
    render(<Dashboard />);
    await waitFor(() => expect(screen.queryByText(/No run yet/)).toBeNull());
    expect(screen.getByLabelText('Booking progress')).toBeInTheDocument();
  });

  it('labels the tab dropdown "Sheet" and the start button "Start"', async () => {
    vi.stubGlobal('fetch', fetchWith({ steps: [], result: { status: 'idle' } }, { runs: [] }));
    render(<Dashboard />);
    await screen.findByText(/No run yet/);
    expect(document.querySelector('label[for="tab"]')).toHaveTextContent(/^Sheet$/);
    expect(document.getElementById('start').textContent).toMatch(/Start$/);
    expect(document.getElementById('start').textContent).not.toMatch(/booking/i);
  });

  it('clears a finished run after a page reload, but keeps a run that is still going', async () => {
    const finished = snapshot(['done', 'done', 'done', 'done', 'done', 'failed', 'skipped'], {
      result: { status: 'failed', title: 'Booking not completed', message: '' },
    });
    vi.stubGlobal('fetch', fetchWith(finished, { runs: [] }));
    const first = render(<Dashboard />);
    await screen.findByText(/No run yet/); // the old result is not shown
    expect(screen.queryByText('Booking not completed')).toBeNull();
    first.unmount();
    cleanup();

    const live = snapshot(['done', 'active', 'pending', 'pending', 'pending', 'pending', 'pending'], {
      running: true,
    });
    vi.stubGlobal('fetch', fetchWith(live, { runs: [] }));
    render(<Dashboard />);
    await waitFor(() => expect(screen.queryByText(/No run yet/)).toBeNull());
    expect(screen.getByLabelText('Booking progress')).toBeInTheDocument();
  });

  it('labels the tab dropdown "Sheet" and the start button "Start"', async () => {
    vi.stubGlobal('fetch', fetchWith({ steps: [], result: { status: 'idle' } }, { runs: [] }));
    render(<Dashboard />);
    await screen.findByText(/No run yet/);
    expect(document.querySelector('label[for="tab"]')).toHaveTextContent(/^Sheet$/);
    expect(document.getElementById('start').textContent).toMatch(/Start$/);
    expect(document.getElementById('start').textContent).not.toMatch(/booking/i);
  });

  it('keeps the dropdowns, Lock/Release and Save/Stop/Start in one controls row, with no Booked button', async () => {
    vi.stubGlobal('fetch', fetchWith({ steps: [], result: { status: 'idle' } }, { runs: [] }));
    render(<Dashboard />);
    await screen.findByText(/No run yet/);

    expect(document.getElementById('booked')).toBeNull();
    expect(screen.queryByRole('button', { name: /booked/i })).toBeNull();

    const row = document.querySelector('.booking-controls');
    // Lock/Release and Start/Stop are single toggle buttons: idle shows Lock and Start.
    for (const id of ['tab', 'gateway', 'username', 'lock', 'save-settings', 'start']) {
      expect(row.contains(document.getElementById(id)), id).toBe(true);
    }
    expect(document.getElementById('release')).toBeNull();
    expect(document.getElementById('stop')).toBeNull();
    const order = [...row.querySelectorAll('select, button')].map((el) => el.id);
    expect(order).toEqual(['tab', 'gateway', 'username', 'lock', 'save-settings', 'start']);
  });

  // A fetch stub for the Load / Clear tests. `upi()` is read on every request so
  // a test can change what the sheet returns; `beforeUpi(n)` can delay the nth
  // UPI request.
  function stubLoadClear({ upi, beforeUpi = async () => {}, usernames = [] }) {
    const calls = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url) => {
        calls.push(url);
        if (url.startsWith('/api/config/js')) {
          return json({ tabs: ['A1'], gateways: ['ICICI', 'HDFC'], payment_gateway: 'ICICI', supports_retry_count: true, supports_continue_lead: true });
        }
        if (url.startsWith('/api/usernames/js')) return json({ usernames });
        if (url.startsWith('/api/upi/js')) {
          const n = calls.filter((u) => u.startsWith('/api/upi/js')).length;
          await beforeUpi(n);
          return json({ upi_vpa: upi() });
        }
        if (url.startsWith('/api/pilgrims/js')) {
          return json({ pilgrims: [{ name: 'S RAJESWARI', gender: 'F', age: 57, id_proof_number: '1' }] });
        }
        if (url === '/api/run') return json({ steps: [], result: { status: 'idle' } });
        if (url === '/api/runs') return json({ runs: [] });
        return json({});
      })
    );
    return { upiRequests: () => calls.filter((u) => u.startsWith('/api/upi/js')).length };
  }

  it('Load and Clear work on the UPI ID as well as the pilgrims', async () => {
    let upiValue = 'first@upi';
    const { upiRequests } = stubLoadClear({ upi: () => upiValue });
    render(<Dashboard />);
    await screen.findByText(/No run yet/);
    const upiEl = () => document.getElementById('upi');

    // No tab yet: Load asks for a tab, shows no UPI ID and sends no UPI request.
    fireEvent.click(document.getElementById('load-pilgrims'));
    expect(upiEl().textContent).toBe('-----');
    expect(screen.getByText(/Select a sheet tab first/)).toBeInTheDocument();
    expect(upiRequests()).toBe(0);

    // Choosing a tab loads both, as before.
    fireEvent.change(document.getElementById('tab'), { target: { value: 'A1' } });
    await waitFor(() => expect(upiEl().textContent).toBe('*****@upi'));
    await screen.findByText('S RAJESWARI');
    expect(upiRequests()).toBe(1);

    // Clear empties both.
    fireEvent.click(document.getElementById('clear-pilgrims'));
    expect(upiEl().textContent).toBe('-----');
    expect(screen.queryByText('S RAJESWARI')).toBeNull();
    expect(document.getElementById('upi-status').textContent).toMatch(/UPI ID cleared/);

    // Load fetches both again and picks up the latest value from the sheet.
    upiValue = 'second@upi';
    fireEvent.click(document.getElementById('load-pilgrims'));
    await waitFor(() => expect(upiEl().textContent).toBe('******@upi'));
    await screen.findByText('S RAJESWARI');
    expect(upiRequests()).toBe(2);
    expect(document.getElementById('upi-status').textContent).toBe('');
  });

  it('a slow UPI load that finishes after Clear does not bring the UPI ID back', async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const { upiRequests } = stubLoadClear({
      upi: () => 'late@upi',
      beforeUpi: async (n) => {
        if (n === 2) await gate; // hold the second request (the Load click)
      },
    });
    render(<Dashboard />);
    await screen.findByText(/No run yet/);

    fireEvent.change(document.getElementById('tab'), { target: { value: 'A1' } });
    await waitFor(() => expect(document.getElementById('upi').textContent).toBe('****@upi'));

    fireEvent.click(document.getElementById('load-pilgrims'));
    await waitFor(() => expect(upiRequests()).toBe(2));
    fireEvent.click(document.getElementById('clear-pilgrims'));
    release(); // the old request now finishes
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(document.getElementById('upi').textContent).toBe('-----');
    expect(document.getElementById('upi-status').textContent).toMatch(/UPI ID cleared/);
  });

  // Select a tab and username so Save is allowed. Uses real timers; the tests
  // switch to fake ones only for the part that is about time.
  async function readyToSave() {
    stubLoadClear({ upi: () => 'u@upi', usernames: ['a@x.com'] });
    render(<Dashboard />);
    await screen.findByText(/No run yet/);
    fireEvent.change(document.getElementById('tab'), { target: { value: 'A1' } });
    await waitFor(() => expect(screen.getByRole('option', { name: 'a@x.com' })).toBeInTheDocument());
    fireEvent.change(document.getElementById('username'), { target: { value: 'a@x.com' } });
  }

  it('"Configuration saved." disappears after 3 seconds', async () => {
    await readyToSave();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(document.getElementById('save-settings'));
      const status = document.getElementById('status');
      expect(status.textContent).toBe('Configuration saved.');
      act(() => {
        vi.advanceTimersByTime(2900);
      });
      expect(status.textContent).toBe('Configuration saved.'); // still showing
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(status.textContent).toBe(''); // gone after 3 s
    } finally {
      vi.useRealTimers();
    }
  });

  it('"Settings saved." clears itself the same way', async () => {
    await readyToSave();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(document.getElementById('save-app-settings'));
      const status = document.getElementById('status');
      expect(status.textContent).toBe('Settings saved.');
      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(status.textContent).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('an old 3-second timer never wipes a newer message', async () => {
    await readyToSave();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(document.getElementById('save-settings'));
      expect(document.getElementById('status').textContent).toBe('Configuration saved.');
      // Edit something right away: the "unsaved changes" warning replaces it.
      fireEvent.change(document.getElementById('gateway'), { target: { value: 'HDFC' } });
      const warning = document.getElementById('status').textContent;
      expect(warning).toMatch(/Unsaved changes/);
      act(() => {
        vi.advanceTimersByTime(10000);
      });
      expect(document.getElementById('status').textContent).toBe(warning); // not cleared
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failed save stays on screen (only confirmations clear themselves)', async () => {
    await readyToSave();
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(document.getElementById('save-settings'));
      const status = document.getElementById('status');
      expect(status.textContent).toMatch(/storage unavailable/);
      expect(status.className).toMatch(/error/);
      act(() => {
        vi.advanceTimersByTime(10000);
      });
      expect(status.textContent).toMatch(/storage unavailable/);
    } finally {
      vi.useRealTimers();
      spy.mockRestore();
    }
  });

  it('Logs is its own page: three panels, each log opens in a popup, and a way back home', async () => {
    vi.stubGlobal('fetch', fetchWith({ ...failedRun(), running: true }, oneRun));
    render(<Dashboard />);
    await screen.findByRole('list', { name: 'Booking progress' });

    fireEvent.click(screen.getByRole('link', { name: 'Logs' }));
    expect(window.location.pathname).toBe('/logs');
    expect(screen.getByRole('link', { name: 'Logs' })).toHaveAttribute('aria-current', 'page');

    // Recent runs, Debug logs and the Payment log are panels in the same style.
    expect(await screen.findByText('Recent runs')).toBeInTheDocument();
    expect(screen.getByText('Debug logs')).toBeInTheDocument();
    expect(screen.getByText('Payment log')).toBeInTheDocument();
    // No viewer card on the page, and nothing is open until you ask for it.
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.querySelector('pre.log-view')).toBeNull();

    // The home form is hidden, not destroyed, so a form in progress survives.
    const form = document.getElementById('tab-configuration');
    expect(form.closest('main').hidden).toBe(true);

    // A recent run's "View log" opens its log in a popup.
    const runRow = screen.getByText('anand091987@gmail.com').closest('tr');
    fireEvent.click(within(runRow).getByRole('button', { name: 'View log' }));
    let dialog = await screen.findByRole('dialog', { name: 'run-1.log' });
    await waitFor(() => expect(within(dialog).getByLabelText('Contents of run-1.log')).toHaveTextContent('FULL LOG TEXT'));

    // Refresh, Copy and the red X share one header row: Refresh first, Copy beside it, X last.
    const headButtons = within(dialog.querySelector('.modal-head')).getAllByRole('button');
    expect(headButtons.map((b) => b.textContent)).toEqual(['Refresh', 'Copy', '✕']);
    expect(headButtons[2]).toHaveAttribute('aria-label', 'Close run-1.log');
    // Copy puts the text on screen on the clipboard.
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    fireEvent.click(headButtons[1]);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('FULL LOG TEXT'));
    expect(await within(dialog).findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    expect(within(dialog).queryByText('Close')).toBeNull(); // no text "Close" button any more
    // Refresh re-reads the file.
    const reads = () =>
      globalThis.fetch.mock.calls.filter(([u]) => u === '/api/logs/booking/run-1.log').length;
    const before = reads();
    fireEvent.click(headButtons[0]);
    await waitFor(() => expect(reads()).toBe(before + 1));

    // The X closes the popup.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close run-1.log' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    // Debug logs: a table of files; "View log" opens that file.
    const debugRow = (await screen.findByText('run-20261111-153545-218.log')).closest('tr');
    expect(debugRow).toHaveTextContent('2.0 KB');
    fireEvent.click(within(debugRow).getByRole('button', { name: 'View log' }));
    dialog = await screen.findByRole('dialog', { name: 'run-20261111-153545-218.log' });
    await waitFor(() => expect(dialog).toHaveTextContent('DEBUG CONTENTS of run-20261111-153545-218.log'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();

    // Payment log: same.
    const payRow = screen.getByText('srivani-payment.json').closest('tr');
    fireEvent.click(within(payRow).getByRole('button', { name: 'View log' }));
    dialog = await screen.findByRole('dialog', { name: 'srivani-payment.json' });
    await waitFor(() => expect(dialog).toHaveTextContent('PAYMENT CONTENTS of srivani-payment.json'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close srivani-payment.json' }));

    // Back home.
    fireEvent.click(screen.getByRole('link', { name: 'Home' }));
    expect(window.location.pathname).toBe('/');
    expect(screen.queryByText('Recent runs')).toBeNull();
    expect(form.closest('main').hidden).toBe(false);
  });

  it('opens straight on the Logs page for a direct visit to /logs', async () => {
    window.history.pushState({}, '', '/logs');
    vi.stubGlobal('fetch', fetchWith({ steps: [], result: { status: 'idle' } }, { runs: [] }));
    render(<Dashboard />);
    expect(await screen.findByText('Recent runs')).toBeInTheDocument();
    expect(screen.getByText(/No runs yet/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Logs' })).toHaveAttribute('aria-current', 'page');
    // (the stub lists one debug and one payment file, so those panels have rows)
    expect(await screen.findByText('srivani-payment.json')).toBeInTheDocument();
  });
});

describe('Show UPI ID setting', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });
  const props = { tabs: ['A1'], tab: 'A1', gateways: ['ICICI'], gateway: 'ICICI', usernames: [], username: '', pilgrims: [], running: false, upi: 'anand@okicici' };
  it('masks the UPI ID until "Show UPI ID" is ticked', () => {
    const { rerender } = render(<ConfigurationPanel {...props} showUpi={false} />);
    expect(document.getElementById('upi').textContent).toBe('*****@okicici');
    rerender(<ConfigurationPanel {...props} showUpi={true} />);
    expect(document.getElementById('upi').textContent).toBe('anand@okicici');
  });
  it('has a checkbox in Settings, next to Show Aadhaar, that reports changes', () => {
    const onShowUpiChange = vi.fn();
    render(
      <SettingsPanel
        hidden={false}
        theme="light"
        showAadhaar={true}
        showUpi={false}
        onShowUpiChange={onShowUpiChange}
        onShowAadhaarChange={() => {}}
        onSave={() => {}}
        onKill={() => {}}
        onThemeChange={() => {}}
        onClearAttempt={async () => ({})}
        running={false}
      />
    );
    const box = screen.getByLabelText('Show UPI ID');
    expect(box).not.toBeChecked();
    expect(screen.getByLabelText('Show Aadhaar')).toBeChecked();
    fireEvent.click(box);
    expect(onShowUpiChange).toHaveBeenCalledWith(true);
  });
  it('is remembered: ticking it in the Dashboard shows the full ID and survives a reload', async () => {
    const json = (body) => ({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url) => {
        if (url.startsWith('/api/config/js')) return json({ tabs: ['A1'], gateways: ['ICICI'], payment_gateway: 'ICICI' });
        if (url.startsWith('/api/usernames/js')) return json({ usernames: [] });
        if (url === '/api/run') return json({ steps: [], result: { status: 'idle' } });
        return json({});
      })
    );
    const first = render(<Dashboard />);
    await screen.findByText(/No run yet/);
    expect(document.getElementById('show_upi')).not.toBeChecked();
    fireEvent.click(document.getElementById('show_upi'));
    // Not persisted until Save is clicked.
    expect(localStorage.getItem('bookingLauncherSettings')).toBeNull();
    fireEvent.click(document.getElementById('save-app-settings'));
    expect(JSON.parse(localStorage.getItem('bookingLauncherSettings')).show_upi).toBe(true);
    first.unmount();
    cleanup();
    render(<Dashboard />);
    await screen.findByText(/No run yet/);
    expect(document.getElementById('show_upi')).toBeChecked();
  });
});

describe('Hide pilgrims details setting', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });
  const stub = () => {
    const json = (body) => ({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url) => {
        if (url.startsWith('/api/config/js')) return json({ tabs: ['A1'], gateways: ['ICICI'], payment_gateway: 'ICICI' });
        if (url.startsWith('/api/usernames/js')) return json({ usernames: [] });
        if (url === '/api/run') return json({ steps: [], result: { status: 'idle' } });
        return json({});
      })
    );
  };
  it('the Settings checkbox hides and shows the list only after Save, it is remembered, and there is no Hide/Show button', async () => {
    stub();
    const first = render(<Dashboard />);
    await screen.findByText(/No run yet/);
    const list = () => document.getElementById('pilgrims-list');
    expect(document.getElementById('toggle-pilgrims')).toBeNull();
    expect(screen.queryByRole('button', { name: /^(hide|show)$/i })).toBeNull();
    expect(document.getElementById('show_pilgrims')).toBeChecked();
    expect(list()).toBeVisible();
    const save = () => fireEvent.click(document.getElementById('save-app-settings'));
    fireEvent.click(document.getElementById('show_pilgrims'));
    expect(list()).toBeVisible(); // not applied until Save
    save();
    expect(list()).not.toBeVisible();
    fireEvent.click(document.getElementById('show_pilgrims'));
    expect(list()).not.toBeVisible();
    save();
    expect(list()).toBeVisible();
    // untick again, reload: still hidden
    fireEvent.click(document.getElementById('show_pilgrims'));
    save();
    expect(JSON.parse(localStorage.getItem('bookingLauncherSettings')).hide_pilgrims).toBe(true);
    first.unmount();
    cleanup();
    render(<Dashboard />);
    await screen.findByText(/No run yet/);
    expect(document.getElementById('show_pilgrims')).not.toBeChecked();
    expect(document.getElementById('pilgrims-list')).not.toBeVisible();
  });
  it('sits in the Settings flag row, right after Show UPI ID', () => {
    render(
      <SettingsPanel hidden={false} theme="light" showAadhaar showUpi={false} hidePilgrims={false}
        onShowUpiChange={() => {}} onHidePilgrimsChange={() => {}} onShowAadhaarChange={() => {}}
        onSave={() => {}} onKill={() => {}} onThemeChange={() => {}} onClearAttempt={async () => ({})} running={false} />
    );
    const ids = [...document.querySelectorAll('.flag-row input')].map((e) => e.id);
    expect(ids).toEqual(['show_aadhaar', 'show_upi', 'show_pilgrims', 'quota_refresh', 'continue_parallel']);
  });
});

describe('maskUpi', () => {
  it('hides everything before the @ and keeps the handle', async () => {
    const { maskUpi } = await import('../src/format.js');
    expect(maskUpi('anand@okicici')).toBe('*****@okicici');
    expect(maskUpi('a.b-c_1@ybl')).toBe('*******@ybl');
    expect(maskUpi('x@y@bank')).toBe('***@bank'); // last @ splits it
    expect(maskUpi('noatsign')).toBe('********');
    expect(maskUpi('')).toBe('');
    expect(maskUpi(null)).toBe('');
  });
});

describe('CopyButton', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    delete navigator.clipboard;
    delete document.execCommand;
  });
  it('is disabled while there is nothing to copy', () => {
    render(<CopyButton text="" />);
    expect(screen.getByRole('button', { name: 'Copy' })).toBeDisabled();
  });
  it('copies the text, says Copied, then goes back to Copy after two seconds', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<CopyButton text="hello log" />);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument());
    expect(writeText).toHaveBeenCalledWith('hello log');
    await act(async () => {
      vi.advanceTimersByTime(2100);
    });
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
  });
  it('says Copy failed when the browser refuses', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn(async () => { throw new Error('denied'); }) },
      configurable: true,
    });
    render(<CopyButton text="x" />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByRole('button', { name: 'Copy failed' })).toBeInTheDocument();
  });
  it('falls back to the old copy command where the clipboard API is hidden (plain http)', async () => {
    delete navigator.clipboard;
    document.execCommand = vi.fn(() => true);
    render(<CopyButton text="over http" />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    expect(document.execCommand).toHaveBeenCalledWith('copy');
    expect(document.querySelector('textarea')).toBeNull(); // the helper textarea is removed again
  });
});

describe('Clear logs', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('Clear all at the top DELETEs every panel after a confirmation', async () => {
    const calls = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, opts = {}) => {
        calls.push(`${opts.method || 'GET'} ${url}`);
        const body =
          opts.method === 'DELETE'
            ? { ok: true, deleted: 2, failed: 0 }
            : { booking: [], debug: [{ name: 'run-1.log', size: 10, mtimeMs: 1 }], payment: [], payapi: [], srivani: [] };
        return { ok: true, status: 200, json: async () => body };
      })
    );
    const { default: LogsPage } = await import('../src/components/LogsPage.jsx');
    render(<LogsPage running={false} />);
    const bar = document.querySelector('.logs-toolbar');
    await waitFor(() => expect(within(bar).getByRole('button', { name: 'Clear all' })).toBeEnabled());
    fireEvent.click(within(bar).getByRole('button', { name: 'Clear all' }));
    expect(calls).not.toContain('DELETE /api/logs');
    fireEvent.click(within(bar).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(calls).toContain('DELETE /api/logs'));
  });

  it('has no Clear button on the individual panels, and Clear all is disabled during a run', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ booking: [], debug: [{ name: 'run-1.log', size: 10, mtimeMs: 1 }], payment: [], payapi: [], srivani: [] }),
      }))
    );
    const { default: LogsPage } = await import('../src/components/LogsPage.jsx');
    render(<LogsPage running={true} />);
    const panel = await waitFor(() => {
      const el = document.getElementById('debug-logs');
      expect(within(el).getByText('run-1.log')).toBeInTheDocument();
      return el;
    });
    expect(within(panel).queryByRole('button', { name: /clear/i })).toBeNull();
    expect(screen.getAllByRole('button', { name: /^clear/i })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Clear all' })).toBeDisabled();
  });
});

describe('Booking form while a run is active', () => {
  afterEach(() => cleanup());
  const props = (running) => ({
    tabs: ['A1'],
    tab: 'A1',
    gateways: ['ICICI'],
    gateway: 'ICICI',
    usernames: ['a@x.com'],
    username: 'a@x.com',
    pilgrims: [],
    running,
    onTabChange() {},
    onGatewayChange() {},
    onUsernameChange() {},
  });
  it('locks Sheet, Bank, Username, Load, Clear and Save once the run starts', () => {
    const { rerender } = render(<ConfigurationPanel {...props(false)} />);
    for (const id of ['tab', 'gateway', 'username', 'load-pilgrims', 'clear-pilgrims', 'save-settings']) {
      expect(document.getElementById(id), id).toBeEnabled();
    }
    rerender(<ConfigurationPanel {...props(true)} />);
    for (const id of ['tab', 'gateway', 'username', 'load-pilgrims', 'clear-pilgrims']) {
      expect(document.getElementById(id), id).toBeDisabled();
    }
    expect(document.getElementById('save-settings')).toBeDisabled();
    // Stop must stay available.
    expect(document.getElementById('stop')).toBeEnabled();
  });
});

describe('Settings: Clear previous attempt', () => {
  afterEach(() => cleanup());
  const base = { hidden: false, theme: 'light', onSave() {}, onKill() {}, onThemeChange() {} };
  it('asks first, then calls the handler and shows its result', async () => {
    const onClearAttempt = vi.fn(async () => ({ text: 'Previous attempt cleared (2 files moved to Srivani logs).', error: false }));
    render(<SettingsPanel {...base} running={false} onClearAttempt={onClearAttempt} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear previous attempt' }));
    expect(onClearAttempt).not.toHaveBeenCalled(); // only asks
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClearAttempt).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Clear previous attempt' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(onClearAttempt).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/Previous attempt cleared \(2 files/)).toBeInTheDocument();
  });
  it('is disabled while a run is active', () => {
    render(<SettingsPanel {...base} running={true} onClearAttempt={async () => ({})} />);
    expect(screen.getByRole('button', { name: 'Clear previous attempt' })).toBeDisabled();
  });
});

describe('Parallel Continue setting', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  // A Dashboard whose API is stubbed; every POST /api/start body is recorded.
  function stubApi() {
    const starts = [];
    vi.stubGlobal('EventSource', class { addEventListener() {} close() {} });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, opts = {}) => {
        const json = (body) => ({ ok: true, status: 200, json: async () => body });
        if (url.startsWith('/api/config/js')) {
          return json({ tabs: ['A1'], gateways: ['ICICI'], payment_gateway: 'ICICI', supports_retry_count: true, supports_continue_lead: true });
        }
        if (url.startsWith('/api/usernames/js')) return json({ usernames: ['u1@x.com'] });
        if (url === '/api/run') return json({ steps: [], result: { status: 'idle' } });
        if (url === '/api/lock') return json({ ok: true });
        if (url === '/api/start') {
          starts.push(JSON.parse(opts.body));
          return json({ ok: true });
        }
        return json({});
      })
    );
    return starts;
  }

  // Pick a sheet and username and lock it, so only the saved state decides if Start is enabled.
  async function pickAndLock() {
    await screen.findByText(/No run yet/);
    await waitFor(() => expect(document.querySelector('#tab option[value="A1"]')).not.toBeNull());
    await waitFor(() => expect(document.querySelector('#username option[value="u1@x.com"]')).not.toBeNull());
    fireEvent.change(document.getElementById('tab'), { target: { value: 'A1' } });
    fireEvent.change(document.getElementById('username'), { target: { value: 'u1@x.com' } });
    fireEvent.click(document.getElementById('lock'));
    await waitFor(() => expect(document.getElementById('release')).not.toBeNull());
  }

  const saveForm = () => fireEvent.click(document.getElementById('save-settings'));
  const saveSettings = () => fireEvent.click(document.getElementById('save-app-settings'));
  const stored = () => JSON.parse(localStorage.getItem('bookingLauncherSettings') || '{}');

  it('is a Settings checkbox that is ticked by default, and a normal Start sends it', async () => {
    const starts = stubApi();
    render(<Dashboard />);
    await pickAndLock();
    const box = document.getElementById('continue_parallel');
    expect(box).not.toBeNull();
    expect(box).toBeChecked();
    expect(screen.getByText('Parallel Continue')).toBeInTheDocument();
    saveForm(); // Start needs the form saved first
    await waitFor(() => expect(document.getElementById('start')).toBeEnabled());
    fireEvent.click(document.getElementById('start'));
    await waitFor(() => expect(starts).toHaveLength(1));
    expect(starts[0].continue_parallel).toBe(true);
  });

  it('only turns off after Save: then Start stops sending it, and "off" is remembered', async () => {
    const starts = stubApi();
    const first = render(<Dashboard />);
    await pickAndLock();
    fireEvent.click(document.getElementById('continue_parallel'));
    expect(document.getElementById('continue_parallel')).not.toBeChecked();
    // not saved yet: nothing stored, and the unsaved change keeps Start blocked
    expect(localStorage.getItem('bookingLauncherSettings')).toBeNull();
    expect(document.getElementById('start')).toBeDisabled();
    saveSettings();
    expect(stored().continue_parallel).toBe(false);
    await waitFor(() => expect(document.getElementById('start')).toBeEnabled());
    fireEvent.click(document.getElementById('start'));
    await waitFor(() => expect(starts).toHaveLength(1));
    expect('continue_parallel' in starts[0]).toBe(false);
    // still unticked after a reload
    first.unmount();
    cleanup();
    stubApi();
    render(<Dashboard />);
    await screen.findByText(/No run yet/);
    expect(document.getElementById('continue_parallel')).not.toBeChecked();
  });

  it('settings saved before this option existed come up ticked; only an explicit saved "off" is off', async () => {
    stubApi();
    localStorage.setItem('bookingLauncherSettings', JSON.stringify({ show_upi: true, retry_count: '5' }));
    const old = render(<Dashboard />);
    await screen.findByText(/No run yet/);
    expect(document.getElementById('continue_parallel')).toBeChecked();
    old.unmount();
    cleanup();
    stubApi();
    localStorage.setItem('bookingLauncherSettings', JSON.stringify({ continue_parallel: false }));
    render(<Dashboard />);
    await screen.findByText(/No run yet/);
    expect(document.getElementById('continue_parallel')).not.toBeChecked();
  });

  describe('Start warns when the burst would go out too early', () => {
    async function startWith({ lead, tick = true }) {
      const starts = stubApi();
      if (!tick) localStorage.setItem('bookingLauncherSettings', JSON.stringify({ continue_parallel: false }));
      render(<Dashboard />);
      await pickAndLock();
      fireEvent.change(document.getElementById('continue-lead'), { target: { value: String(lead) } });
      saveSettings();
      await waitFor(() => expect(document.getElementById('start')).toBeEnabled());
      fireEvent.click(document.getElementById('start'));
      await waitFor(() => expect(starts).toHaveLength(1));
      await waitFor(() => expect(document.getElementById('status').textContent).toMatch(/Launched/));
      return document.getElementById('status').textContent;
    }

    it('with Continue above 2000 ms: a note says so, naming the number', async () => {
      const text = await startWith({ lead: 2500 });
      expect(text).toMatch(/Note: Parallel Continue sends everything 2500 ms before the release/);
      expect(text).toMatch(/Use 2000 ms or less/);
    });

    it('with Continue at 2000 ms or below: no note', async () => {
      expect(await startWith({ lead: 2000 })).toBe('Launched: A1');
    });

    it('with Parallel Continue off: no note, however large Continue is', async () => {
      expect(await startWith({ lead: 3000, tick: false })).toBe('Launched: A1');
    });
  });

  describe('the Continue schedule preview', () => {
    const panel = (extra) =>
      render(
        <SettingsPanel
          hidden={false}
          theme="light"
          showAadhaar
          supportsRetryCount
          supportsContinueLead
          retryCount="16"
          continueLead="1000"
          onShowAadhaarChange={() => {}}
          onSave={() => {}}
          onKill={() => {}}
          onThemeChange={() => {}}
          onClearAttempt={async () => ({})}
          running={false}
          {...extra}
        />
      );

    it('one at a time: a chip per attempt, spaced out', () => {
      panel({ continueParallel: false });
      expect(screen.getByText(/16 attempts, one every 67 ms/)).toBeInTheDocument();
      expect(document.querySelectorAll('.schedule-list li')).toHaveLength(16);
      expect(screen.queryByText(/all at once/)).toBeNull();
    });

    it('parallel: one burst and no per-attempt list; no warning at 1000 ms', () => {
      panel({ continueParallel: true, continueLead: '1000' });
      expect(screen.getByText(/16 requests all at once, at .*1000 ms/)).toBeInTheDocument();
      expect(screen.getByText(/The first success wins and the rest are cancelled/)).toBeInTheDocument();
      expect(document.querySelectorAll('.schedule-list li')).toHaveLength(0);
      expect(document.getElementById('continue-parallel-warning')).toBeNull();
      expect(screen.queryByText(/never sent in parallel/)).toBeNull();
    });

    it('parallel: warns above 2000 ms with what earlier runs showed, and not at 2000 or below', () => {
      panel({ continueParallel: true, continueLead: '2500' });
      const warning = document.getElementById('continue-parallel-warning');
      expect(warning).not.toBeNull();
      expect(warning.textContent).toMatch(/2500 ms before the release/);
      expect(warning.textContent).toMatch(/about 2\.5 s early/);
      expect(warning.textContent).toMatch(/Use 2000 ms or less/);
      cleanup();
      for (const lead of ['2000', '100', '0']) {
        panel({ continueParallel: true, continueLead: lead });
        expect(document.getElementById('continue-parallel-warning')).toBeNull();
        cleanup();
      }
      panel({ continueParallel: true, continueLead: '0' });
      expect(screen.getAllByText(/16 requests all at once, at 0 ms \(release\)/).length).toBeGreaterThan(0);
    });
  });
});
