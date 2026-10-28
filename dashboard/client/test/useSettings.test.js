import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mergeSettings,
  readSettings,
  saveAppSettings,
  saveConfigSettings,
} from '../src/hooks/useSettings.js';

describe('useSettings persistence', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('persists only Config fields on a Config save and merges Settings fields', () => {
    expect(saveConfigSettings({ branch: 'js', gateway: 'HDFC' })).toBe(true);
    let saved = readSettings();
    expect(saved).toEqual({ branch: 'js', gateway: 'HDFC' });

    // Settings save merges without dropping the Config fields.
    expect(
      saveAppSettings({ show_aadhaar: false, retry_count: '7', continue_lead_ms: '250' })
    ).toBe(true);
    saved = readSettings();
    expect(saved.branch).toBe('js');
    expect(saved.gateway).toBe('HDFC');
    expect(saved.show_aadhaar).toBe(false);
    expect(saved.retry_count).toBe('7');
    expect(saved.continue_lead_ms).toBe('250');
  });

  it('never persists sheet tab or username', () => {
    saveConfigSettings({ branch: 'js', gateway: 'UNION' });
    saveAppSettings({ show_aadhaar: true, retry_count: '10', continue_lead_ms: '100' });
    const saved = readSettings();
    expect('tab' in saved).toBe(false);
    expect('username' in saved).toBe(false);
  });

  it('restores saved values on read', () => {
    mergeSettings({ gateway: 'ICICI', show_aadhaar: false });
    const saved = readSettings();
    expect(saved.gateway).toBe('ICICI');
    expect(saved.show_aadhaar).toBe(false);
  });

  it('returns false when storage is unavailable', () => {
    const spy = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    expect(saveConfigSettings({ branch: 'js', gateway: 'HDFC' })).toBe(false);
    expect(saveAppSettings({ show_aadhaar: true, retry_count: '5', continue_lead_ms: '0' })).toBe(
      false
    );
    spy.mockRestore();
  });
});
