import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { appendLine, isCountdown, useEventStream } from '../src/hooks/useEventStream.js';

// A controllable fake EventSource so tests can drive onmessage / the end event.
class FakeEventSource {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.listeners = {};
    this.closed = false;
    FakeEventSource.instances.push(this);
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
  close() {
    this.closed = true;
  }
  emitMessage(data) {
    if (this.onmessage) this.onmessage({ data });
  }
  emitEnd(data) {
    if (this.listeners.end) this.listeners.end({ data });
  }
  emitError() {
    if (this.onerror) this.onerror();
  }
}

// A tiny harness component exposing the hook's return value.
function Harness({ onReady, onEnd }) {
  const stream = useEventStream({ onEnd });
  React.useEffect(() => {
    onReady(stream);
  });
  return <pre>{stream.log}</pre>;
}

describe('appendLine / countdown collapse', () => {
  it('detects countdown ticks', () => {
    expect(isCountdown('Remaining Time 00:01:23 left')).toBe(true);
    expect(isCountdown('  Remaining Time 12:00:00')).toBe(true);
    expect(isCountdown('some other line')).toBe(false);
  });

  it('appends a normal line', () => {
    expect(appendLine('a\n', 'b')).toBe('a\nb\n');
  });

  it('overwrites the previous line when both are countdown ticks', () => {
    let text = appendLine('', 'Remaining Time 00:00:05');
    expect(text).toBe('Remaining Time 00:00:05\n');
    text = appendLine(text, 'Remaining Time 00:00:04');
    // Collapsed: only the latest tick remains.
    expect(text).toBe('Remaining Time 00:00:04\n');
  });

  it('does not overwrite a non-countdown previous line', () => {
    let text = appendLine('', 'hello');
    text = appendLine(text, 'Remaining Time 00:00:04');
    expect(text).toBe('hello\nRemaining Time 00:00:04\n');
  });
});

describe('useEventStream', () => {
  beforeEach(() => {
    FakeEventSource.instances = [];
    global.EventSource = FakeEventSource;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('appends messages with countdown collapse and handles the end event', async () => {
    let api = null;
    const onEnd = vi.fn();
    render(<Harness onReady={(s) => (api = s)} onEnd={onEnd} />);

    act(() => api.open());
    const es = FakeEventSource.instances[0];

    act(() => es.emitMessage('line one'));
    act(() => es.emitMessage('Remaining Time 00:00:05'));
    act(() => es.emitMessage('Remaining Time 00:00:04'));
    await waitFor(() => expect(api.log).toContain('line one'));
    // Only the latest countdown tick survives.
    expect(api.log).toContain('Remaining Time 00:00:04');
    expect(api.log).not.toContain('00:00:05');

    act(() => es.emitEnd('0'));
    await waitFor(() => expect(onEnd).toHaveBeenCalledWith(0));
    expect(api.log).toContain('[process exited with code 0]');
    expect(es.closed).toBe(true);
  });

  it('surfaces reconnecting on error without closing the source', async () => {
    let api = null;
    render(<Harness onReady={(s) => (api = s)} />);
    act(() => api.open());
    const es = FakeEventSource.instances[0];

    act(() => es.emitError());
    await waitFor(() => expect(api.reconnecting).toBe(true));
    expect(es.closed).toBe(false);
  });
});
