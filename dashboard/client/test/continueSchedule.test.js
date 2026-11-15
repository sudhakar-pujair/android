import { describe, it, expect } from 'vitest';
import { continueSchedule, formatOffset } from '../src/format.js';

describe('continueSchedule', () => {
  it('16 attempts over 1000 ms: one every ~67 ms, last at release', () => {
    const s = continueSchedule('16', '1000');
    expect(s.count).toBe(16);
    expect(Math.round(s.gapMs)).toBe(67);
    expect(s.offsets[0]).toBe(-1000);
    expect(s.offsets[1]).toBe(-933);
    expect(s.offsets[15]).toBe(0);
  });
  it('16 attempts over 3000 ms: one every 200 ms', () => {
    const s = continueSchedule(16, 3000);
    expect(s.gapMs).toBe(200);
    expect(s.offsets.slice(0, 3)).toEqual([-3000, -2800, -2600]);
  });
  it('single attempt fires at the lead', () => {
    expect(continueSchedule(1, 500).offsets).toEqual([-500]);
  });
  it('invalid values give null', () => {
    expect(continueSchedule('', 1000)).toBeNull();
    expect(continueSchedule(0, 1000)).toBeNull();
    expect(continueSchedule(16, -1)).toBeNull();
  });
  it('formats offsets', () => {
    expect(formatOffset(-1000)).toBe('\u22121000 ms');
    expect(formatOffset(0)).toBe('0 ms (release)');
  });
});
