// localStorage persistence for the launcher form, reproducing the template's
// `bookingLauncherSettings` blob and its merge/read/apply rules.
//
// Rules (from server/templates/index.html):
//   - Persist ONLY Configuration fields (branch, gateway) on Config Save and
//     Settings fields (show_aadhaar, retry_count, continue_lead_ms) on
//     Settings Save.
//   - Sheet tab and username are NEVER persisted (always reset to placeholder).
//   - On load, restore the saved branch before loading its config, then apply
//     the saved gateway (only if still offered), show_aadhaar, retry, and lead
//     (lead/retry only when their groups are visible).
//   - Theme persists independently via the `loginTheme` key.
//   - Storage-unavailable (private mode) is handled gracefully: a save returns
//     false so the caller can show "Could not save (storage unavailable)."

const SETTINGS_KEY = 'bookingLauncherSettings';
const THEME_KEY = 'loginTheme';

// Read the stored settings blob, or null when absent/unreadable.
export function readSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || null;
  } catch {
    return null;
  }
}

// Merge `partial` into the stored blob (so saving one tab never drops the other
// tab's values) and write it back. Returns true on success, false when storage
// is unavailable.
export function mergeSettings(partial) {
  try {
    const current = readSettings() || {};
    const merged = Object.assign({}, current, partial);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
    return true;
  } catch {
    return false;
  }
}

// Save only the Configuration-tab fields (branch, bank). Returns false when
// storage is unavailable.
export function saveConfigSettings({ branch, gateway }) {
  return mergeSettings({ branch, gateway });
}

// Save only the Settings-tab fields (flags, retry times, continue lead). Theme
// persists independently. Returns false when storage is unavailable.
export function saveAppSettings({
  show_aadhaar,
  retry_count,
  continue_lead_ms,
  quota_refresh_seconds,
  show_upi,
  hide_pilgrims,
  quota_refresh,
  slot_name,
  continue_parallel,
}) {
  return mergeSettings({
    show_aadhaar,
    retry_count,
    continue_lead_ms,
    quota_refresh_seconds,
    show_upi,
    hide_pilgrims,
    quota_refresh,
    slot_name,
    continue_parallel,
  });
}

// Read the persisted theme ('dark' | 'light'), defaulting to 'light'.
export function readTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

// Persist the theme choice. Ignores storage errors (cosmetic only).
export function saveTheme(theme) {
  const t = theme === 'dark' ? 'dark' : 'light';
  try {
    localStorage.setItem(THEME_KEY, t);
  } catch {
    /* ignore */
  }
  return t;
}

// Apply the theme classes to document.body so the existing CSS applies.
export function applyThemeToBody(theme) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.body.classList.toggle('theme-light', t === 'light');
  document.body.classList.toggle('theme-dark', t === 'dark');
  return t;
}
