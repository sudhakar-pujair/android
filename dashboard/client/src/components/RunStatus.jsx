import React from 'react';

// How each outcome is worded and coloured. `tone` picks the banner colours.
const OUTCOMES = {
  running: { badge: 'Running', tone: 'running' },
  success: { badge: 'Completed', tone: 'success' },
  failed: { badge: 'Not booked', tone: 'failed' },
  uncertain: { badge: 'Check TTD', tone: 'warn' },
  pending: { badge: 'Payment pending', tone: 'warn' },
  stopped: { badge: 'Stopped', tone: 'muted' },
  incomplete: { badge: 'Incomplete', tone: 'muted' },
};

const ICONS = { done: '✓', failed: '✕', skipped: '–', active: '●', pending: '' };

const STATUS_WORDS = {
  done: 'done',
  failed: 'failed',
  skipped: 'skipped',
  active: 'in progress',
  pending: 'waiting',
};

function formatClock(ms) {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function outcomeInfo(status) {
  return OUTCOMES[status] || { badge: '', tone: 'muted' };
}

// The run as a progress bar plus a plain-language result, in place of a
// terminal. `run` is the /api/run snapshot (null until the first load).
export default function RunStatus({ run, status, note }) {
  const result = run && run.result ? run.result : { status: 'idle' };
  const hasRun = !!(run && run.startedAt) || (run && result.status !== 'idle');
  const info = outcomeInfo(result.status);

  const q = run && run.quota ? run.quota : {};
  // Remaining Time as the TTD page shows it (N/A when the server gave no release time).
  const remaining = (run && (run.remaining || (run.running && run.countdown))) || 'N/A';
  // The quota snapshot, in the engine's own wording, goes on the header line
  // right after the bank.
  const haveQuota = q.available != null || !!q.releaseTime;
  const quotaFacts = [
    ['Quota Release Time', q.releaseTime],
    // Live while the engine counts down to the release; N/A otherwise.
    ['Remaining Time', haveQuota ? remaining : null],
    ['Available Quota (Current Day)', q.available],
    // The TTD page shows N/A until a reporting time is published.
    ['Reporting Time', haveQuota ? q.reporting || 'N/A' : null],
    ['Payment Pending', q.pending],
    ['Success', q.success],
  ]
    .filter(([, value]) => value != null && value !== '')
    .map(([label, value]) => (
      <span key={label}>
        {label}: <span className="quota-value">{value}</span>
      </span>
    ));
  // Header line: parts separated by "|". The quota values are red.
  const metaParts = [
    run && run.startedAt ? `Started ${formatClock(run.startedAt)}` : null,
    run && run.username,
    run && run.bank && run.bank.name,
    ...quotaFacts,
  ].filter(Boolean);
  const meta = metaParts.length
    ? metaParts.flatMap((part, i) => (i === 0 ? [part] : [' | ', part]))
    : null;
  const showBanner = hasRun && result.status !== 'running' && result.status !== 'idle';

  return (
    <section className="card run-card" id="run-status" aria-labelledby="run-title">
      <div className="card-head">
        <h2 className="card-title" id="run-title">
          Run status
        </h2>
        {meta ? <span className="card-meta">{meta}</span> : null}
        <span className="spacer" />
        {hasRun && info.badge ? <span className={'run-badge ' + info.tone}>{info.badge}</span> : null}
      </div>

      {/* Messages from the page (saved, finished, errors) live here, not under the form. */}
      <p id="status" className={'status' + (status && status.error ? ' error' : '')} aria-live="polite">
        {status ? status.msg : ''}
      </p>
      {note && !showBanner ? <p className="status">{note}</p> : null}
      {!hasRun ? (
        <p className="run-empty">
          No run yet. Set up a booking above and press Start. The steps appear here as the run goes.
        </p>
      ) : (
        <>
          <ol className="steps" aria-label="Booking progress">
            {run.steps.map((s) => (
              <li
                key={s.id}
                className={'step ' + s.status}
                aria-current={s.status === 'active' ? 'step' : undefined}
              >
                <span className="step-dot" aria-hidden="true">
                  {ICONS[s.status]}
                </span>
                <span className="step-label">
                  {s.label}
                  <span className="sr-only"> ({STATUS_WORDS[s.status]})</span>
                </span>
                <span className="step-detail">{s.detail}</span>
              </li>
            ))}
          </ol>

          {/* Big "Booking opens in" timer: hidden for now, because the header's
              Remaining Time and the Release step already show the countdown (and
              the header can show N/A like the TTD page). Un-comment to bring it back.
          {run.running && run.countdown ? (
            <div className="countdown" role="timer" aria-live="off">
              <div className="countdown-label">Booking opens in</div>
              <div className="countdown-time">{run.countdown}</div>
            </div>
          ) : null}
          */}


          {showBanner ? (
            <div
              className={'banner ' + info.tone}
              role={result.status === 'failed' || result.status === 'uncertain' ? 'alert' : 'status'}
            >
              <div className="banner-body">
                <div className="banner-title">{result.title}</div>
                {result.message ? <div className="banner-msg">{result.message}</div> : null}
                {note ? <div className="banner-msg banner-note">{note}</div> : null}
                {run.orderId ? <div className="banner-facts">Order ID: {run.orderId}</div> : null}
              </div>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
