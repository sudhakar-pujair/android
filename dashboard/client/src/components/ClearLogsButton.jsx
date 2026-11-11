import React, { useState } from 'react';
import { deleteJson } from '../api.js';
// "Clear" for one kind of log (booking, debug, payment, ...), or kind="all"
// for every panel at once. Deleting is not
// undoable, so the first click only asks; "Delete" then removes every file of
// that kind on the server (DELETE /api/logs/:kind) and `onCleared` reloads
// the lists. Disabled while a run is active, because that run is still
// writing its logs, and when there is nothing to clear.
export default function ClearLogsButton({ kind, label, text = 'Clear', disabled, onCleared }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function confirm() {
    setBusy(true);
    setError('');
    try {
      const { ok, data } = await deleteJson(kind === 'all' ? '/api/logs' : `/api/logs/${kind}`);
      if (!ok || !data || data.ok === false) {
        setError((data && data.error) || 'Could not delete every file.');
      }
      setAsking(false);
      if (onCleared) await onCleared();
    } catch {
      setError('Could not clear the logs.');
      setAsking(false);
    } finally {
      setBusy(false);
    }
  }
  if (asking) {
    return (
      <span className="clear-confirm" role="group" aria-label={`Clear ${label}`}>
        <span className="clear-confirm-text">Delete all {label}?</span>
        <button type="button" className="btn-mini btn-danger" onClick={confirm} disabled={busy}>
          Delete
        </button>
        <button type="button" className="btn-mini" onClick={() => setAsking(false)} disabled={busy}>
          Cancel
        </button>
      </span>
    );
  }
  return (
    <>
      {error ? (
        <span className="clear-error" role="alert">
          {error}
        </span>
      ) : null}
      <button
        type="button"
        className="btn-mini"
        disabled={disabled}
        title={disabled ? 'Nothing to clear, or a run is in progress' : `Delete all ${label}`}
        onClick={() => {
          setError('');
          setAsking(true);
        }}
      >
        {text}
      </button>
    </>
  );
}
