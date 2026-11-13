import React, { useState } from 'react';
import { outcomeInfo } from './RunStatus.jsx';

// The outcome of a finished run as a macOS-style notification card that slides
// in at the top right (title, TTD message, end-of-run note, order id). It
// stays until it is closed with the x button. Renders nothing until
// a run has ended.
export default function RunResult({ run, note }) {
  const result = run && run.result ? run.result : { status: 'idle' };
  const finished = !!run && result.status !== 'idle' && result.status !== 'running';
  // One notification per finished run: a new run or a new outcome shows it again.
  const key = finished ? [run.startedAt, result.status, result.title, result.message].join('|') : '';
  const [dismissed, setDismissed] = useState('');

  if (!finished || dismissed === key) return null;
  const info = outcomeInfo(result.status);

  return (
    <div
      className={'toast ' + info.tone}
      id="run-result"
      role={result.status === 'failed' || result.status === 'uncertain' ? 'alert' : 'status'}
    >
      <div className="toast-icon" aria-hidden="true">
        {result.status === 'success' ? '✓' : result.status === 'failed' ? '✕' : '!'}
      </div>
      <div className="toast-body">
        <div className="toast-title">{result.title}</div>
        {result.message ? <div className="toast-line">{result.message}</div> : null}
        {note ? <div className="toast-line">{note}</div> : null}
        {run.orderId ? <div className="toast-line">Order ID: {run.orderId}</div> : null}
      </div>
      <button type="button" className="toast-close" aria-label="Dismiss notification" onClick={() => setDismissed(key)}>
        ×
      </button>
    </div>
  );
}
