import React, { useRef, useState } from 'react';
import { continueSchedule, formatOffset, PARALLEL_EARLY_MS } from '../format.js';

// Settings panel mirroring #tab-settings in index.html: the Show Aadhaar / ID
// proof flag (default checked), the retry-times and continue-lead inputs (shown
// only when the config supports them, prefilled from /api/config), the theme
// select, and the Settings-tab Save button. There is intentionally NO NTP
// control.
export const DEFAULT_SLOT_NAME = '04:00 PM';

// Reporting-time choices for the Slot name dropdown. "Auto" (empty value) reads
// the slot from the website; a fixed time skips that read at release time.
export const SLOT_NAMES = [
  { value: '', label: 'Auto' },
  { value: '04:00 PM', label: '04:00 PM' },
  { value: '02:00 PM', label: '02:00 PM' },
  { value: '02:30 PM', label: '02:30 PM' },
  { value: '03:00 PM', label: '03:00 PM' },
  { value: '03:30 PM', label: '03:30 PM' },
];
export default function SettingsPanel({
  hidden,
  showAadhaar,
  onShowAadhaarChange,
  showUpi,
  onShowUpiChange,
  hidePilgrims,
  onHidePilgrimsChange,
  quotaRefresh,
  onQuotaRefreshChange,
  continueParallel,
  onContinueParallelChange,
  supportsRetryCount,
  retryCount,
  onRetryCountChange,
  supportsContinueLead,
  continueLead,
  onContinueLeadChange,
  quotaRefreshSeconds,
  onQuotaRefreshSecondsChange,
  slotName,
  onSlotNameChange,
  theme,
  onThemeChange,
  hasWallpaper = false,
  onWallpaperChoose,
  onWallpaperClear,
  onSave,
  onKill,
  onClearAttempt,
  running,
}) {
  const schedule =
    supportsRetryCount && supportsContinueLead ? continueSchedule(retryCount, continueLead) : null;
  // "Clear previous attempt": asks first, then shows the result beside the button.
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [attemptMsg, setAttemptMsg] = useState(null); // { text, error }
  // Liquid Glass wallpaper: a hidden file picker opened by "Choose image".
  const wallpaperInput = useRef(null);
  const [wallpaperBusy, setWallpaperBusy] = useState(false);
  const [wallpaperMsg, setWallpaperMsg] = useState(null); // { text, error }
  async function chooseWallpaper(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = ''; // so the same file can be picked again
    if (!file) return;
    setWallpaperBusy(true);
    try {
      setWallpaperMsg(await onWallpaperChoose(file));
    } catch {
      setWallpaperMsg({ text: 'Could not set the wallpaper.', error: true });
    } finally {
      setWallpaperBusy(false);
    }
  }
  async function clearAttempt() {
    setBusy(true);
    try {
      setAttemptMsg(await onClearAttempt());
    } catch {
      setAttemptMsg({ text: 'Could not clear the previous attempt.', error: true });
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }
  return (
    <div
      className={'tab-panel' + (hidden ? '' : ' active')}
      id="tab-settings"
      role="tabpanel"
      aria-labelledby="tabbtn-settings"
      hidden={hidden}
    >
      <div className="field">
        <span className="group-label">Flags</span>
        {/* Both flags on one row. They are plain <div>s, not <label>s, so only
            the checkbox itself toggles them (clicking the text does nothing). */}
        <div className="flag-row">
          <div className="flag">
            <input
              type="checkbox"
              id="show_aadhaar"
              aria-label="Show Aadhaar"
              checked={showAadhaar}
              onChange={(e) => onShowAadhaarChange(e.target.checked)}
            />
            <span className="flag-text">Show Aadhaar</span>
          </div>
          <div className="flag">
            <input
              type="checkbox"
              id="show_upi"
              aria-label="Show UPI ID"
              checked={!!showUpi}
              onChange={(e) => onShowUpiChange(e.target.checked)}
            />
            <span className="flag-text">Show UPI ID</span>
          </div>
          <div className="flag">
            <input
              type="checkbox"
              id="show_pilgrims"
              aria-label="Show Pilgrims"
              checked={!hidePilgrims}
              onChange={(e) => onHidePilgrimsChange(!e.target.checked)}
            />
            <span className="flag-text">Show Pilgrims</span>
          </div>
          <div className="flag">
            <input
              type="checkbox"
              id="quota_refresh"
              aria-label="Quota Refresh"
              checked={quotaRefresh !== false}
              onChange={(e) => onQuotaRefreshChange(e.target.checked)}
            />
            <span className="flag-text">Quota Refresh</span>
          </div>
          <div className="flag">
            <input
              type="checkbox"
              id="continue_parallel"
              aria-label="Parallel Continue"
              checked={false}
              disabled
              readOnly
              title="Parallel Continue is disabled (always runs sequentially)"
            />
            <span className="flag-text">Parallel Continue</span>
          </div>
        </div>
      </div>

      <div className="field-row">
        <div className="field" id="retry-count-group" hidden={!supportsRetryCount}>
          <label htmlFor="retry-count">Retry</label>
          <input
            type="number"
            id="retry-count"
            min="1"
            max="100"
            step="1"
            value={retryCount}
            onChange={(e) => onRetryCountChange(e.target.value)}
          />
        </div>

        <div className="field" id="continue-lead-group" hidden={!supportsContinueLead}>
          <label htmlFor="continue-lead">Continue (ms)</label>
          <input
            type="number"
            id="continue-lead"
            min="0"
            max="10000"
            step="50"
            value={continueLead}
            onChange={(e) => onContinueLeadChange(e.target.value)}
          />
        </div>

        <div className="field" id="quota-refresh-group" hidden={!supportsContinueLead}>
          <label htmlFor="quota-refresh-seconds">Quota (s)</label>
          <input
            type="number"
            id="quota-refresh-seconds"
            min="1"
            max="600"
            step="1"
            disabled={quotaRefresh === false}
            value={quotaRefreshSeconds}
            onChange={(e) => onQuotaRefreshSecondsChange(e.target.value)}
          />
        </div>

        <div className="field" id="slot-name-group" hidden={!supportsContinueLead}>
          <label htmlFor="slot-name">Slot name</label>
          <select
            id="slot-name"
            value={slotName || ''}
            onChange={(e) => onSlotNameChange(e.target.value)}
          >
            {SLOT_NAMES.map((o) => (
              <option key={o.label} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field theme-field">
          <label htmlFor="theme-select">Theme</label>
          <select
            id="theme-select"
            aria-label="Theme"
            value={theme}
            onChange={(e) => onThemeChange(e.target.value)}
          >
            <option value="dark">Dark</option>
            <option value="light">Light</option>
            <option value="liquid">Liquid Glass</option>
          </select>
        </div>
      </div>

      {theme === 'liquid' && onWallpaperChoose ? (
        <div className="field" id="wallpaper-field">
          <span className="group-label">Wallpaper</span>
          <div className="wallpaper-row">
            <input
              ref={wallpaperInput}
              id="wallpaper-file"
              type="file"
              accept="image/*"
              hidden
              onChange={chooseWallpaper}
            />
            <button
              type="button"
              className="btn-mini"
              id="wallpaper-choose"
              disabled={wallpaperBusy}
              onClick={() => wallpaperInput.current && wallpaperInput.current.click()}
            >
              {wallpaperBusy ? 'Loading…' : 'Choose image'}
            </button>
            <button
              type="button"
              className="btn-mini"
              id="wallpaper-default"
              disabled={wallpaperBusy || !hasWallpaper}
              onClick={() => setWallpaperMsg(onWallpaperClear())}
            >
              Default
            </button>
            <span
              className={'hint' + (wallpaperMsg && wallpaperMsg.error ? ' error' : '')}
              id="wallpaper-status"
              aria-live="polite"
            >
              {wallpaperMsg
                ? wallpaperMsg.text
                : hasWallpaper
                ? 'Your image is the Liquid Glass background (this browser only).'
                : 'Pick a picture from your computer to use as the Liquid Glass background.'}
            </span>
          </div>
        </div>
      ) : null}

      {schedule ? (
        <div className="field" id="continue-schedule">
          <span className="group-label">Continue schedule</span>
          {continueParallel === true ? (
            <>
              <span className="hint" id="continue-schedule-text">
                {schedule.count === 1
                  ? `1 request at ${formatOffset(schedule.offsets[0])}.`
                  : `${schedule.count} requests all at once, at ${formatOffset(schedule.offsets[0])}. ` +
                    'The first success wins and the rest are cancelled.'}
              </span>
              {schedule.count > 1 && schedule.offsets[0] < -PARALLEL_EARLY_MS ? (
                <span className="hint" id="continue-parallel-warning">
                  The burst goes out {Math.abs(schedule.offsets[0])} ms before the release. In earlier
                  runs TTD answered &quot;not open yet&quot; to requests sent about 2.5 s early, but
                  served ones sent about 1.5 to 2 s early. Use {PARALLEL_EARLY_MS} ms or less.
                </span>
              ) : null}
              <span className="hint">
                Sent once, with no second round, so Retry times is the most requests a run sends.
              </span>
            </>
          ) : (
            <>
              <span className="hint">
                {schedule.count === 1
                  ? `1 attempt at ${formatOffset(schedule.offsets[0])}.`
                  : schedule.gapMs === 0
                    ? `${schedule.count} attempts, back to back from the release time.`
                    : `${schedule.count} attempts, one every ${Math.round(schedule.gapMs)} ms, ` +
                      `from ${formatOffset(schedule.offsets[0])} to the release time.`}
              </span>
              <ol className="schedule-list">
                {schedule.offsets.map((ms, i) => (
                  <li key={i}>
                    <span className="schedule-n">#{i + 1}</span> {formatOffset(ms)}
                  </li>
                ))}
              </ol>
              <span className="hint">
                Times are relative to TTD&apos;s release time. A slow reply or a &quot;Too many hits&quot;
                pause pushes later attempts back; they are never sent in parallel.
              </span>
            </>
          )}
        </div>
      ) : null}

      <div className="actions">
        <button
          id="save-app-settings"
          type="button"
          className="btn btn-ghost btn-compact"
          onClick={onSave}
        >
          Save
        </button>
        <button
          id="kill-process"
          type="button"
          className="btn btn-ghost btn-compact"
          onClick={onKill}
          disabled={!running}
          title={
            running
              ? 'Force-stop the booking process that is currently running'
              : 'No run is in progress'
          }
        >
          Kill Process
        </button>
        {asking ? (
          <span className="clear-confirm" role="group" aria-label="Clear previous attempt">
            <span className="clear-confirm-text">Clear the previous attempt?</span>
            <button
              id="confirm-clear-attempt"
              type="button"
              className="btn-mini btn-danger"
              disabled={busy}
              onClick={clearAttempt}
            >
              Clear
            </button>
            <button type="button" className="btn-mini" disabled={busy} onClick={() => setAsking(false)}>
              Cancel
            </button>
          </span>
        ) : (
          <button
            id="clear-attempt"
            type="button"
            className="btn btn-ghost btn-compact"
            disabled={running}
            title={
              running
                ? 'Not available while a run is in progress'
                : 'Remove the previous attempt files so a new attempt is not blocked (they are kept in Srivani logs)'
            }
            onClick={() => {
              setAttemptMsg(null);
              setAsking(true);
            }}
          >
            Clear previous attempt
          </button>
        )}
      </div>
      {attemptMsg ? (
        <p
          id="attempt-status"
          className={'status' + (attemptMsg.error ? ' error' : '')}
          role="status"
        >
          {attemptMsg.text}
        </p>
      ) : null}
    </div>
  );
}
