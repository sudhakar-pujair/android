import { useCallback, useEffect, useRef, useState } from 'react';

// A "Remaining Time HH:MM:SS ..." countdown tick (the booking script emits one
// per second). The leading whitespace matches the script's indent.
export function isCountdown(line) {
  return /^\s*Remaining Time \d{2}:\d{2}:\d{2}\b/.test(line);
}

// True when the last line currently in `text` is a countdown tick, so the next
// countdown tick can overwrite it rather than append.
function lastLineIsCountdown(text) {
  if (!text.endsWith('\n')) return false;
  const trimmed = text.slice(0, -1);
  const cut = trimmed.lastIndexOf('\n');
  const last = cut === -1 ? trimmed : trimmed.slice(cut + 1);
  return isCountdown(last);
}

// Append `line` to the existing `text`, collapsing the per-second "Remaining
// Time" countdown into a single line that updates in place: if both this line
// and the previous one are countdown ticks, overwrite the previous line.
export function appendLine(text, line) {
  if (isCountdown(line) && lastLineIsCountdown(text)) {
    const trimmed = text.slice(0, -1);
    const cut = trimmed.lastIndexOf('\n');
    return trimmed.slice(0, cut + 1) + line + '\n';
  }
  return text + line + '\n';
}

// Wrap an EventSource on /stream. Exposes the accumulated log text, a status
// string ('' | 'reconnecting' | 'ended'), the final exit code (or null), and
// controls to open/close/clear. onEnd(code) is called when the run finishes.
//
// Reconnect behavior mirrors the template: onerror surfaces a reconnect notice
// WITHOUT closing the source, so the browser auto-reconnects and resumes via
// Last-Event-ID. The source is closed on unmount and on the `end` event.
export function useEventStream({ onEnd } = {}) {
  const [log, setLog] = useState('');
  const [reconnecting, setReconnecting] = useState(false);
  const sourceRef = useRef(null);
  const onEndRef = useRef(onEnd);
  onEndRef.current = onEnd;

  const closeSource = useCallback(() => {
    if (sourceRef.current) {
      sourceRef.current.close();
      sourceRef.current = null;
    }
  }, []);

  const clear = useCallback(() => setLog(''), []);

  const open = useCallback(() => {
    closeSource();
    setLog('');
    setReconnecting(false);
    const source = new EventSource('/stream');
    sourceRef.current = source;

    source.onmessage = (event) => {
      setReconnecting(false);
      setLog((prev) => appendLine(prev, event.data));
    };

    source.addEventListener('end', (event) => {
      setLog((prev) => prev + '\n[process exited with code ' + event.data + ']\n');
      const code = Number.parseInt(event.data, 10);
      if (onEndRef.current) onEndRef.current(code);
      closeSource();
    });

    source.onerror = () => {
      // Let EventSource auto-reconnect (it resends Last-Event-ID). Do NOT close
      // the source here, or buffered lines after reconnect would be lost.
      setReconnecting(true);
    };
  }, [closeSource]);

  // Close the source when the component unmounts.
  useEffect(() => closeSource, [closeSource]);

  return { log, reconnecting, open, close: closeSource, clear, setLog };
}
