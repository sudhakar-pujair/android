import React, { useEffect, useRef, useState } from 'react';

// Put `text` on the clipboard. Uses the modern API where the page may (https or
// localhost); on a plain-http address, where browsers hide that API, it falls
// back to a hidden textarea and the old copy command.
async function writeClipboard(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  try {
    ta.select();
    if (!document.execCommand || !document.execCommand('copy')) {
      throw new Error('copy command refused');
    }
  } finally {
    document.body.removeChild(ta);
  }
}

const RESET_MS = 2000;

// A small "Copy" button. After a click it reads "Copied" (or "Copy failed") for
// two seconds, then goes back to "Copy". `disabled` is for "nothing to copy yet".
export default function CopyButton({ text, disabled = false, label = 'Copy' }) {
  const [state, setState] = useState('idle'); // 'idle' | 'copied' | 'failed'
  const timer = useRef(null);

  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    let next = 'copied';
    try {
      await writeClipboard(text);
    } catch {
      next = 'failed';
    }
    setState(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), RESET_MS);
  }

  return (
    <button
      type="button"
      className="btn-mini copy-btn"
      disabled={disabled || !text}
      onClick={copy}
      title={disabled || !text ? 'Nothing to copy yet' : 'Copy this log to the clipboard'}
    >
      {state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : label}
    </button>
  );
}
