import React, { useCallback, useEffect, useRef, useState } from 'react';
import ConfigurationPanel from './ConfigurationPanel.jsx';
import SettingsPanel from './SettingsPanel.jsx';
import Modal from './Modal.jsx';
import RunStatus from './RunStatus.jsx';
import RunResult from './RunResult.jsx';
import LogsPage from './LogsPage.jsx';
import NavLink from './NavLink.jsx';
import { getJson, postJson, postEmpty } from '../api.js';
import { useEventStream } from '../hooks/useEventStream.js';
import { useRunSummary } from '../hooks/useRunSummary.js';
import { usePath, isLogsPath, HOME_PATH, LOGS_PATH } from '../router.js';
import {
  applyThemeToBody,
  applyWallpaperToBody,
  clearWallpaper,
  readSettings,
  readTheme,
  readWallpaper,
  resizeWallpaper,
  saveAppSettings,
  saveConfigSettings,
  saveTheme,
  saveWallpaper,
} from '../hooks/useSettings.js';

const DEFAULT_GATEWAYS = ['UNION', 'ICICI', 'HDFC'];

// How long a "saved" confirmation stays on the status line.
const SAVED_MESSAGE_MS = 3000;

// The dashboard reproduces server/templates/index.html control-for-control.
// It owns all form state and ports the template's loadConfig/refresh*/start/
// stop/save and dirty-state logic to React.
export default function Dashboard() {
  // Settings opens as a dialog. Home and Logs are separate pages; the Dashboard
  // stays mounted across both so a form in progress (or a run) is not lost.
  const [settingsOpen, setSettingsOpen] = useState(false);
  const onLogs = isLogsPath(usePath());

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
  // The dashboard server machine's hostname, shown under the title in the top
  // bar. Fetched once on load.
  const [hostname, setHostname] = useState('');

  // Settings fields.
  const [showAadhaar, setShowAadhaar] = useState(true);
  // Hide the pilgrims' details (Settings checkbox, and the Hide/Show button on the
  // home page). Off by default; applied when Settings > Save is clicked.
  const [hidePilgrims, setHidePilgrims] = useState(() => {
    const saved = readSettings();
    return !!(saved && saved.hide_pilgrims === true);
  });
  // Show the full UPI ID (Settings checkbox). Off by default: the part before the
  // "@" is masked. A display preference, applied when Settings > Save is clicked.
  const [showUpi, setShowUpi] = useState(() => {
    const saved = readSettings();
    return !!(saved && saved.show_upi === true);
  });
  // Refresh the quota data 30 s before release (Settings checkbox). On by
  // default; applied when Settings > Save is clicked.
  const [quotaRefresh, setQuotaRefresh] = useState(() => {
    const saved = readSettings();
    return !(saved && saved.quota_refresh === false);
  });
  // Parallel Continue: ticked by default = every /dms/continue attempt goes out
  // at once (first success wins); unticked = one at a time. Saved with Settings.
  const [continueParallel, setContinueParallel] = useState(() => {
    const saved = readSettings();
    return !(saved && saved.continue_parallel === false);
  });
  // Settings-tab edits of the flags above are held here until Save is
  // clicked; only then do they take effect (and persist).
  const [draftFlags, setDraftFlags] = useState(() => {
    const saved = readSettings();
    return {
      show_upi: !!(saved && saved.show_upi === true),
      hide_pilgrims: !!(saved && saved.hide_pilgrims === true),
      quota_refresh: !(saved && saved.quota_refresh === false),
      continue_parallel: !(saved && saved.continue_parallel === false),
    };
  });
  const [supportsRetryCount, setSupportsRetryCount] = useState(true);
  const [retryCount, setRetryCount] = useState('5');
  const [supportsContinueLead, setSupportsContinueLead] = useState(true);
  const [continueLead, setContinueLead] = useState('0');
  const [quotaRefreshSeconds, setQuotaRefreshSeconds] = useState('30');
  const [theme, setTheme] = useState('light');

  // Run / status.
  const [running, setRunning] = useState(false);
  const [pill, setPill] = useState({ state: 'idle', text: 'Idle' });
  const [status, setStatus] = useState({ msg: '', error: false });
  // The note shown inside the result banner when a run ends ("Finished (exit
  // code N). Click Lock to run this username again.").
  const [runNote, setRunNote] = useState('');
  // Inline status shown in the Username field header (next to the label), for
  // username-specific feedback: lock / release / "just taken" messages.
  // `tone` drives the color: 'info' (blue) for success/benign prompts,
  // 'error' (red) for failures and blocking prompts.
  const [usernameStatus, setUsernameStatus] = useState({ msg: '', tone: 'info' });

  // Saved TTD session (separate from the booking run). The token stays in the
  // server-side session file; the browser only sees account metadata.
  const [ttdSession, setTtdSession] = useState({ loggedIn: false, username: '', userId: '' });
  const [loginBusy, setLoginBusy] = useState(false);
  const [sessionMsg, setSessionMsg] = useState({ msg: '', error: false });
  // Start needs a saved TTD session for the selected username (case-insensitive).
  const sessionMatches =
    !!username &&
    ttdSession.loggedIn &&
    ttdSession.username.trim().toLowerCase() === username.trim().toLowerCase();
  const refreshSession = useCallback(async () => {
    try {
      const { ok, data } = await getJson('/api/session');
      if (ok && data) {
        setTtdSession({
          loggedIn: !!data.loggedIn,
          username: data.username || '',
          userId: data.userId || '',
        });
      }
    } catch {
      // Session probe is best-effort; Start is still gated server-side.
    }
  }, []);
  useEffect(() => {
    refreshSession();
  }, [refreshSession]);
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

  // Show a message on the status line. With `clearAfterMs`, the message removes
  // itself after that long (used for "saved" confirmations, which have no reason
  // to stay on screen). Any later message cancels a pending clear, so an old
  // timer can never wipe a newer message.
  const statusTimerRef = useRef(null);
  const setStatusMsg = useCallback((msg, error = false, clearAfterMs = 0) => {
    if (statusTimerRef.current) {
      clearTimeout(statusTimerRef.current);
      statusTimerRef.current = null;
    }
    setStatus({ msg: msg || '', error: !!error });
    if (msg && clearAfterMs > 0) {
      statusTimerRef.current = setTimeout(() => {
        statusTimerRef.current = null;
        setStatus({ msg: '', error: false });
      }, clearAfterMs);
    }
  }, []);
  useEffect(
    () => () => {
      if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
    },
    []
  );

  // Set the inline Username-field status (the message beside the label).
  // `tone` is 'info' (blue), 'success' (green), 'locked' (red) or 'error' (red); defaults to blue.
  const setUsernameStatusMsg = useCallback((msg, tone = 'info') => {
    setUsernameStatus({ msg: msg || '', tone: ['error', 'success', 'locked'].includes(tone) ? tone : 'info' });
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
      setStatusMsg('');
      setRunNote('Finished (exit code ' + code + '). Click Lock to run this username again.');
      setRunning(false);
      setPill(
        code === 0
          ? { state: 'idle', text: 'Finished' }
          : { state: 'error', text: 'Exited ' + code }
      );
      // The server released the reservation on finish; reflect that client-side.
      setLockedUsername('');
      // The run may have used up or invalidated the saved TTD session.
      refreshSession();
      // ...and say so where "Username locked." was showing. (A clean exit means
      // the booking went through, so the name is booked, not released: clear it.)
      setUsernameStatus((prev) =>
        prev.msg !== 'Username locked.'
          ? prev
          : code === 0
            ? { msg: '', tone: 'info' }
            : { msg: 'Username released.', tone: 'success' }
      );
    },
    [setStatusMsg, refreshSession]
  );
  // The raw stream still drives "run ended" and reconnect handling; what the
  // page SHOWS comes from the structured summary below, not from this text.
  const { reconnecting, open, close, setLog } = useEventStream({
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
        if (data.supports_continue_lead && typeof data.quota_refresh_seconds === 'number') {
          setQuotaRefreshSeconds(String(data.quota_refresh_seconds));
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
        if (
          data &&
          data.supports_continue_lead &&
          saved.quota_refresh_seconds != null &&
          saved.quota_refresh_seconds !== ''
        ) {
          setQuotaRefreshSeconds(String(saved.quota_refresh_seconds));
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

  // Fetch the server hostname once on mount for the top bar.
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

  // Keep the available-usernames dropdown fresh for peers: poll /api/usernames
  // on a modest interval so a lock made by another user becomes visible within
  // a few seconds, no manual reload needed. The refresh preserves this
  // session's own selection/lock (see refreshUsernames). The booking form is
  // always on the page now, so the timer runs for as long as the page is open.
  const USERNAME_POLL_MS = 12000;
  useEffect(() => {
    const id = setInterval(() => {
      refreshUsernames();
    }, USERNAME_POLL_MS);
    return () => clearInterval(id);
  }, [refreshUsernames]);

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

  // Load button: re-fetch the pilgrims AND the UPI ID for the currently
  // selected sheet tab.
  const handleLoadPilgrims = useCallback(() => {
    if (!tab) {
      setPilgrims([]);
      setPilgrimsEmpty('Select a sheet tab first, then click Load.');
      refreshUpi(''); // no tab: clears the UPI ID and its message
      return;
    }
    refreshPilgrims(tab);
    refreshUpi(tab);
  }, [tab, refreshPilgrims, refreshUpi]);

  // Clear button: empty the pilgrims list and the UPI ID without changing the
  // sheet tab. This only clears what the page shows; a run still reads the UPI
  // ID and pilgrims from the sheet itself.
  const handleClearPilgrims = useCallback(() => {
    pilgrimSeqRef.current += 1; // invalidate any in-flight pilgrims load
    upiSeqRef.current += 1; // invalidate any in-flight UPI load
    setPilgrims([]);
    setPilgrimsEmpty('Pilgrims cleared. Click Load to fetch them again.');
    setUpi('');
    setUpiStatus('UPI ID cleared. Click Load to fetch it again.');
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
      setSessionMsg({ msg: '', error: false });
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
          setUsernameStatusMsg('Username locked.', 'locked');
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

  // These three only change the draft; Save applies and persists them.
  const handleHidePilgrimsChange = useCallback(
    (value) => {
      setDraftFlags((d) => ({ ...d, hide_pilgrims: value }));
      markDirty();
    },
    [markDirty]
  );
  const handleShowUpiChange = useCallback(
    (value) => {
      setDraftFlags((d) => ({ ...d, show_upi: value }));
      markDirty();
    },
    [markDirty]
  );
  const handleQuotaRefreshChange = useCallback(
    (value) => {
      setDraftFlags((d) => ({ ...d, quota_refresh: value }));
      markDirty();
    },
    [markDirty]
  );
  const handleContinueParallelChange = useCallback(
    (value) => {
      setDraftFlags((d) => ({ ...d, continue_parallel: value }));
      markDirty();
    },
    [markDirty]
  );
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
  const handleQuotaRefreshSecondsChange = useCallback(
    (value) => {
      setQuotaRefreshSeconds(value);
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

  // ---- Liquid Glass wallpaper (this browser only; applies at once) ----
  const [hasWallpaper, setHasWallpaper] = useState(() => !!readWallpaper());
  const handleWallpaperChoose = useCallback(async (file) => {
    let dataUrl;
    try {
      dataUrl = await resizeWallpaper(file);
    } catch (err) {
      return { text: err.message, error: true };
    }
    if (!saveWallpaper(dataUrl)) {
      return { text: 'Could not save the wallpaper (browser storage is full or unavailable).', error: true };
    }
    applyWallpaperToBody(dataUrl);
    setHasWallpaper(true);
    return { text: 'Wallpaper set.', error: false };
  }, []);
  const handleWallpaperClear = useCallback(() => {
    clearWallpaper();
    applyWallpaperToBody(null);
    setHasWallpaper(false);
    return { text: 'Default background restored.', error: false };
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
      // The confirmation clears itself after 3 seconds; a failure stays up.
      setStatusMsg(
        saved ? 'Configuration saved.' : 'Saved locally failed (storage unavailable).',
        !saved,
        saved ? SAVED_MESSAGE_MS : 0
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
      quota_refresh_seconds: quotaRefreshSeconds,
      show_upi: draftFlags.show_upi,
      hide_pilgrims: draftFlags.hide_pilgrims,
      quota_refresh: draftFlags.quota_refresh,
      slot_name: undefined, // Slot name removed; drops any older saved value
      continue_parallel: draftFlags.continue_parallel,
    });
    if (ok) {
      setShowUpi(draftFlags.show_upi);
      setHidePilgrims(draftFlags.hide_pilgrims);
      setQuotaRefresh(draftFlags.quota_refresh);
      setContinueParallel(draftFlags.continue_parallel);
    }
    markClean();
    setStatusMsg(
      ok ? 'Settings saved.' : 'Could not save (storage unavailable).',
      !ok,
      ok ? SAVED_MESSAGE_MS : 0
    );
  }, [showAadhaar, retryCount, continueLead, quotaRefreshSeconds, draftFlags, markClean, setStatusMsg]);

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
    if (!sessionMatches) {
      setStatusMsg('Please log in to TTD as the selected username before starting.', true);
      return;
    }
    const body = {
      branch,
      tab,
      username,
      gateway,
      show_aadhaar: showAadhaar,
      quota_refresh: quotaRefresh,
      // Ticket count = number of pilgrims loaded for the current sheet tab,
      // one ticket per pilgrim. The server records it in the Login Details
      // sheet once per run (at run end), so it must be sent at Start time.
      tickets: Array.isArray(pilgrims) ? pilgrims.length : 0,
    };
    if (branch === 'js') {
      body.continue_race_count = parseInt(retryCount, 10);
      body.continue_lead_ms = parseInt(continueLead, 10);
      body.continue_parallel = continueParallel;
      body.quota_refresh_seconds = parseInt(quotaRefreshSeconds, 10);
    }
    try {
      const { ok, data } = await postJson('/api/start', body);
      if (!ok || !data || !data.ok) {
        setStatusMsg((data && data.error) || 'failed to start', true);
        return;
      }
      setLog('');
      setRunNote('');
      setStatusMsg('Launched: ' + body.tab);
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
    sessionMatches,
    gateway,
    showAadhaar,
    retryCount,
    continueLead,
    quotaRefresh,
    quotaRefreshSeconds,
    continueParallel,
    pilgrims,
    open,
    setLog,
    setStatusMsg,
    setUsernameStatusMsg,
  ]);

  // Settings > "Clear previous attempt": archive the leftover attempt files.
  const clearAttempt = useCallback(async () => {
    const { ok, data } = await postJson('/api/attempt/clear', { branch });
    if (!ok || !data || !data.ok) {
      return { text: (data && data.error) || 'Could not clear the previous attempt.', error: true };
    }
    return {
      text:
        data.cleared > 0
          ? `Previous attempt cleared (${data.cleared} file${data.cleared === 1 ? '' : 's'} moved to logs/attempt and logs/payment).`
          : 'No previous attempt files were found.',
      error: false,
    };
  }, [branch]);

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

  // ---- TTD pre-login ----
  // Login runs the engine's --login-only on the server and saves the session;
  // Logout clears it. Progress shows in the session status line (there is no
  // on-page output console), so the output stream is not opened for a login.
  const handleTtdLogin = useCallback(async () => {
    if (!username) {
      setSessionMsg({ msg: 'Select a username first.', error: true });
      return;
    }
    setLoginBusy(true);
    setSessionMsg({ msg: 'Logging in to TTD…', error: false });
    try {
      const { ok, data } = await postJson('/api/login', { branch, username });
      if (!ok || !data || !data.ok) {
        setSessionMsg({ msg: (data && data.error) || 'TTD login failed.', error: true });
        refreshSession();
        return;
      }
      const next = {
        loggedIn: true,
        username: data.username || username,
        userId: data.userId || '',
      };
      setTtdSession(next);
      setSessionMsg({
        msg: `Logged in as ${next.username}${next.userId ? ` (userId ${next.userId})` : ''}.`,
        error: false,
      });
    } catch (err) {
      setSessionMsg({ msg: 'TTD login failed: ' + err, error: true });
    } finally {
      setLoginBusy(false);
    }
  }, [branch, username, refreshSession]);
  const handleTtdLogout = useCallback(async () => {
    setLoginBusy(true);
    try {
      const { ok, data } = await postJson('/api/logout', {});
      if (!ok || !data || !data.ok) {
        setSessionMsg({ msg: (data && data.error) || 'Could not log out of TTD.', error: true });
        return;
      }
      setTtdSession({ loggedIn: false, username: '', userId: '' });
      setSessionMsg({ msg: 'Logged out of TTD.', error: false });
    } catch (err) {
      setSessionMsg({ msg: 'Could not log out of TTD: ' + err, error: true });
    } finally {
      setLoginBusy(false);
    }
  }, []);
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
      setUsernameStatusMsg('Username released.', 'success');
    } catch (err) {
      setUsernameStatusMsg('Could not release the username: ' + err, 'error');
    }
  }, [branch, lockedUsername, username, markDirty, refreshUsernames, setUsernameStatusMsg]);

  // ---- Run status + history (structured, from the server's parser) ----
  const { run } = useRunSummary(running);

  // When a run starts, bring the Run status card into view.
  useEffect(() => {
    if (!running) return;
    const el = document.getElementById('run-status');
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [running]);

  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  // Start only requires a tab selected, a username selected, and no unsaved
  // changes. It no longer requires the username to be locked first.
  const startDisabled = running || loginBusy || dirty || !username || !sessionMatches;
  // Lock is disabled with no selection, when the current selection is already
  // locked by this session, or while a run is active.
  const lockDisabled = running || !username || lockedUsername === username;
  // Release is available only when this session actually holds a reservation
  // (or has a username selected) and no run is active.
  const releaseDisabled = running || !(lockedUsername || username);
  // Explain WHY Start is blocked.
  const startTitle = (() => {
    if (running || !startDisabled) return '';
    if (!username) return 'Select a username before starting';
    if (!sessionMatches) return 'Log in to TTD as the selected username before starting';
    if (dirty) return 'Save settings before starting';
    return '';
  })();

  return (
    <>
      <header className="topbar">
        <div className="brand">
          {/* The logo is also a Home button. The image itself is decorative; the
              link carries the name, so a screen reader hears it once. */}
          <NavLink
            to={HOME_PATH}
            className="brand-logo"
            id="logo-home"
            aria-label="BAL logo, go to Home"
            title="Home"
          >
            <img className="logo-img" src="/logo.png" alt="" />
          </NavLink>
          <div>
            <h1>Booking Automation Launcher</h1>
            <p
              className="subtitle hostname-box"
              role="status"
              aria-live="polite"
              title={'Hostname: ' + (hostname || '—')}
            >
              <span className="hostname-label">Hostname:</span>{' '}
              <span className="hostname-value">{hostname || '—'}</span>
            </p>
          </div>
        </div>
        {/* The page buttons sit in the middle of the bar. */}
        <div className="topbar-menu">
          <nav className="page-nav" aria-label="Pages">
            <NavLink to={HOME_PATH} current={!onLogs} id="nav-home">
              Home
            </NavLink>
            <NavLink to={LOGS_PATH} current={onLogs} id="nav-logs">
              Logs
            </NavLink>
          </nav>
          <button
            type="button"
            id="open-settings"
            className="btn-mini"
            aria-haspopup="dialog"
            onClick={() => setSettingsOpen(true)}
          >
            Settings
          </button>
          <form method="post" action="/logout" className="logout-form">
            <button type="submit" className="btn-mini">
              Log out
            </button>
          </form>
        </div>
        {/* The run status (Idle / Running / ...) stays at the right edge. */}
        <div className="topbar-actions">
          <span id="pill" className={'pill ' + pill.state} title={pill.text}>
            {pill.text}
          </span>
        </div>
      </header>

      <main className="home" hidden={onLogs}>
        <section className="card booking-card" aria-labelledby="booking-title">
          <div className="card-head">
            <h2 className="card-title" id="booking-title">
              New booking
            </h2>
          </div>
          <ConfigurationPanel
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
            showUpi={showUpi}
            upiStatus={upiStatus}
            onCopyUpi={copyUpi}
            pilgrims={pilgrims}
            pilgrimsEmpty={pilgrimsEmpty}
            pilgrimsHidden={hidePilgrims}
            running={running}
            saving={saving}
            onSave={saveConfig}
            onStop={stop}
            onStart={start}
            onLoadPilgrims={handleLoadPilgrims}
            onClearPilgrims={handleClearPilgrims}
            onLock={handleLock}
            locked={!!username && lockedUsername === username}
            lockDisabled={lockDisabled}
            onRelease={handleRelease}
            releaseDisabled={releaseDisabled}
            usernameStatus={usernameStatus}
            startDisabled={startDisabled}
            startTitle={startTitle}
            ttdSession={ttdSession}
            sessionMsg={sessionMsg}
            loginBusy={loginBusy}
            loginDisabled={running || loginBusy || !username || sessionMatches}
            logoutDisabled={running || loginBusy || !ttdSession.loggedIn}
            sessionMatches={sessionMatches}
            onTtdLogin={handleTtdLogin}
            onTtdLogout={handleTtdLogout}
          />
        </section>

        <RunStatus run={run} status={status} />

        <RunResult run={run} note={runNote} />
      </main>

      {/* Logs is its own page; it loads fresh each time it is opened. */}
      {onLogs ? <LogsPage running={running} /> : null}

      {/* Settings stay mounted (just hidden) so their values are always
          available to the rest of the page. */}
      <Modal open={settingsOpen} title="Settings" onClose={closeSettings} keepMounted>
        <SettingsPanel
          hidden={!settingsOpen}
          showAadhaar={showAadhaar}
          onShowAadhaarChange={handleShowAadhaarChange}
          showUpi={draftFlags.show_upi}
          onShowUpiChange={handleShowUpiChange}
          quotaRefresh={draftFlags.quota_refresh}
          continueParallel={draftFlags.continue_parallel}
          onContinueParallelChange={handleContinueParallelChange}
          onQuotaRefreshChange={handleQuotaRefreshChange}
          hidePilgrims={draftFlags.hide_pilgrims}
          onHidePilgrimsChange={handleHidePilgrimsChange}
          supportsRetryCount={supportsRetryCount}
          retryCount={retryCount}
          onRetryCountChange={handleRetryCountChange}
          supportsContinueLead={supportsContinueLead}
          continueLead={continueLead}
          onContinueLeadChange={handleContinueLeadChange}
          quotaRefreshSeconds={quotaRefreshSeconds}
          onQuotaRefreshSecondsChange={handleQuotaRefreshSecondsChange}
          theme={theme}
          onThemeChange={handleThemeChange}
          hasWallpaper={hasWallpaper}
          onWallpaperChoose={handleWallpaperChoose}
          onWallpaperClear={handleWallpaperClear}
          onSave={saveApp}
          onKill={stop}
          onClearAttempt={clearAttempt}
          running={running}
        />
      </Modal>
    </>
  );
}
