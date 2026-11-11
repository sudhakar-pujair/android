import React from 'react';
import { formatSize, formatWhen, startedAtFromName } from '../format.js';

// A panel in the same style as Recent runs, listing the saved log files of one
// kind (debug logs, payment records) newest first. "View log" opens the file
// in a popup. Each row is the file name with its time and size under it, so
// the panels stay readable when they sit side by side.
export default function LogFilesPanel({
  id,
  title,
  files,
  loading,
  error,
  onRefresh,
  onViewLog,
  emptyText,
}) {
  const titleId = `${id}-title`;
  return (
    <section className="card runs-card" id={id} aria-labelledby={titleId}>
      <div className="card-head">
        <h2 className="card-title" id={titleId}>
          {title}
        </h2>
        <span className="spacer" />
        <button type="button" className="btn-mini" onClick={onRefresh} disabled={loading}>
          Refresh
        </button>
      </div>

      {files.length === 0 ? (
        <p className="run-empty">{error || (loading ? 'Loading…' : emptyText)}</p>
      ) : (
        <table className="runs-table">
          <thead>
            <tr>
              <th scope="col">File</th>
              <th scope="col">
                <span className="sr-only">Log</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {files.map((f) => (
              <tr key={f.name}>
                <td className="runs-account">
                  <div className="log-name">{f.name}</div>
                  <div className="log-meta">
                    {formatWhen(startedAtFromName(f.name) || f.mtimeMs)} · {formatSize(f.size)}
                  </div>
                </td>
                <td className="runs-action">
                  <button type="button" className="btn-mini" onClick={() => onViewLog(f.name)}>
                    View log
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
