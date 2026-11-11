import React from 'react';
import { formatSize, formatWhen, startedAtFromName } from '../format.js';

// A panel in the same style as Recent runs, listing the saved log files of one
// kind (debug logs, payment records) newest first. "View log" opens the file
// in a popup.
export default function LogFilesPanel({ id, title, files, loading, error, onRefresh, onViewLog, emptyText }) {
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
              <th scope="col">When</th>
              <th scope="col">File</th>
              <th scope="col">Size</th>
              <th scope="col">
                <span className="sr-only">Log</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {files.map((f) => (
              <tr key={f.name}>
                <td>{formatWhen(startedAtFromName(f.name) || f.mtimeMs)}</td>
                <td className="runs-account">{f.name}</td>
                <td>{formatSize(f.size)}</td>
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
