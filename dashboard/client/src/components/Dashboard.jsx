import React, { useCallback, useEffect, useRef, useState } from 'react';
import ConfigurationPanel from './ConfigurationPanel.jsx';
import SettingsPanel from './SettingsPanel.jsx';
import OutputConsole from './OutputConsole.jsx';
import LogViewer from './LogViewer.jsx';
import { getJson, postJson, postEmpty } from '../api.js';
import { useEventStream } from '../hooks/useEventStream.js';
import {
  applyThemeToBody,
  readSettings,
  readTheme,
  saveAppSettings,
  saveConfigSettings,
  saveTheme,
} from '../hooks/useSettings.js';

const DEFAULT_GATEWAYS = ['UNION', 'ICICI', 'HDFC'];

// The dashboard reproduces server/templates/index.html control-for-control.
// It owns all form state and ports the template's loadConfig/refresh*/start/
// stop/save and dirty-state logic to React.
export default function Dashboard() {
  // Panel tablist: 'configuration' (active on load) or 'settings'.
  const [panel, setPanel] = useState('configuration');

  // Configuration fields.
  const [tabs, setTabs] = useState([]);
  const [tab, setTab] = useState('');
  const [gateways, setGateways] = useState(DEFAULT_GATEWAYS);
  const [gateway, setGateway] = useState('');
  const [usernames, setUsernames] = useState([]);
  const [username, setUsername] = useState('');
  // Booking counts per username (G column), keyed by username string.
  const [bookedCounts, setBookedCounts] = useState({});
  // The username this session has reserved (locked) on the server. The lock is
  // taken when the user clicks the Lock button (handleLock); selecting a
  // username is passive and does not reserve.
  const [lockedUsername, setLockedUsername] = useState('');
  // True while the Save round-trip persists config.
  const [saving, setSaving] = useState(false);
  const [upi, setUpi] = useState('');
  const [upiStatus, setUpiStatus] = useState('');
  const [pilgrims, setPilgrims] = useState([]);
  const [pilgrimsEmpty, setPilgrimsEmpty] = useState(
    'Select a sheet tab to see its pilgrims.'
  );
  // The dashboard server machine's hostname, shown in the red box at the
  // bottom of the Configuration panel. Fetched once on load.
  const [hostname, setHostname] = useState('');

  // Settings fields.
  const [showAadhaar, setShowAadhaar] = useState(true);
  const [supportsRetryCount, setSupportsRetryCount] = useState(true);
  const [retryCount, setRetryCount] = useState('5');
  const [supportsContinueLead, setSupportsContinueLead] = useState(true);
  const [continueLead, setContinueLead] = useState('0');
  const [theme, setTheme] = useState('light');

  // Run / status.
  const [running, setRunning] = useState(false);
  const [pill, setPill] = useState({ state: 'idle', text: 'Idle' });
  const [status, setStatus] = useState({ msg: '', error: false });
  // Inline status shown in the Username field header (next to the label), for
  // username-specific feedback: lock / release / "just taken" messages.
  // `tone` drives the color: 'info' (blue) for success/benign prompts,
  // 'error' (red) for failures and blocking prompts.
  const [usernameStatus, setUsernameStatus] = useState({ msg: '', tone: 'info' });

  // Dirty flag blocks Start until Save; programmatic loads suppress it.
  const [dirty, setDirty] = useState(false);
  const suppressDirtyRef = useRef(false);

  // Monotonic guards so a slow earlier fetch cannot overwrite a later tab's
  // value (ported from upiRequestSeq / pilgrimRequestSeq).
  const upiSeqRef = useRef(0);
  const pilgrimSeqRef = useRef(0);
  // Guards the manual lock round-trip so a slow earlier lock response cannot
  // overwrite the state produced by a newer lock action.
  const lockSeqRef = useRef(0);

  const branch = 'js';

  const setStatusMsg = useCallback((msg, error = false) => {
    setStatus({ msg: msg || '', error: !!error });
  }, []);

  // Set the inline Username-field status (the message beside the label).
  // `tone` is 'info' (blue) or 'error' (red); defaults to blue.
  const setUsernameStatusMsg = useCallback((msg, tone = 'info') => {
    setUsernameStatus({ msg: msg || '', tone: tone === 'error' ? 'error' : 'info' });
  }, []);

  // Mark the form dirty (blocks Start) unless programmatic population is in
  // progress. Mirrors markDirty().
  const markDirty = useCallback(() => {
    if (suppressDirtyRef.current) return;
    setDirty(true);
    setStatusMsg('Unsaved changes — click “Save settings” before starting.', true);
  }, [setStatusMsg]);

  const markClean = useCallback(() => setDirty(false), []);

  // ---- SSE output stream ----
  const handleEnd = useCallback(
    (code) => {
      setStatusMsg(
        'Finished (exit code ' + code + '). Click Lock to run this username again.'
      );
      setRunning(false);
      setPill(
        code === 0
          ? { state: 'idle', text: 'Finished' }
          : { state: 'error', text: 'Exited ' + code }
      );
      // The server released the reservation on finish; reflect that client-side.
      setLockedUsername('');
      setUsernameStatusMsg('Run finished — select a username to run again.', 'error');
    },
    [setStatusMsg, setUsernameStatusMsg]
  );
  const { log, reconnecting, open, close, clear, setLog } = useEventStream({
    onEnd: handleEnd,
  });

  // Reflect the reconnect state in the status line (mirrors onerror handler).
  useEffect(() => {
    if (reconnecting) setStatusMsg('Reconnecting to output stream…');
  }, [reconnecting, setStatusMsg]);

  // ---- Data loading (ported from refreshUpi / refreshPilgrims / loadConfig) ----
  const refreshUpi = useCallback(
    async (currentTab) => {
      const mySeq = ++upiSeqRef.current;
      setUpi('');
      if (!currentTab) {
        setUpiStatus('');
        return;
      }
      try {
        const { data } = await getJson(
          '/api/upi/' + branch + '?tab=' + encodeURIComponent(currentTab)
        );
        if (mySeq !== upiSeqRef.current) return;
        if (data && data.upi_vpa) {
          setUpi(data.upi_vpa);
          setUpiStatus('');
        } else {
          setUpi('');
          setUpiStatus(data && data.error ? 'UPI unavailable (' + data.error + ')' : '');
        }
      } catch {
        if (mySeq !== upiSeqRef.current) return;
        setUpi('');
        setUpiStatus('UPI unavailable');
      }
    },
    [branch]
  );

  const refreshPilgrims = useCallback(
    async (currentTab) => {
      const mySeq = ++pilgrimSeqRef.current;
      if (!currentTab) {
        setPilgrims([]);
        setPilgrimsEmpty('Select a sheet tab to see its pilgrims.');
        return;
      }
      setPilgrims([]);
      setPilgrimsEmpty('Loading pilgrims…');
      try {
        const { data } = await getJson(
          '/api/pilgrims/' + branch + '?tab=' + encodeURIComponent(currentTab)
        );
        if (mySeq !== pilgrimSeqRef.current) return;
        if (data && Array.isArray(data.pilgrims) && data.pilgrims.length) {
          setPilgrims(data.pilgrims.slice());
        } else {
          setPilgrims([]);
          setPilgrimsEmpty(
            data && data.error
              ? 'Pilgrims unavailable (' + data.error + ')'
              : 'No pilgrims found for this tab.'
          );
        }
      } catch {
        if (mySeq !== pilgrimSeqRef.current) return;
        setPilgrims([]);
        setPilgrimsEmpty('Pilgrims unavailable.');
      }
    },
    [branch]
  );

  // Fetch the available-usernames list. On initial load (`resetSelection`) the
  // username is reset to the placeholder (never persisted). On background
  // refreshes we must NOT touch the current selection — a peer locking a name
  // should silently drop it from the list, but this session's own locked /
  // selected name must stay visible (action=list hides it from others, yet the
  // reservation is ours), so we merge it back in if the server omits it.
  const refreshUsernames = useCallback(
    async ({ resetSelection = false } = {}) => {
      if (resetSelection) setUsername('');
      try {
        const { data } = await getJson('/api/usernames/' + branch);
        const list = data && Array.isArray(data.usernames) ? data.usernames : [];
        // Update bookedCounts map from the server response.
        if (data && data.bookedCounts && typeof data.bookedCounts === 'object') {
          setBookedCounts((prev) => ({ ...prev, ...data.bookedCounts }));
        }
        setUsernames((prev) => {
          // Keep this session's own locked/selected username selectable even
          // when the server (correctly) hides it from the fresh list.
          const keep = [];
          if (!resetSelection) {
            for (const name of [lockedUsername, username]) {
              if (name && !list.includes(name) && !keep.includes(name)) keep.push(name);
            }
          }
          const next = list.concat(keep);
          // Avoid a pointless state write (and re-render) when nothing changed.
          if (prev.length === next.length && prev.every((v, i) => v === next[i])) {
            return prev;
          }
          return next;
        });
      } catch {
        // Leave the existing list in place on a transient fetch error so a
        // blip never blanks the dropdown or drops the user's selection.
        if (resetSelection) setUsernames([]);
      }
    },
    [branch, username, lockedUsername]
  );

  // Load config, then restore saved settings on top (ported from
  // loadConfig + loadConfigAndRestore + applySettings). The sheet tab and
  // username are never restored — both reset to their placeholder.
  const loadConfigAndRestore = useCallback(async () => {
    suppressDirtyRef.current = true;
    try {
      // Sheet tab always resets to its placeholder.
      setTab('');

      const { ok, data } = await getJson('/api/config/' + branch);
      if (!ok) {
        setStatusMsg((data && data.error) || 'failed to load config', true);
      } else {
        setTabs(Array.isArray(data.tabs) ? data.tabs : []);

        setSupportsRetryCount(!!data.supports_retry_count);
        if (data.supports_retry_count && typeof data.continue_race_count === 'number') {
          setRetryCount(String(data.continue_race_count));
        }
        setSupportsContinueLead(!!data.supports_continue_lead);
        if (data.supports_continue_lead && typeof data.continue_lead_ms === 'number') {
          setContinueLead(String(data.continue_lead_ms));
        }

        const offered =
          Array.isArray(data.gateways) && data.gateways.length
            ? data.gateways
            : DEFAULT_GATEWAYS;
        setGateways(offered);
        setGateway(data.payment_gateway || offered[0]);

        setStatusMsg('');
      }

      await refreshUsernames({ resetSelection: true });

      // Apply saved settings on top of the freshly-loaded defaults.
      const saved = readSettings();
      if (saved) {
        if (saved.gateway) {
          const offered =
            Array.isArray(data && data.gateways) && data.gateways.length
              ? data.gateways
              : DEFAULT_GATEWAYS;
          if (offered.includes(saved.gateway)) setGateway(saved.gateway);
        }
        if (typeof saved.show_aadhaar === 'boolean') setShowAadhaar(saved.show_aadhaar);
        if (data && data.supports_retry_count && saved.retry_count) {
          setRetryCount(String(saved.retry_count));
        }
        if (
          data &&
          data.supports_continue_lead &&
          saved.continue_lead_ms != null &&
          saved.continue_lead_ms !== ''
        ) {
          setContinueLead(String(saved.continue_lead_ms));
        }
      }

      // Tab stays on the placeholder, so UPI/pilgrims reset to empty state.
      await refreshUpi('');
      await refreshPilgrims('');
    } finally {
      suppressDirtyRef.current = false;
    }
  }, [branch, refreshUsernames, refreshUpi, refreshPilgrims, setStatusMsg]);

  // Initial load: apply the theme, then load config + restore settings.
  useEffect(() => {
    document.body.classList.remove('login-body');
    const t = readTheme();
    setTheme(t);
    applyThemeToBody(t);
    loadConfigAndRestore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Fetch the server hostname once on mount for the red hostname box.
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const { ok, data } = await getJson('/api/hostname');
        if (!active || !ok || !data) return;
        if (typeof data.hostname === 'string') setHostname(data.hostname);
      } catch {
        // Best-effort; the box simply stays empty if this fails.
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Re-sync with the server's ACTUAL run state on mount. Without this, a page
  // reload (or a dropped SSE connection) during an active run leaves the UI
  // thinking nothing is running: Stop stays disabled and Start enabled, so the
  // user hits "a run is already in progress" with no way to stop. Querying
  // /api/status lets us restore running=true (Stop enabled, Start disabled) and
  // re-attach the live output stream when a run is genuinely in progress.
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const { ok, data } = await getJson('/api/status');
        if (!active || !ok || !data) return;
        if (data.running) {
          setRunning(true);
          setPill({ state: 'running', text: 'Running' });
          open(); // re-attach SSE; it replays the transcript from the start
        }
      } catch {
        // Status is best-effort; if it fails the UI falls back to its defaults.
      }
    })();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the available-usernames dropdown fresh for peers: while the
  // Configuration panel is mounted, poll /api/usernames on a modest interval so
  // a lock made by another user becomes visible within a few seconds, no manual
  // reload needed. The refresh preserves this session's own selection/lock (see
  // refreshUsernames). Timer is cleared on unmount / when the panel hides.
  const USERNAME_POLL_MS = 12000;
  useEffect(() => {
    if (panel !== 'configuration') return undefined;
    const id = setInterval(() => {
      refreshUsernames();
    }, USERNAME_POLL_MS);
    return () => clearInterval(id);
  }, [panel, refreshUsernames]);

  // Re-fetch the moment the user opens/focuses the username dropdown so the
  // choice they are about to make reflects the latest peer locks, without
  // waiting for the next poll tick.
  const handleUsernameFocus = useCallback(() => {
    refreshUsernames();
  }, [refreshUsernames]);

  // ---- Field change handlers (mark dirty, mirror the per-tab refreshes) ----
  const handleTabChange = useCallback(
    (value) => {
      setTab(value);
      markDirty();
      refreshUpi(value);
      refreshPilgrims(value);
    },
    [markDirty, refreshUpi, refreshPilgrims]
  );

  // Load button: re-fetch the pilgrims for the currently selected sheet tab.
  const handleLoadPilgrims = useCallback(() => {
    if (!tab) {
      setPilgrims([]);
      setPilgrimsEmpty('Select a sheet tab first, then click Load.');
      return;
    }
    refreshPilgrims(tab);
  }, [tab, refreshPilgrims]);

  // Clear button: empty the pilgrims list without changing the sheet tab.
  const handleClearPilgrims = useCallback(() => {
    pilgrimSeqRef.current += 1; // invalidate any in-flight load
    setPilgrims([]);
    setPilgrimsEmpty('Pilgrims cleared. Click Load to fetch them again.');
  }, []);

  const handleGatewayChange = useCallback(
    (value) => {
      setGateway(value);
      markDirty();
    },
    [markDirty]
  );

  // Selecting a username updates local state and clears any prior lock held
  // by this session. Start does not require a lock — selecting + saving is enough.
  const handleUsernameChange = useCallback(
    (value) => {
      setUsername(value);
      // A new selection supersedes any prior lock held by this session.
      setLockedUsername('');
      // Clear any stale lock/release message so it doesn't linger on a new pick.
      setUsernameStatusMsg('');
      markDirty();
    },
    [markDirty, setUsernameStatusMsg]
  );

  // Manual lock: the user clicks Lock to reserve the currently selected
  // username. POST /api/lock -> Apps Script sets column F="yes" (a column-E
  // formula renders that as "in use"); the name drops out of peers' dropdowns.
  // Locking is now independent of Start — it's a courtesy to other users.
  const handleLock = useCallback(() => {
    if (!username) {
      setUsernameStatusMsg('Please select a username to lock.', 'info');
      return;
    }
    const target = username;
    const mySeq = ++lockSeqRef.current;
    (async () => {
      try {
        const { ok, status, data } = await postJson('/api/lock', {
          branch,
          username: target,
        });
        // A newer lock action happened while this was in flight; ignore the
        // stale response so it cannot clobber the newer state.
        if (mySeq !== lockSeqRef.current) return;
        if (ok && data && data.ok) {
          setLockedUsername(target);
          // Lock no longer gates Start, so don't markClean here —
          // only Save clears the dirty flag.
          setUsernameStatusMsg('Username locked.', 'info');
          return;
        }
        if (status === 409 || (data && data.error === 'already_locked')) {
          // Someone else grabbed it first: revert to the placeholder so the
          // user picks again, refresh the list, and surface a clear message.
          // Bump the seq so any other in-flight lock response is treated as
          // stale and cannot re-set lockedUsername after this revert.
          lockSeqRef.current += 1;
          setUsername('');
          setLockedUsername('');
          setUsernameStatusMsg('That username was just taken, pick another.', 'error');
          refreshUsernames();
          return;
        }
        setUsernameStatusMsg('Could not lock the username (try again).', 'error');
      } catch {
        if (mySeq !== lockSeqRef.current) return;
        setUsernameStatusMsg('Could not lock the username (try again).', 'error');
      }
    })();
  }, [branch, username, markClean, refreshUsernames, setUsernameStatusMsg]);

  const handleShowAadhaarChange = useCallback(
    (value) => {
      setShowAadhaar(value);
      markDirty();
    },
    [markDirty]
  );

  const handleRetryCountChange = useCallback(
    (value) => {
      setRetryCount(value);
      markDirty();
    },
    [markDirty]
  );

  const handleContinueLeadChange = useCallback(
    (value) => {
      setContinueLead(value);
      markDirty();
    },
    [markDirty]
  );

  // Theme changes persist immediately and apply to the body; not part of the
  // dirty-state blob (mirrors the template's separate theme handler).
  const handleThemeChange = useCallback((value) => {
    const t = saveTheme(value);
    applyThemeToBody(t);
    setTheme(t);
  }, []);

  // ---- UPI copy ----
  const copyUpi = useCallback(async () => {
    const text = (upi || '').trim();
    if (!text || text === '-----') {
      setUpiStatus('No UPI ID to copy.');
      return;
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setUpiStatus('UPI copied');
    } catch {
      setUpiStatus('Could not copy UPI ID');
    }
  }, [upi]);

  // ---- Saves ----
  const saveConfig = useCallback(async () => {
    // Save persists config and clears the dirty flag; it never locks. Reserving
    // the username is an explicit action via the Lock button (handleLock). A
    // username must still be selected to save a meaningful config.
    if (!username) {
      setUsernameStatusMsg('Please select a username before saving.', 'error');
      return;
    }
    setSaving(true);
    try {
      const saved = saveConfigSettings({ branch, gateway });
      markClean();
      setStatusMsg(
        saved ? 'Configuration saved.' : 'Saved locally failed (storage unavailable).',
        !saved
      );
    } finally {
      setSaving(false);
    }
  }, [branch, username, gateway, markClean, setStatusMsg, setUsernameStatusMsg]);

  const saveApp = useCallback(() => {
    const ok = saveAppSettings({
      show_aadhaar: showAadhaar,
      retry_count: retryCount,
      continue_lead_ms: continueLead,
    });
    markClean();
    setStatusMsg(ok ? 'Settings saved.' : 'Could not save (storage unavailable).', !ok);
  }, [showAadhaar, retryCount, continueLead, markClean, setStatusMsg]);

  // ---- Start / Stop ----
  const start = useCallback(async () => {
    if (dirty) {
      setStatusMsg('Please save your settings before starting.', true);
      return;
    }
    if (!tab) {
      setStatusMsg('Please select a sheet tab before starting.', true);
      return;
    }
    if (!username) {
      setUsernameStatusMsg('Please select a username before starting.', 'error');
      return;
    }
    const body = {
      branch,
      tab,
      username,
      gateway,
      show_aadhaar: showAadhaar,
      // Ticket count = number of pilgrims loaded for the current sheet tab,
      // mirroring handleBooked. The server records it in the Login Details
      // sheet once per run (at run end), so it must be sent at Start time.
      tickets: Array.isArray(pilgrims) ? pilgrims.length : 0,
    };
    if (branch === 'js') {
      body.continue_race_count = parseInt(retryCount, 10);
      body.continue_lead_ms = parseInt(continueLead, 10);
    }
    try {
      const { ok, data } = await postJson('/api/start', body);
      if (!ok || !data || !data.ok) {
        setStatusMsg((data && data.error) || 'failed to start', true);
        return;
      }
      setLog('');
      setStatusMsg('Launched ' + branch + ' / ' + body.tab);
      setRunning(true);
      setPill({ state: 'running', text: 'Running' });
      open();
    } catch (err) {
      setStatusMsg('failed to start: ' + err, true);
    }
  }, [
    dirty,
    tab,
    username,
    gateway,
    showAadhaar,
    retryCount,
    continueLead,
    pilgrims,
    open,
    setLog,
    setStatusMsg,
    setUsernameStatusMsg,
  ]);

  const stop = useCallback(async () => {
    setStatusMsg('Stopping...');
    try {
      const { ok, data } = await postEmpty('/api/stop');
      if (!ok || !data || !data.ok) {
        setStatusMsg((data && data.message) || 'failed to stop', true);
        return;
      }
      // The server released the reservation on Stop; reflect it client-side.
      setLockedUsername('');
      if (running) setStatusMsg('Stopping...');
    } catch (err) {
      if (running) setStatusMsg('failed to stop: ' + err, true);
    }
  }, [running, setStatusMsg]);

  // ---- Release (unlock) ----
  // Explicitly release the username this session reserved so it becomes
  // available to peers again, without waiting for the stale-lock timeout, Stop,
  // or run-end. POST /api/unlock then reset the selection back to the
  // placeholder, re-block Start (mark dirty), and refresh the dropdown so the
  // freed name reappears.
  const handleRelease = useCallback(async () => {
    try {
      const { ok, data } = await postJson('/api/unlock', {
        branch,
        username: lockedUsername || username,
      });
      if (!ok || !data || !data.ok) {
        setUsernameStatusMsg((data && data.error) || 'Could not release the username.', 'error');
        return;
      }
      setLockedUsername('');
      setUsername('');
      markDirty();
      await refreshUsernames();
      setUsernameStatusMsg('Username released.', 'info');
    } catch (err) {
      setUsernameStatusMsg('Could not release the username: ' + err, 'error');
    }
  }, [branch, lockedUsername, username, markDirty, refreshUsernames, setUsernameStatusMsg]);

  // Mark the locked username as Booked: POST /api/booked -> Apps Script sets
  // the status column to "Booked" and clears the lock. Resets the selection
  // and re-fetches the username list so the booked name no longer appears.
  const handleBooked = useCallback(async () => {
    const target = lockedUsername || username;
    if (!target) {
      setUsernameStatusMsg('No username is selected.', 'error');
      return;
    }
    // Ticket count = number of pilgrims loaded for the current sheet tab.
    const tickets = Array.isArray(pilgrims) ? pilgrims.length : 0;
    if (tickets === 0) {
      const confirmed = window.confirm(
        'No pilgrims are loaded (ticket count will be 0). Continue marking as Booked?'
      );
      if (!confirmed) return;
    }
    try {
      const { ok, data } = await postJson('/api/booked', {
        branch,
        username: target,
        tickets,
      });
      if (!ok || !data || !data.ok) {
        setUsernameStatusMsg((data && data.error) || 'Could not mark as booked.', 'error');
        return;
      }
      setLockedUsername('');
      setUsername('');
      markDirty();
      await refreshUsernames();
      setUsernameStatusMsg('Username marked as Booked.', 'info');
    } catch (err) {
      setUsernameStatusMsg('Could not mark as booked: ' + err, 'error');
    }
  }, [branch, lockedUsername, username, pilgrims, markDirty, refreshUsernames, setUsernameStatusMsg]);

  const handleClear = useCallback(() => clear(), [clear]);

  // Start only requires a tab selected, a username selected, and no unsaved
  // changes. It no longer requires the username to be locked first.
  const startDisabled = running || dirty || !username;
  // Lock is disabled with no selection, when the current selection is already
  // locked by this session, or while a run is active.
  const lockDisabled = running || !username || lockedUsername === username;
  // Release is available only when this session actually holds a reservation
  // (or has a username selected) and no run is active.
  const releaseDisabled = running || !(lockedUsername || username);
  // Booked is available whenever a username is selected and no run is active.
  const bookedDisabled = running || !username;
  // Explain WHY Start is blocked.
  const startTitle = (() => {
    if (running || !startDisabled) return '';
    if (!username) return 'Select a username before starting';
    if (dirty) return 'Save settings before starting';
    return '';
  })();

  return (
    <>
      <header className="topbar">
        <div className="brand">
          <img className="logo-img" src="/logo.png" alt="BAL" />
          <div>
            <h1>Booking Automation Launcher</h1>
            <p className="subtitle">Select a branch, pick a sheet, and launch a run</p>
          </div>
        </div>
        <div className="topbar-actions">
          <div className="hostname-box" role="status" aria-live="polite">
            <span className="hostname-label">Hostname:</span>{' '}
            <span className="hostname-value">{hostname || '—'}</span>
          </div>
          <span id="pill" className={'pill ' + pill.state}>
            {pill.text}
          </span>
          <form method="post" action="/logout" className="logout-form">
            <button type="submit" className="btn-mini">
              Log out
            </button>
          </form>
        </div>
      </header>

      <main className="layout">
        <section className="controls card">
          <div className="tabs" role="tablist" aria-label="Panels">
            <button
              type="button"
              className={'tab' + (panel === 'configuration' ? ' active' : '')}
              id="tabbtn-configuration"
              role="tab"
              aria-selected={panel === 'configuration'}
              aria-controls="tab-configuration"
              data-panel="configuration"
              onClick={() => setPanel('configuration')}
            >
              Configuration
            </button>
            <button
              type="button"
              className={'tab' + (panel === 'settings' ? ' active' : '')}
              id="tabbtn-settings"
              role="tab"
              aria-selected={panel === 'settings'}
              aria-controls="tab-settings"
              data-panel="settings"
              onClick={() => setPanel('settings')}
            >
              Settings
            </button>
          </div>

          <ConfigurationPanel
            hidden={panel !== 'configuration'}
            tabs={tabs}
            tab={tab}
            onTabChange={handleTabChange}
            gateways={gateways}
            gateway={gateway}
            onGatewayChange={handleGatewayChange}
            usernames={usernames}
            username={username}
            onUsernameChange={handleUsernameChange}
            onUsernameFocus={handleUsernameFocus}
            bookedCounts={bookedCounts}
            upi={upi}
            upiStatus={upiStatus}
            onCopyUpi={copyUpi}
            pilgrims={pilgrims}
            pilgrimsEmpty={pilgrimsEmpty}
            running={running}
            saving={saving}
            onSave={saveConfig}
            onStop={stop}
            onStart={start}
            onLoadPilgrims={handleLoadPilgrims}
            onClearPilgrims={handleClearPilgrims}
            onLock={handleLock}
            lockDisabled={lockDisabled}
            onRelease={handleRelease}
            releaseDisabled={releaseDisabled}
            onBooked={handleBooked}
            bookedDisabled={bookedDisabled}
            usernameStatus={usernameStatus}
            startDisabled={startDisabled}
            startTitle={startTitle}
          />

          <SettingsPanel
            hidden={panel !== 'settings'}
            showAadhaar={showAadhaar}
            onShowAadhaarChange={handleShowAadhaarChange}
            supportsRetryCount={supportsRetryCount}
            retryCount={retryCount}
            onRetryCountChange={handleRetryCountChange}
            supportsContinueLead={supportsContinueLead}
            continueLead={continueLead}
            onContinueLeadChange={handleContinueLeadChange}
            theme={theme}
            onThemeChange={handleThemeChange}
            onSave={saveApp}
            onKill={stop}
            running={running}
          />

          <p id="status" className={'status' + (status.error ? ' error' : '')}>
            {status.msg}
          </p>

        </section>

        {panel === 'settings' ? (
          <LogViewer />
        ) : (
          <OutputConsole log={log} onClear={handleClear} onStatus={setStatusMsg} />
        )}
      </main>
    </>
  );
}
