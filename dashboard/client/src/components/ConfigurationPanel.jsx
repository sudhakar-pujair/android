import React from 'react';
import PilgrimList from './PilgrimList.jsx';

// The "New booking" form on the home page. One controls row holds the three
// dropdowns, Lock / Release, and Save / Stop / Start booking, all the same
// height and sitting on one baseline (they wrap onto a second row on a narrow
// screen). Messages, the UPI ID and the pilgrims follow underneath.
// All state is lifted into Dashboard; this component is the presentation +
// wiring layer. Element ids are unchanged from the earlier layouts.
export default function ConfigurationPanel({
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
  usernameStatus,
  startDisabled,
  startTitle,
  status,
}) {
  const pilgrimCount = Array.isArray(pilgrims) ? pilgrims.length : 0;

  return (
    <div id="tab-configuration" className="booking-form">
      <div className="booking-controls">
        <div className="field field-tab">
          <label htmlFor="tab">Sheet tab</label>
          <select id="tab" value={tab} onChange={(e) => onTabChange(e.target.value)}>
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

        <div className="field field-bank">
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

        <div className="field field-username">
          <label htmlFor="username">Username</label>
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
        </div>

        <div className="control-group account-actions">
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
        </div>

        <div className="control-group run-actions">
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
            className="btn btn-primary btn-start"
            disabled={startDisabled}
            title={startTitle}
            onClick={onStart}
          >
            ▶ Start booking
          </button>
        </div>
      </div>

      <div className="booking-messages">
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
        <p id="status" className={'status' + (status && status.error ? ' error' : '')}>
          {status ? status.msg : ''}
        </p>
      </div>

      <div className="upi-line">
        <div className="upi-row">
          <span className="upi-label">UPI ID:</span>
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

      <section className="pilgrims-box" aria-labelledby="pilgrims-title">
        <div className="pilgrims-head">
          <h3 className="group-title" id="pilgrims-title">
            Pilgrims
            <span className="pilgrim-count" id="pilgrim-count">
              {pilgrimCount > 0 ? ` (${pilgrimCount})` : ''}
            </span>
          </h3>
          <span className="spacer" />
          <button
            id="load-pilgrims"
            type="button"
            className="btn-mini"
            title="Reload the pilgrims and the UPI ID for the selected sheet tab"
            onClick={onLoadPilgrims}
          >
            🔄 Load
          </button>
          <button
            id="clear-pilgrims"
            type="button"
            className="btn-mini"
            title="Clear the pilgrims list and the UPI ID"
            onClick={onClearPilgrims}
          >
            🧹 Clear
          </button>
        </div>
        <PilgrimList pilgrims={pilgrims} emptyMessage={pilgrimsEmpty} />
      </section>
    </div>
  );
}
