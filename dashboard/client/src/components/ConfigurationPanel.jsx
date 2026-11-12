import React, { useState } from 'react';
import PilgrimList from './PilgrimList.jsx';
import { maskUpi } from '../format.js';

// The "New booking" form on the home page. One controls row holds the three
// dropdowns, Lock/Release (one toggle), Save, and Start/Stop (one toggle), all sitting on one
// baseline (they wrap onto a second row on a narrow screen). Messages, the UPI ID and the pilgrims follow underneath.
// All state is lifted into Dashboard; this component is the presentation +
// wiring layer. While a run is active the Sheet, Bank and Username dropdowns and
// Load / Clear are disabled, so the booking in progress can't be changed. Element ids are unchanged from the earlier layouts.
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
  showUpi,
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
  locked,
  lockDisabled,
  onRelease,
  releaseDisabled,
  usernameStatus,
  startDisabled,
  startTitle,
}) {
  // Hide/Show the pilgrims list (the count stays in the heading while hidden).
  const [pilgrimsShown, setPilgrimsShown] = useState(true);
  const pilgrimCount = Array.isArray(pilgrims) ? pilgrims.length : 0;

  return (
    <div id="tab-configuration" className="booking-form">
      <div className="booking-controls">
        <div className="field field-tab">
          <label htmlFor="tab">Sheet</label>
          <select
            id="tab"
            value={tab}
            disabled={running}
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

        <div className="field field-bank">
          <label htmlFor="gateway">Bank</label>
          <select
            id="gateway"
            value={gateway}
            disabled={running}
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
          <div className="field-head">
            <label htmlFor="username">Username</label>
            <span
              id="username-status"
              className={
                'inline-status ' +
                (usernameStatus && ['error', 'success', 'locked'].includes(usernameStatus.tone)
                  ? usernameStatus.tone
                  : 'info')
              }
              role="status"
              aria-live="polite"
              title={usernameStatus ? usernameStatus.msg : undefined}
            >
              {usernameStatus ? usernameStatus.msg : ''}
            </span>
          </div>
          <select
            id="username"
            value={username}
            disabled={running}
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
          {/* One toggle: Lock while this session holds no reservation for the
              selected username, Release once it does. */}
          {locked ? (
            <button
              id="release"
              type="button"
              className="btn-mini btn-toggle"
              disabled={releaseDisabled}
              onClick={onRelease}
            >
              Release
            </button>
          ) : (
            <button
              id="lock"
              type="button"
              className="btn-mini btn-toggle"
              disabled={lockDisabled}
              onClick={onLock}
            >
              Lock
            </button>
          )}
        </div>
        <div className="control-group run-actions">
          <button
            id="save-settings"
            type="button"
            className="btn btn-ghost"
            disabled={saving || running}
            title={saving ? 'Saving…' : ''}
            onClick={onSave}
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
          {/* One toggle: Start when idle, Stop while a run is active. */}
          {running ? (
            <button id="stop" type="button" className="btn btn-ghost btn-toggle" onClick={onStop}>
              Stop
            </button>
          ) : (
            <button
              id="start"
              type="button"
              className="btn btn-primary btn-start btn-toggle"
              disabled={startDisabled}
              title={startTitle}
              onClick={onStart}
            >
              Start
            </button>
          )}
        </div>
      </div>


      <div className="upi-line">
        <div className="upi-row">
          <span className="upi-label">UPI ID:</span>
          <span id="upi" className="upi-value">
            {(showUpi ? upi : maskUpi(upi)) || '-----'}
          </span>
          <button id="copy-upi" type="button" className="btn-mini" onClick={onCopyUpi}>
            Copy
          </button>
          {/* "UPI copied" etc. sits right beside the Copy button. */}
          <small className="hint upi-status" id="upi-status" role="status">
            {upiStatus}
          </small>
        </div>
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
            id="toggle-pilgrims"
            type="button"
            className="btn-mini"
            aria-expanded={pilgrimsShown}
            aria-controls="pilgrims-list"
            onClick={() => setPilgrimsShown((v) => !v)}
          >
            {pilgrimsShown ? 'Hide' : 'Show'}
          </button>
          <button
            id="load-pilgrims"
            type="button"
            className="btn-mini"
            disabled={running}
            title="Reload the pilgrims and the UPI ID for the selected sheet tab"
            onClick={onLoadPilgrims}
          >
            Load
          </button>
          <button
            id="clear-pilgrims"
            type="button"
            className="btn-mini"
            disabled={running}
            title="Clear the pilgrims list and the UPI ID"
            onClick={onClearPilgrims}
          >
            Clear
          </button>
        </div>
        <div id="pilgrims-list" hidden={!pilgrimsShown}>
          <PilgrimList pilgrims={pilgrims} emptyMessage={pilgrimsEmpty} />
        </div>
      </section>
    </div>
  );
}
