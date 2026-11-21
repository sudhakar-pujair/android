import React, { useEffect, useState } from 'react';
import { outcomeInfo } from './RunStatus.jsx';

// The outcome of a finished run as a macOS-style notification card that slides
// in at the top right (title, TTD message, end-of-run note, order id). It
// closes by itself after 30 seconds, or earlier with the x button. Renders
// nothing until a run has ended.
export const AUTO_CLOSE_MS = 30000;
export default function RunResult({ run, note }) {
  const result = run && run.result ? run.result : { status: 'idle' };
  const finished = !!run && result.status !== 'idle' && result.status !== 'running';
  // One notification per finished run: a new run or a new outcome shows it again.
  const key = finished ? [run.startedAt, result.status, result.title, result.message].join('|') : '';
  const [dismissed, setDismissed] = useState('');
  const showing = finished && dismissed !== key;
  // Close by itself 30 s after it appears. A newer result restarts the clock.
  useEffect(() => {
    if (!showing) return undefined;
    const timer = setTimeout(() => setDismissed(key), AUTO_CLOSE_MS);
    return () => clearTimeout(timer);
  }, [showing, key]);

  if (!showing) return null;
  const info = outcomeInfo(result.status);
  // When TTD gave a reason, show it on its own line and keep the rest of the
  // message ("No payment was started.") as a quieter line below it.
  let reason = '';
  let detail = result.message || '';
  if (result.ttdMessage && detail.startsWith('TTD says: "' + result.ttdMessage + '"')) {
    reason = result.ttdMessage;
    detail = detail.slice(('TTD says: "' + result.ttdMessage + '"').length).replace(/^[.\s]+/, '');
  }

  return (
    <div
      className={'toast ' + info.tone}
      id="run-result"
      role={['failed', 'uncertain', 'paymentFailed'].includes(result.status) ? 'alert' : 'status'}
    >
      <div className="toast-icon" aria-hidden="true">
        {result.status === 'success' ? '✓' : '!'}
      </div>
      <div className="toast-body">
        <div className="toast-title">{result.title}</div>
        {reason ? <div className="toast-reason">{reason}</div> : null}
        {detail ? <div className="toast-line">{detail}</div> : null}
        {run.orderId ? <div className="toast-line">Order ID: {run.orderId}</div> : null}
        {note ? <div className="toast-note">{note}</div> : null}
      </div>
      <button type="button" className="toast-close" aria-label="Dismiss notification" onClick={() => setDismissed(key)}>
        ×
      </button>
    </div>
  );
}
