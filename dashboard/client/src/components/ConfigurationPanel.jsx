import React from 'react';
import PilgrimList from './PilgrimList.jsx';

// Configuration panel mirroring #tab-configuration in index.html:
// Branch / Sheet tab / Bank / Username selects, a read-only UPI display with a
// Copy button and status hint, the Save / Stop / Start actions, and the
// pilgrims list. All state is lifted into Dashboard; this component is the
// presentation + wiring layer.
export default function ConfigurationPanel({
  hidden,
  branch,
  tabs,
  tab,
  onTabChange,
  gateways,
  gateway,
  onGatewayChange,
  usernames,
  username,
  onUsernameChange,
  onUsernameFocus,
  bookedCounts,
  upi,
  upiStatus,
  onCopyUpi,
  pilgrims,
  pilgrimsEmpty,
  running,
  saving,
  onSave,
  onStop,
  onStart,
  onLoadPilgrims,
  onClearPilgrims,
  onLock,
  lockDisabled,
  onRelease,
  releaseDisabled,
  onBooked,
  bookedDisabled,
  usernameStatus,
  startDisabled,
  startTitle,
}) {
  return (
    <div
      className={'tab-panel' + (hidden ? '' : ' active')}
      id="tab-configuration"
      role="tabpanel"
      aria-labelledby="tabbtn-configuration"
      hidden={hidden}
    >
      <div className="field">
        <label htmlFor="branch">Branch</label>
        <select id="branch" value={branch} onChange={() => {}}>
          <option value="js">JS engine</option>
        </select>
      </div>

      <div className="field-row">
        <div className="field">
          <label htmlFor="tab">Sheet tab</label>
          <select
            id="tab"
            value={tab}
            onChange={(e) => onTabChange(e.target.value)}
          >
            <option value="" disabled>
              Select sheet
            </option>
            {tabs.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="gateway">Bank</label>
          <select
            id="gateway"
            value={gateway}
            onChange={(e) => onGatewayChange(e.target.value)}
          >
            {gateways.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="field">
        <div className="username-label-row">
          <label htmlFor="username">Username</label>
          <span
            id="username-status"
            className={
              'inline-status ' +
              (usernameStatus && usernameStatus.tone === 'error' ? 'error' : 'info')
            }
            role="status"
            aria-live="polite"
          >
            {usernameStatus ? usernameStatus.msg : ''}
          </span>
        </div>
        <div className="upi-row username-row">
          <select
            id="username"
            value={username}
            onChange={(e) => onUsernameChange(e.target.value)}
            onFocus={onUsernameFocus}
          >
            <option value="" disabled>
              Select username
            </option>
            {usernames.map((name) => (
              <option key={name} value={name}>
                {bookedCounts && bookedCounts[name]
                  ? `${name} (${bookedCounts[name]})`
                  : name}
              </option>
            ))}
          </select>
          <button
            id="lock"
            type="button"
            className="btn-mini"
            disabled={lockDisabled}
            onClick={onLock}
          >
            🔒 Lock
          </button>
          <button
            id="release"
            type="button"
            className="btn-mini"
            disabled={releaseDisabled}
            onClick={onRelease}
          >
            🔓 Release
          </button>
          <button
            id="booked"
            type="button"
            className="btn-mini btn-booked"
            disabled={bookedDisabled}
            title={bookedDisabled ? 'Select a username first' : 'Mark this username as Booked'}
            onClick={onBooked}
          >
            ✅ Booked
          </button>
        </div>
      </div>

      <div className="field">
        <label>UPI ID</label>
        <div className="upi-row">
          <span id="upi" className="upi-value">
            {upi || '-----'}
          </span>
          <button id="copy-upi" type="button" className="btn-mini" onClick={onCopyUpi}>
            Copy
          </button>
        </div>
        <small className="hint" id="upi-status">
          {upiStatus}
        </small>
      </div>

      <div className="actions">
        <button
          id="save-settings"
          type="button"
          className="btn btn-ghost"
          disabled={saving}
          title={saving ? 'Saving…' : ''}
          onClick={onSave}
        >
          {saving ? '… Saving' : '💾 Save'}
        </button>
        <button
          id="load-pilgrims"
          type="button"
          className="btn btn-ghost"
          title="Reload pilgrims for the selected sheet tab"
          onClick={onLoadPilgrims}
        >
          🔄 Load
        </button>
        <button
          id="clear-pilgrims"
          type="button"
          className="btn btn-ghost"
          title="Clear the pilgrims list"
          onClick={onClearPilgrims}
        >
          🧹 Clear
        </button>
      </div>

      <PilgrimList pilgrims={pilgrims} emptyMessage={pilgrimsEmpty} />

      <div className="actions">
        <button
          id="stop"
          type="button"
          className="btn btn-ghost"
          disabled={!running}
          onClick={onStop}
        >
          ■ Stop
        </button>
        <button
          id="start"
          type="button"
          className="btn btn-primary"
          disabled={startDisabled}
          title={startTitle}
          onClick={onStart}
        >
          ▶ Start
        </button>
      </div>
    </div>
  );
}
