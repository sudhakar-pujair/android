import React from 'react';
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
  pilgrimsHidden,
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
  // TTD pre-login: saved session metadata and its Login / Logout handlers.
  ttdSession = { loggedIn: false, username: '', userId: '' },
  sessionMsg = { msg: '', error: false },
  loginBusy = false,
  loginDisabled = false,
  logoutDisabled = true,
  sessionMatches = false,
  onTtdLogin,
  onTtdLogout,
}) {
  // The pilgrims list is hidden by the Settings checkbox "Hide pilgrims details"
  // (the count stays in the heading while hidden).
  const pilgrimsShown = !pilgrimsHidden;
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
              className="btn btn-ghost btn-toggle"
              disabled={releaseDisabled}
              onClick={onRelease}
            >
              Release
            </button>
          ) : (
            <button
              id="lock"
              type="button"
              className="btn btn-ghost btn-toggle"
              disabled={lockDisabled}
              onClick={onLock}
            >
              Lock
            </button>
          )}
          {/* One toggle: Login while there is no saved TTD session for the
              selected username, Logout once there is. */}
          <button
            id="ttd-session-toggle"
            type="button"
            className="btn btn-ghost btn-toggle"
            disabled={sessionMatches ? logoutDisabled : loginDisabled}
            title={
              sessionMatches
                ? 'Clear the saved TTD session'
                : 'Log in to TTD for the selected username'
            }
            onClick={sessionMatches ? onTtdLogout : onTtdLogin}
          >
            {loginBusy
              ? sessionMatches
                ? 'Logging out…'
                : 'Logging in…'
              : sessionMatches
                ? 'Logout'
                : 'Login'}
          </button>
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


      <div className="session-line">
        <span
          id="ttd-session-status"
          className={'inline-status ' + (sessionMsg.error ? 'error' : 'info')}
          role="status"
          aria-live="polite"
        >
          {loginBusy
            ? sessionMatches
              ? 'Logging out of TTD…'
              : 'Logging in to TTD…'
            : sessionMsg.msg ||
              (ttdSession.loggedIn
                ? `Logged in as ${ttdSession.username}${ttdSession.userId ? ` (userId ${ttdSession.userId})` : ''}`
                : 'Not logged in to TTD')}
        </span>
        {!loginBusy && ttdSession.loggedIn && !sessionMatches ? (
          <button
            id="ttd-session-clear"
            type="button"
            className="btn-mini"
            disabled={logoutDisabled}
            title="Clear the saved TTD session"
            onClick={onTtdLogout}
          >
            Clear TTD session
          </button>
        ) : null}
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
          {/* Load / Clear sit right beside the Pilgrims title. */}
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
