import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import RunResult, { AUTO_CLOSE_MS } from '../src/components/RunResult.jsx';

const finished = (extra = {}) => ({
  startedAt: 1794600000000,
  result: { status: 'failed', title: 'Booking not completed', message: 'TTD says no.' },
  ...extra,
});

describe('RunResult notification', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('closes by itself after 30 seconds', () => {
    vi.useFakeTimers();
    render(<RunResult run={finished()} />);
    expect(AUTO_CLOSE_MS).toBe(30000);
    expect(document.getElementById('run-result')).not.toBeNull();
    act(() => vi.advanceTimersByTime(29900));
    expect(document.getElementById('run-result')).not.toBeNull(); // still there just before 30 s
    act(() => vi.advanceTimersByTime(200));
    expect(document.getElementById('run-result')).toBeNull();
  });

  it('can still be closed early with the x button', () => {
    render(<RunResult run={finished()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(document.getElementById('run-result')).toBeNull();
  });

  it('a newer run shows again and gets its own 30 seconds', () => {
    vi.useFakeTimers();
    const { rerender } = render(<RunResult run={finished()} />);
    act(() => vi.advanceTimersByTime(20000));
    rerender(<RunResult run={finished({ startedAt: 1794600999000 })} />);
    act(() => vi.advanceTimersByTime(20000)); // 40 s after the first, 20 s after the second
    expect(document.getElementById('run-result')).not.toBeNull();
    act(() => vi.advanceTimersByTime(10100));
    expect(document.getElementById('run-result')).toBeNull();
  });

  it('shows nothing while a run is going', () => {
    render(<RunResult run={{ startedAt: 1, result: { status: 'running' } }} />);
    expect(document.getElementById('run-result')).toBeNull();
  });
});
