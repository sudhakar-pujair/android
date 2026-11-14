import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getJson } from '../api.js';
import { formatSize } from '../format.js';

// The contents of ONE log file, for the popup. The server masks secrets and
// returns at most the last 256 KB of a large file. The popup's Refresh button
// bumps `refreshToken`, which re-reads the file (handy for the log of a run that
// is still going). `onTextChange` reports the text on screen to the popup header,
// so its Copy button copies exactly what is shown (masked, and the end of a very
// large file).
export default function LogFileView({ kind, name, refreshToken = 0, onTextChange = null }) {
  const [state, setState] = useState({ loading: true, error: '', data: null });
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setState((s) => ({ ...s, loading: true, error: '' }));
    let next;
    try {
      const { ok, data } = await getJson('/api/logs/' + kind + '/' + encodeURIComponent(name));
      next =
        ok && data
          ? { loading: false, error: '', data }
          : { loading: false, error: (data && data.error) || 'Could not read that log.', data: null };
    } catch {
      next = { loading: false, error: 'Could not read that log.', data: null };
    }
    if (mine === seq.current) setState(next);
  }, [kind, name]);

  useEffect(() => {
    load();
    return () => {
      seq.current += 1; // ignore a response that arrives after the popup closes
    };
  }, [load, refreshToken]);

  const { loading, error, data } = state;
  const text = data ? data.text : '';
  // Tell the popup header what is on screen; clear it when the popup closes.
  useEffect(() => {
    if (onTextChange) onTextChange(text);
  }, [text, onTextChange]);
  useEffect(
    () => () => {
      if (onTextChange) onTextChange('');
    },
    [onTextChange]
  );
  const when = data && data.mtimeMs ? new Date(data.mtimeMs).toLocaleString() : '';

  return (
    <div className="log-file">
      <div className="log-file-head">
        <span className="log-meta" id="log-meta">
          {data ? `${formatSize(data.size)} · updated ${when}` : ''}
          {data && data.truncated ? ' · showing the end of the file' : ''}
        </span>
      </div>
      <pre className="log-view" tabIndex={0} aria-label={`Contents of ${name}`}>
        {text ? text : <span className="log-empty">{error || (loading ? 'Loading…' : 'This log is empty.')}</span>}
      </pre>
    </div>
  );
}
