import React from 'react';

// Settings panel mirroring #tab-settings in index.html: the Show Aadhaar / ID
// proof flag (default checked), the retry-times and continue-lead inputs (shown
// only when the config supports them, prefilled from /api/config), the theme
// select, and the Settings-tab Save button. There is intentionally NO NTP
// control.
export default function SettingsPanel({
  hidden,
  showAadhaar,
  onShowAadhaarChange,
  supportsRetryCount,
  retryCount,
  onRetryCountChange,
  supportsContinueLead,
  continueLead,
  onContinueLeadChange,
  theme,
  onThemeChange,
  onSave,
  onKill,
  running,
}) {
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
        <label className="check check-bare">
          <input
            type="checkbox"
            id="show_aadhaar"
            checked={showAadhaar}
            onChange={(e) => onShowAadhaarChange(e.target.checked)}
          />{' '}
          <span>Show Aadhaar / ID proof</span>
        </label>
      </div>

      <div className="field-row">
        <div className="field" id="retry-count-group" hidden={!supportsRetryCount}>
          <label htmlFor="retry-count">Retry times</label>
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
          </select>
        </div>
      </div>

      <div className="actions">
        <button
          id="save-app-settings"
          type="button"
          className="btn btn-ghost btn-compact"
          onClick={onSave}
        >
          💾 Save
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
          ✖ Kill Process
        </button>
      </div>
    </div>
  );
}
