/**
 * Turns the booking engine's verbose transcript into a structured run summary
 * (steps, quota, bank, result) that the dashboard shows instead of raw text.
 *
 * The engine always prints a verbose transcript (the dashboard still sets
 * VERBOSE=1, which the Python engine ignores), so its output has stable,
 * numbered step lines ("[05] 15:35:44.731 [prep 3/8] ...") plus "-> detail" lines. This
 * module reads those lines one at a time (feed) and keeps the summary current.
 * It only READS the transcript; it never changes what the engine does.
 *
 * The same parser reads a saved logs/booking/run-*.log (summarizeLog) to show
 * how past runs ended. The wording it matches is pinned by
 * test/runSummary.test.js, so a reworded engine message fails a test instead of
 * silently breaking the page.
 */

export const STEP_DEFS = [
  { id: 'signin', label: 'Sign in' },
  { id: 'account', label: 'Account' },
  { id: 'quota', label: 'Quota' },
  { id: 'release', label: 'Release' },
  { id: 'reserve', label: 'Reserve slot' },
  { id: 'book', label: 'Book' },
  { id: 'payment', label: 'Payment' },
];

const ORDER = Object.fromEntries(STEP_DEFS.map((d, i) => [d.id, i]));
const RULE = /^-{20,}$/;
const URL_RE = /https?:\/\/\S+/g;

const clip = (s, n = 240) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
// A checkout/payment URL can carry a token, so links never reach the page.
const hideLinks = (s) => s.replace(URL_RE, '(link hidden)');
const orNull = (v) => {
  const t = String(v).trim();
  return !t || t === 'N/A' ? null : t;
};

export class RunSummary {
  constructor() {
    this.reset();
  }

  reset() {
    this.steps = STEP_DEFS.map(({ id, label }) => ({ id, label, status: 'pending', detail: '' }));
    this.quota = { available: null, releaseTime: null, reporting: null, pending: null, success: null };
    this.bank = null;
    this.username = null;
    this.userId = null;
    this.orderId = null;
    this.clockOffsetMs = null;
    this.quotaOpenGapMs = null;
    this.countdown = null;
    // "Remaining Time" as the TTD page shows it: the live countdown while
    // waiting, and N/A whenever there is nothing to count down (the release
    // time has passed, or the server gave none).
    this.remaining = null;
    this.latest = '';
    this.running = false;
    this.exitCode = null;
    this.startedAt = null;
    this.result = { status: 'idle', title: '', message: '' };
    this._block = null;
    this._paymentStage = false;
  }

  /** Begin a new run: clear everything and mark the first step active. */
  start(now = Date.now()) {
    this.reset();
    this.running = true;
    this.startedAt = now;
    this.result = { status: 'running', title: 'Running', message: '' };
    this._set('signin', 'active', 'Starting');
  }

  // ---- step helpers ----

  _step(id) {
    return this.steps[ORDER[id]];
  }

  _set(id, status, detail) {
    const s = this._step(id);
    s.status = status;
    if (detail !== undefined) s.detail = detail;
  }

  /** Earlier steps that are still pending/active are done; `id` becomes active. */
  _advance(id) {
    for (let i = 0; i < ORDER[id]; i += 1) {
      const s = this.steps[i];
      if (s.status === 'pending' || s.status === 'active') s.status = 'done';
    }
    if (this._step(id).status === 'pending') this._set(id, 'active');
  }

  /** `id` failed: earlier open steps are done, later ones are skipped. */
  _failAt(id, detail) {
    for (let i = 0; i < ORDER[id]; i += 1) {
      const s = this.steps[i];
      if (s.status === 'pending' || s.status === 'active') s.status = 'done';
    }
    this._set(id, 'failed', detail);
    for (let i = ORDER[id] + 1; i < this.steps.length; i += 1) {
      if (this.steps[i].status === 'pending' || this.steps[i].status === 'active') {
        this.steps[i].status = 'skipped';
      }
    }
  }

