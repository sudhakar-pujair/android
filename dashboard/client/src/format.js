// Small display helpers shared by the Logs page panels and the log popup.

export function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** A date + time for a table row. Accepts an ISO string or epoch milliseconds. */
export function formatWhen(value) {
  if (value == null || value === '') return '';
  try {
    return new Date(value).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

/**
 * run-20261111-153545-218.log -> "2026-11-11T15:35:45.218+05:30" (the engine
 * stamps its per-run files in IST). Returns null for any other file name.
 */
export function startedAtFromName(name) {
  const m = /^run-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})\.log$/.exec(String(name));
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}+05:30` : null;
}

/**
 * Hide the part of a UPI ID before the "@": "anand@okbank" -> "*****@okbank".
 * Display only; the real ID is still what Copy puts on the clipboard. An ID
 * with no "@" is hidden entirely, and an empty value is returned as is.
 */
export function maskUpi(value) {
  const text = String(value == null ? '' : value);
  if (!text) return text;
  const at = text.lastIndexOf('@');
  if (at === -1) return '*'.repeat(text.length);
  return '*'.repeat(at) + text.slice(at);
}

/**
 * The /dms/continue schedule the engine uses for these Settings values:
 * `count` attempts spread evenly from (release - leadMs) to the release time,
 * attempt k at -leadMs + k * leadMs / (count - 1). Returns null when the
 * values are not valid numbers (count 1-100, lead 0-10000).
 * Offsets are ms relative to the release time (negative = before release).
 */
export function continueSchedule(count, leadMs) {
  const n = Number(count);
  const lead = Number(leadMs);
  if (!Number.isInteger(n) || n < 1 || n > 100) return null;
  if (!Number.isFinite(lead) || lead < 0 || lead > 10000) return null;
  if (n === 1) return { count: 1, gapMs: 0, offsets: [-lead] };
  const gapMs = lead / (n - 1);
  const offsets = Array.from({ length: n }, (_, k) => Math.round(-lead + k * gapMs));
  return { count: n, gapMs, offsets };
}

/** -1000 -> "-1000 ms", 0 -> "0 ms (release)". */
export function formatOffset(ms) {
  if (ms === 0) return '0 ms (release)';
  return `${ms < 0 ? '\u2212' : '+'}${Math.abs(ms)} ms`;
}

// Parallel Continue sends every request at once, at Continue (ms) before the
// release. In earlier runs TTD answered "not open yet" to requests sent about
// 2.5 s early, and held then served ones sent about 1.5 to 2 s early. Above this
// many ms the Settings preview and Start warn that the burst may be refused.
export const PARALLEL_EARLY_MS = 2000;
