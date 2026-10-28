import React, { useEffect, useRef } from 'react';

// Live-output console mirroring index.html's output card: Copy / Clear mini
// buttons and a <pre id="log"> that tails /stream. The log text comes from the
// useEventStream hook (countdown collapse + end handling live there); this
// component renders it, keeps the view stuck to the bottom when the user is
// already there, and copies/clears on request.
export default function OutputConsole({ log, onClear, onStatus }) {
  const preRef = useRef(null);
  const stickRef = useRef(true);

  // Before each render-driven update, remember whether we were at the bottom.
  function atBottom() {
    const el = preRef.current;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  }

  // Record stick-to-bottom intent on scroll.
  function handleScroll() {
    stickRef.current = atBottom();
  }

  // After the log changes, auto-scroll to the bottom only if we were stuck.
  useEffect(() => {
    const el = preRef.current;
    if (el && stickRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [log]);

  async function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }

  async function handleCopy() {
    if (!log) {
      if (onStatus) onStatus('Nothing to copy.');
      return;
    }
    try {
      await copyText(log);
      if (onStatus) onStatus('Output copied to clipboard.');
    } catch (err) {
      if (onStatus) onStatus('Could not copy output: ' + err, true);
    }
  }

  return (
    <section className="output card">
      <div className="output-head">
        <h2 className="card-title">Live output</h2>
        <div className="output-actions">
          <button id="copy" type="button" className="btn-mini" onClick={handleCopy}>
            Copy
          </button>
          <button id="clear" type="button" className="btn-mini" onClick={onClear}>
            Clear
          </button>
        </div>
      </div>
      <pre id="log" ref={preRef} onScroll={handleScroll}>
        {log ? (
          log
        ) : (
          <span className="log-empty">Output will appear here once a run starts…</span>
        )}
      </pre>
    </section>
  );
}