  /** Something failed without naming a step: fail whichever one is running. */
  _failActive() {
    let at = this.steps.findIndex((s) => s.status === 'active');
    if (at === -1) {
      const lastDone = this.steps.map((s) => s.status).lastIndexOf('done');
      at = Math.min(lastDone + 1, this.steps.length - 1);
    }
    if (this.steps[at].status === 'failed') return;
    this._failAt(this.steps[at].id, this.steps[at].detail);
  }

  // ---- input ----

  /** Feed one output line of the engine (stdout or stderr). */
  feed(raw) {
    const line = String(raw).replace(/\r/g, '');
    const trimmed = line.trim();

    if (this._block) {
      this._feedBlock(trimmed);
      return;
    }
    if (!trimmed) return;

    // Countdown tick (the engine prints one per second while waiting).
    const tick = /^Remaining Time (\d\d:\d\d:\d\d)\b/.exec(trimmed);
    if (tick) {
      this.countdown = tick[1];
      this.remaining = tick[1];
      this._advance('release');
      this._set('release', 'active', `Opens in ${tick[1]}`);
      return;
    }

    let body = trimmed;
    let numbered = false;
    let arrow = false;
    const pm = /^\[(\d+)\]\s+\d\d:\d\d:\d\d(?:\.\d+)?\s+(.*)$/.exec(trimmed);
    if (pm) {
      body = pm[2];
      numbered = true;
    }
    if (body.startsWith('-> ')) {
      body = body.slice(3);
      arrow = true;
    }

    this._rules(body);

    // "Now:" text. Table rows and rules are not progress, so only numbered
    // steps, "->" details and the payment stage count.
    if (body && (numbered || arrow || this._paymentStage) && !RULE.test(body)) {
      this.latest = clip(hideLinks(body));
      if (this._paymentStage && this._step('payment').status === 'active') {
        this._step('payment').detail = this.latest;
      }
    }
  }

