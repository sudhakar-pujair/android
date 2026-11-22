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

// The themes the dashboard offers. Dark is glassmorphism mixed with
// neumorphism (the .theme-glass layer on top of the .theme-dark rules).
// Liquid is Apple-style liquid glass (the .theme-liquid layer on top of the
// .theme-light rules).
export const THEMES = ['light', 'dark', 'liquid'];
// 'glass' was a separate theme for a while; it is now Dark.
const normalizeTheme = (theme) => (theme === 'glass' ? 'dark' : THEMES.includes(theme) ? theme : 'light');

// Read the persisted theme ('light' | 'dark' | 'liquid'), defaulting to 'light'.
export function readTheme() {
  try {
    return normalizeTheme(localStorage.getItem(THEME_KEY));
  } catch {
    return 'light';
  }
}

// Persist the theme choice. Ignores storage errors (cosmetic only).
export function saveTheme(theme) {
  const t = normalizeTheme(theme);
  try {
    localStorage.setItem(THEME_KEY, t);
  } catch {
    /* ignore */
  }
  return t;
}

// Apply the theme classes to document.body so the existing CSS applies.
// Dark sets both .theme-dark (the base dark rules: text, badges, banners,
// neumorphic shapes) and .theme-glass (the frosted glass layer on top).
// Liquid sets .theme-light (the base light rules) plus .theme-liquid (the
// liquid glass layer on top).
export function applyThemeToBody(theme) {
  const t = normalizeTheme(theme);
  document.body.classList.toggle('theme-light', t === 'light' || t === 'liquid');
  document.body.classList.toggle('theme-dark', t === 'dark');
  document.body.classList.toggle('theme-glass', t === 'dark');
  document.body.classList.toggle('theme-liquid', t === 'liquid');
  applyWallpaperToBody(t === 'liquid' ? readWallpaper() : null);
  return t;
}

// ---- Liquid Glass wallpaper ----
// A picture chosen by the user becomes the Liquid Glass background. It is
// kept in localStorage as a resized JPEG data URL (this browser only), so the
// login page shows it too.
const WALLPAPER_KEY = 'liquidWallpaper';
// Longest side of the stored picture: this screen's longest side in device
// pixels (so it stays sharp on Retina/4K screens), kept between 1920 and
// 3840 px so it is never blurry nor too big for localStorage (about 5 MB).
const WALLPAPER_MIN_SIDE = 1920;
const WALLPAPER_MAX_SIDE = 3840;
const WALLPAPER_QUALITY = 0.82;
export function wallpaperMaxSide() {
  try {
    const s = window.screen || {};
    const px = Math.max(s.width || 0, s.height || 0) * (window.devicePixelRatio || 1);
    return Math.round(Math.min(WALLPAPER_MAX_SIDE, Math.max(WALLPAPER_MIN_SIDE, px || 0)));
  } catch {
    return 2560;
  }
}
// The largest file accepted before resizing.
export const WALLPAPER_MAX_FILE_BYTES = 25 * 1024 * 1024;
// Only image data URLs produced by resizeWallpaper are ever applied.
const isWallpaperDataUrl = (v) =>
  typeof v === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v);

// The saved wallpaper data URL, or null when none (or unreadable).
export function readWallpaper() {
  try {
    const v = localStorage.getItem(WALLPAPER_KEY);
    return isWallpaperDataUrl(v) ? v : null;
  } catch {
    return null;
  }
}

// Save a wallpaper data URL. Returns true on success, false when storage is
// unavailable or full.
export function saveWallpaper(dataUrl) {
  if (!isWallpaperDataUrl(dataUrl)) return false;
  try {
    localStorage.setItem(WALLPAPER_KEY, dataUrl);
    return true;
  } catch {
    return false;
  }
}

// Forget the wallpaper (back to the default neutral background).
export function clearWallpaper() {
  try {
    localStorage.removeItem(WALLPAPER_KEY);
  } catch {
    /* ignore */
  }
}

// Show (or remove) the wallpaper on the page.
export function applyWallpaperToBody(dataUrl) {
  const body = document.body;
  if (isWallpaperDataUrl(dataUrl)) {
    body.style.setProperty('--lg-wallpaper', `url("${dataUrl}")`);
    body.classList.add('has-wallpaper');
  } else {
    body.style.removeProperty('--lg-wallpaper');
    body.classList.remove('has-wallpaper');
  }
}

// Read an image file, scale it down to WALLPAPER_MAX_SIDE on its longest side
// and return it as a JPEG data URL. Rejects with a short message for the user.
export function resizeWallpaper(file) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\//.test(file.type || '')) {
      reject(new Error('Choose an image file (JPG, PNG or WebP).'));
      return;
    }
    if (file.size > WALLPAPER_MAX_FILE_BYTES) {
      reject(new Error('That image is larger than 25 MB. Choose a smaller one.'));
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, wallpaperMaxSide() / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', WALLPAPER_QUALITY));
      } catch {
        reject(new Error('Could not read that image.'));
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not read that image. Try a JPG or PNG.'));
    };
    img.src = url;
  });
}
