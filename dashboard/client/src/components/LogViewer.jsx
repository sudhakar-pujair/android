import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getJson } from '../api.js';

// Read-only log viewer. Shown in the main (right-hand) card while the Settings
// tab is open, in place of Live output. Three sources, all served by /api/logs
// (secrets are masked server-side):
//   booking  per-run booking transcript (logs/booking/run-<timestamp>.log)
//   debug    per-run network debug logs (logs/debug/run-<timestamp>.log)
//   payment  the srivani-payment record (live marker + archived copies)
const KINDS = [
  { value: 'booking', label: 'Booking logs', empty: 'No booking logs yet. They appear after a run.' },
  { value: 'debug', label: 'Debug logs', empty: 'No debug logs yet. They appear after a run.' },
  { value: 'payment', label: 'Payment log', empty: 'No payment record yet. It appears once a payment starts.' },
];

const EMPTY = { text: '', size: 0, truncated: false };

function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function formatWhen(ms) {
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return '';
  }
}

// Loads the file lists once on mount (the card only exists while Settings is
// showing) and again on Refresh.
export default function LogViewer() {
  const [kind, setKind] = useState('booking');
  const [lists, setLists] = useState({ booking: [], debug: [], payment: [] });
  const [file, setFile] = useState('');
  const [content, setContent] = useState(EMPTY);
  const [msg, setMsg] = useState('');
  const seq = useRef(0);

  const kindInfo = KINDS.find((k) => k.value === kind) || KINDS[0];

  const loadFileContent = useCallback(async (nextKind, name, mySeq) => {
    try {
      const r = await getJson('/api/logs/' + nextKind + '/' + encodeURIComponent(name));
      if (mySeq !== seq.current) return;
      if (!r.ok || !r.data) {
        setContent(EMPTY);
        setMsg((r.data && r.data.error) || 'Could not read that log.');
        return;
      }
      setContent(r.data);
      setMsg('');
    } catch {
      if (mySeq === seq.current) {
        setContent(EMPTY);
        setMsg('Could not read that log.');
      }
    }
  }, []);

  // Reload the file list and show `preferred` if it still exists in
  // `nextKind`, otherwise that kind's newest file.
  const load = useCallback(
    async (nextKind, preferred) => {
      const mySeq = ++seq.current;
      setMsg('Loading…');
      let res;
      try {
        res = await getJson('/api/logs');
      } catch {
        if (mySeq === seq.current) setMsg('Could not load the log list.');
        return;
      }
      if (mySeq !== seq.current) return;
      const { ok, data } = res;
      if (!ok || !data) {
        setMsg((data && data.error) || 'Could not load the log list.');
        return;
      }
      setLists({
        booking: data.booking || [],
        debug: data.debug || [],
        payment: data.payment || [],
      });
      const files = data[nextKind] || [];
      const name =
        preferred && files.some((f) => f.name === preferred)
          ? preferred
          : files[0]
            ? files[0].name
            : '';
      setFile(name);
      if (!name) {
        setContent(EMPTY);
        const info = KINDS.find((k) => k.value === nextKind);
        setMsg(info ? info.empty : '');
        return;
      }
      await loadFileContent(nextKind, name, mySeq);
    },
    [loadFileContent]
  );

  useEffect(() => {
    load('booking', '');
    // Invalidate any in-flight request if the card goes away (tab switch).
    return () => {
      seq.current += 1;
    };
  }, [load]);

  const handleKindChange = (e) => {
    const next = e.target.value;
    setKind(next);
    load(next, '');
  };

  const handleFileChange = (e) => {
    const name = e.target.value;
    setFile(name);
    const mySeq = ++seq.current;
    setMsg('Loading…');
    loadFileContent(kind, name, mySeq);
  };

  const files = lists[kind] || [];

  return (
    <section className="output card log-panel">
      <div className="output-head">
        <h2 className="card-title">Logs</h2>
        <div className="output-actions log-controls">
          <select id="log-kind" aria-label="Log type" value={kind} onChange={handleKindChange}>
            {KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
          <select
            id="log-file"
            aria-label="Log file"
            value={file}
            onChange={handleFileChange}
            disabled={files.length === 0}
          >
            {files.length === 0 && <option value="">No files</option>}
            {files.map((f) => (
              <option key={f.name} value={f.name}>
                {f.name}
              </option>
            ))}
          </select>
          <button
            id="log-refresh"
            type="button"
            className="btn-mini"
            title="Reload the file list and the selected log"
            onClick={() => load(kind, file)}
          >
            Refresh
          </button>
        </div>
      </div>
      {content.name ? (
        <small className="hint log-meta" id="log-meta">
          {formatSize(content.size)} · updated {formatWhen(content.mtimeMs)}
          {content.truncated ? ' · showing the end of the file' : ''}
        </small>
      ) : null}
      <pre id="log-text" className="log-view" tabIndex={0} aria-label={kindInfo.label}>
        {content.text ? (
          content.text
        ) : (
          <span className="log-empty">{msg || kindInfo.empty}</span>
        )}
      </pre>
      {content.text && msg ? <small className="hint log-meta">{msg}</small> : null}
    </section>
  );
}