  _rules(body) {
    let m;

    if ((m = /^STOPPED:\s*(.*)$/.exec(body))) return this._stopped(m[1]);
    if ((m = /^UNKNOWN RESULT:\s*(.*)$/.exec(body))) return this._uncertain(m[1]);
    if (/^Stopped\. If an attempt file exists/.test(body)) {
      this.result = {
        status: 'stopped',
        title: 'Run stopped',
        message: 'Stopped before finishing. If an attempt file exists, check TTD history before another attempt.',
      };
      return this._failActive();
    }

    // -- sign in / account --
    if ((m = /^Logging in as (.+?) \(POST/.exec(body))) {
      this.username = m[1];
      this._set('signin', 'active', `Signing in as ${m[1]}`);
      return undefined;
    }
    if ((m = /^Login OK\. Authenticated as userId (\d+)/.exec(body))) {
      this.userId = m[1];
      this._set('signin', 'done', `userId ${m[1]}`);
      return undefined;
    }
    if (/^\[prep 1\/\d+\]/.test(body)) {
      this._advance('account');
      this._set('account', 'active', 'Checking profile');
      return undefined;
    }
    if (/^Profile matches the authenticated account/.test(body)) {
      this._set('account', 'done', 'Profile matches');
      return undefined;
    }

    // -- quota --
    if (/^\[prep 3\/\d+\]/.test(body)) {
      this._advance('quota');
      this._set('quota', 'active', 'Checking quota');
      return undefined;
    }
    if (
      (m = /^Available Quota (?:for \S+ )?\(Current Day\):\s*(.*?) \| Quota Release Time:\s*(.*?) \| Reporting Time:\s*(.*?) \| Payment Pending:\s*(.*?) \| Success:\s*(.*)$/.exec(
        body
      ))
    ) {
      this.quota = {
        available: orNull(m[1]),
        releaseTime: orNull(m[2]),
        reporting: orNull(m[3]),
        pending: orNull(m[4]),
        success: orNull(m[5]),
      };
      const q = this._step('quota');
      if (q.status !== 'failed') {
        q.status = 'done';
        q.detail =
          `${this.quota.available ?? '?'} available` +
          (this.quota.releaseTime ? ` · release ${this.quota.releaseTime}` : '');
      }
      return undefined;
    }
    if ((m = /^(\S+) gateway selected \(pgId=(\d+)/.exec(body))) {
      this.bank = { name: m[1], pgId: Number(m[2]) };
      return undefined;
    }
    if (
      (m = /^NTP clock offset ([+-]?\d+) ms/.exec(body)) ||
      (m = /^Using offset ([+-]?\d+) ms/.exec(body)) ||
      (m = /^NTP disabled; using TTD Date-header offset ([+-]?\d+) ms/.exec(body)) ||
      // Python engine: TTD Date-header measurement (default) and its refinement.
      (m = /^TTD server clock offset (?:refined to )?([+-]?\d+) ms/.exec(body))
    ) {
      this.clockOffsetMs = Number(m[1]);
      return undefined;
    }

    // -- release --
    if (/^Preparation complete/.test(body)) {
      this._step('quota').status = 'done';
      this._advance('release');
      this._set('release', 'active', 'Waiting for release');
      return undefined;
    }
    if (
      (m = /opens \(TTD quotaReleaseTime\): (\S+) IST — (?:in (\d\d:\d\d:\d\d)|(\d\d:\d\d:\d\d) ago)/.exec(body))
    ) {
      if (!this.quota.releaseTime) this.quota.releaseTime = m[1];
      if (m[2]) {
        this.countdown = m[2];
        this.remaining = m[2];
        this._set('release', 'active', `Opens in ${m[2]}`);
      } else {
        this.remaining = 'N/A';
        this._set('release', 'active', `Opened ${m[3]} ago`);
      }
      return undefined;
    }
    if (/^Scheduled \/dms\/continue start has already arrived/.test(body)) {
      this.countdown = null;
      this.remaining = 'N/A';
      this._set('release', 'done', 'Already open');
      return undefined;
    }
    if (/^Remaining Time N\/A/.test(body)) {
      this.remaining = 'N/A';
      this._advance('release');
      this._set('release', 'active', 'Waiting for quota to open');
      return undefined;
    }
    if ((m = /^Poll (\d+): quotaCount=(\d+)/.exec(body))) {
      this.quota.available = m[2];
      this._set('release', 'active', `Waiting for quota (${m[2]} available)`);
      return undefined;
    }
    if (/^Quota is available; will fire/.test(body)) {
      this._set('release', 'done', 'Quota available');
      return undefined;
    }
    if (/^Fetching fresh quota snapshot at release time/.test(body) || /^\d+ s to release: fetching live quota snapshot/.test(body)) {
      this.countdown = null;
      this.remaining = 'N/A';
      const r = this._step('release');
      if (r.status !== 'failed') {
        r.status = 'done';
        if (!r.detail || /^Opens in|^Waiting/.test(r.detail)) r.detail = 'Reached';
      }
      return undefined;
    }

    // -- reserve a slot (/dms/continue race) --
    if ((m = /^Racing (\d+) concurrent \/dms\/continue/.exec(body))) {
      // The release time has been reached (python prints no separate line).
      this.countdown = null;
      this.remaining = 'N/A';
      this._advance('reserve');
      this._set('reserve', 'active', `Racing ${m[1]} requests`);
      return undefined;
    }
    if ((m = /^\/dms\/continue racer (\d+) WON in (\d+) ms/.exec(body))) {
      this._set('reserve', 'done', `Won in ${m[2]} ms`);
      return undefined;
    }
    if (/^\/dms\/continue racer \d+: TTD rate limit/.test(body)) {
      this._set('reserve', 'active', 'Rate limited by TTD');
      return undefined;
    }
    if ((m = /\(release ([+-]?\d+) ms,/.exec(body)) && /^Quota-open gap/.test(body)) {
      this.quotaOpenGapMs = Number(m[1]);
      return undefined;
    }

    // -- booking --
    if (/^Starting POST \/dms\/srivaniCurrentDayDarshanBooking/.test(body)) {
      this._advance('book');
      this._set('book', 'active', 'Sending booking');
      return undefined;
    }
    if (
      (m = /^POST \/dms\/srivaniCurrentDayDarshanBooking .*HTTP (\d+); elapsed ([\d.]+) ms/.exec(body))
    ) {
      this._set('book', 'active', `HTTP ${m[1]} · ${Math.round(Number(m[2]))} ms`);
      return undefined;
    }
    if ((m = /^BOOKING RESPONSE \(srivani-response\):\s*(.*)$/.exec(body))) {
      if (m[1] && !m[1].startsWith('{')) return this._bookingRejected(m[1]);
      this._block = { name: 'booking', lines: [] };
      return undefined;
    }
    if (/^CONTINUE RESPONSE \(dms\/continue\):/.test(body)) {
      this._block = { name: 'continue', lines: [] };
      return undefined;
    }
    if (/^TTD RATE LIMIT RESPONSE/.test(body)) {
      this._block = { name: 'ratelimit', lines: [] };
      return undefined;
    }
    if ((m = /^Order ID:\s*(\S+)/.exec(body))) {
      this.orderId = m[1];
      this._set('book', 'done', `Order ${m[1]}`);
      return undefined;
    }

    // -- payment --
    if (/^Booking request accepted by TTD/.test(body)) {
      this._paymentStage = true;
      const b = this._step('book');
      if (b.status !== 'failed') b.status = 'done';
      this._advance('payment');
      this._set('payment', 'active', 'Opening checkout');
      return undefined;
    }
    if (/^Payment completion observed\./.test(body)) {
      this._advance('payment');
      this._set('payment', 'done', 'Payment completed');
      this.result = {
        status: 'success',
        title: 'Payment completed',
        message: 'Payment completion observed. The darshan receipt is not verified here; check TTD transaction history.',
      };
      return undefined;
    }
    // Live update while the checkout tab is still open: the engine prints this
    // as soon as the gateway success and TTD's acknowledgement are seen.
    if (/payment success and the matching TTD acknowledgement were observed/.test(body)) {
      this._advance('payment');
      this._set('payment', 'done', 'Payment completed');
      this.result = {
        status: 'success',
        title: 'Payment completed',
        message: 'Payment success was observed and TTD acknowledged it. Check the darshan receipt in TTD transaction history.',
      };
      return undefined;
    }
    if (/reported payment success\. Waiting for the matching TTD acknowledgement/.test(body)) {
      this._advance('payment');
      this._set('payment', 'active', 'Gateway success; waiting for TTD');
      return undefined;
    }
    if ((m = /^Payment failed:\s*(.*)$/.exec(body))) {
      this._advance('payment');
      this._set('payment', 'failed', 'Payment failed');
      this.result = {
        status: 'paymentFailed',
        title: 'Payment failed',
        message: hideLinks(clip(m[1], 400)) || 'The payment failed. Check TTD history before trying again.',
      };
      return undefined;
    }
    if (/^Gateway success observed, but TTD acknowledgement was not observed/.test(body)) {
      return this._payUncertain(
        'Check TTD history',
        'The gateway reported success, but TTD did not acknowledge it. Check TTD history before doing anything else.'
      );
    }
    if (/^Conflicting payment evidence/.test(body)) {
      return this._payUncertain(
        'Review needed',
        'Conflicting payment evidence. Review TTD history. Do not repeat the payment or the booking.'
      );
    }
    if (/^Payment completion was not observed/.test(body)) {
      this._advance('payment');
      this._set('payment', 'active', 'Not confirmed');
      this.result = {
        status: 'pending',
        title: 'Payment not confirmed',
        message: 'Payment completion was not observed. Finish the payment and confirm the order in TTD history.',
      };
    }
    return undefined;
  }

  _feedBlock(trimmed) {
    // The closing rule ends the block once it has content.
    if (RULE.test(trimmed)) {
      if (this._block.lines.length) this._endBlock();
      return;
    }
    if (trimmed) this._block.lines.push(trimmed);
  }

  _endBlock() {
    const { name, lines } = this._block;
    this._block = null;
    const text = lines.join(' ');
    let obj = null;
    try {
      obj = JSON.parse(lines.join('\n'));
    } catch {
      obj = null;
    }

    if (name === 'booking') {
      if (obj && typeof obj === 'object' && obj.orderId && !obj.error) {
        this.orderId = String(obj.orderId).trim();
        this._set('book', 'active', `Order ${this.orderId}`);
        return;
      }
      const msg = obj && typeof obj === 'object' ? obj.error || obj.errMsg || obj.message : null;
      if (msg || !obj) this._bookingRejected(String(msg || text));
      return;
    }
    if (name === 'continue') {
      const msg = obj && typeof obj === 'object' ? obj.message || obj.error : null;
      this._reserveFailed(String(msg || text || 'No usable response'));
      return;
    }
    // Rate limit: one or more racer bodies; take the first "error" text.
    const em = /"error":\s*"([^"]+)"/.exec(text);
    this._reserveFailed(em ? em[1] : 'Too many requests');
  }

  // ---- outcomes ----

  _bookingRejected(msg) {
    const text = hideLinks(clip(String(msg), 300));
    this._failAt('book', 'Rejected');
    this.result = {
      status: 'failed',
      title: 'Booking not completed',
      message: `TTD says: "${text}". No payment was started.`,
      ttdMessage: text,
    };
  }

  _reserveFailed(msg) {
    const text = hideLinks(clip(String(msg), 300));
    this._failAt('reserve', clip(text, 80));
    this.result = {
      status: 'failed',
      title: 'Could not reserve a slot',
      message: `TTD says: "${text}". No booking was sent.`,
      ttdMessage: text,
    };
  }

  _stopped(msg) {
    // A specific failure (e.g. the booking response) is clearer than the
    // generic "STOPPED:" line that follows it, so keep that one.
    if (this.result.status !== 'running' && this.result.status !== 'idle') return;
    this.result = {
      status: 'failed',
      title: 'Run stopped',
      message: hideLinks(clip(msg, 400)) || 'The run stopped with an error.',
    };
    this._failActive();
  }

  _uncertain(msg) {
    this.result = {
      status: 'uncertain',
      title: 'Result unknown. Check TTD history',
      message: hideLinks(clip(msg, 400)),
    };
    this._failActive();
  }

  _payUncertain(title, message) {
    this._advance('payment');
    this._set('payment', 'failed', title);
    this.result = { status: 'uncertain', title, message };
  }

  /**
   * The run ended. `known: false` means the exit code is not available (a saved
   * log), so a run with no clear outcome is reported as incomplete.
   */
  finish(code, { known = true } = {}) {
    if (this._block) this._endBlock();
    this.running = false;
    this.exitCode = code ?? null;
    this.countdown = null;

    if (this.result.status === 'running' || this.result.status === 'idle') {
      if (!known) {
        this.result = { status: 'incomplete', title: 'Incomplete', message: 'This log has no final outcome.' };
      } else if (code === 0) {
        this.result = {
          status: 'pending',
          title: 'Run finished',
          message: 'The run ended without a payment confirmation. Check TTD history.',
        };
      } else if (code == null || code === 130) {
        this.result = { status: 'stopped', title: 'Run stopped', message: 'The run was stopped before it finished.' };
        this._failActive();
      } else {
        this.result = { status: 'failed', title: 'Run ended with an error', message: `The engine exited with code ${code}.` };
        this._failActive();
      }
    }
    if (this.result.status === 'success') {
      for (const s of this.steps) if (s.status === 'active' || s.status === 'pending') s.status = 'done';
    }
  }

  /** Plain, JSON-safe copy for the API. */
  snapshot() {
    return {
      running: this.running,
      exitCode: this.exitCode,
      startedAt: this.startedAt,
      username: this.username,
      userId: this.userId,
      bank: this.bank,
      orderId: this.orderId,
      quota: { ...this.quota },
      clockOffsetMs: this.clockOffsetMs,
      quotaOpenGapMs: this.quotaOpenGapMs,
      countdown: this.countdown,
      remaining: this.remaining,
      latest: this.latest,
      steps: this.steps.map((s) => ({ ...s })),
      result: { ...this.result },
    };
  }
}

/** Summarise a finished transcript (a saved booking log). */
export function summarizeLog(text) {
  const s = new RunSummary();
  s.start(0);
  for (const line of String(text).split('\n')) s.feed(line);
  s.finish(undefined, { known: false });
  return s.snapshot();
}
