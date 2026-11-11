import React from 'react';
import { outcomeInfo } from './RunStatus.jsx';
import { formatWhen } from '../format.js';

// Past runs, newest first. Each row's outcome is read from its saved booking
// log; "View log" opens that log.
export default function RecentRuns({ runs, loading, onRefresh, onViewLog }) {
  return (
    <section className="card runs-card" id="recent-runs" aria-labelledby="runs-title">
      <div className="card-head">
        <h2 className="card-title" id="runs-title">
          Recent runs
        </h2>
        <span className="spacer" />
        <button type="button" className="btn-mini" onClick={onRefresh} disabled={loading}>
          Refresh
        </button>
      </div>

      {runs.length === 0 ? (
        <p className="run-empty">
          {loading ? 'Loading…' : 'No runs yet. A log is saved for every run and listed here.'}
        </p>
      ) : (
        <table className="runs-table">
          <thead>
            <tr>
              <th scope="col">Run and result</th>
              <th scope="col">
                <span className="sr-only">Log</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => {
              const info = outcomeInfo(r.result.status);
              return (
                <tr key={r.name}>
                  <td className="runs-account">
                    <div className="log-name">{r.username || '—'}</div>
                    <div className="log-meta">
                      {formatWhen(r.startedAt)} · {r.bank || '—'}
                    </div>
                    <span className={'run-badge small ' + info.tone}>{r.result.title || info.badge}</span>
                  </td>
                  <td className="runs-action">
                    <button type="button" className="btn-mini" onClick={() => onViewLog(r.name)}>
                      View log
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
