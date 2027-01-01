/**
 * Small in-memory limiter for credential endpoints.
 *
 * A staff PIN is short, so an unthrottled endpoint is brute-forceable in
 * minutes. One cafe runs one API instance, so a process-local counter is enough;
 * behind several instances this would need to move to shared storage.
 */
export interface AttemptLimiterOptions {
  /** Failures allowed inside the window before the key is locked. */
  maxFailures: number;
  /** How long failures accumulate, in ms. */
  windowMs: number;
  /** How long a locked key stays locked, in ms. */
  lockMs: number;
  /**
   * Ceiling for repeated locks. Each lock that follows a recent one lasts twice
   * as long; without a ceiling every lock lasts `lockMs`.
   */
  maxLockMs?: number;
}

interface Entry {
  failures: number;
  windowStartedAt: number;
  lockedUntil: number;
  /** Locks in a row; forgotten once the key has been quiet long enough. */
  locks: number;
}

/** A key that has been quiet this long starts from a clean slate. */
const FORGET_AFTER_MS = 24 * 60 * 60 * 1000;

export class AttemptLimiter {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly options: AttemptLimiterOptions) {}

  /** Seconds left on the lock, or 0 when the key may try again. */
  retryAfterSeconds(key: string, now = Date.now()): number {
    const entry = this.entries.get(key);
    if (!entry || entry.lockedUntil <= now) return 0;
    return Math.ceil((entry.lockedUntil - now) / 1000);
  }

  /** Record a failed attempt; returns true when this one triggered the lock. */
  registerFailure(key: string, now = Date.now()): boolean {
    this.sweep(now);
    const known = this.entries.get(key);
    const entry: Entry =
      known && !this.isStale(known, now)
        ? known
        : { failures: 0, windowStartedAt: now, lockedUntil: 0, locks: 0 };
    this.entries.set(key, entry);

    if (now - entry.windowStartedAt > this.options.windowMs) {
      entry.failures = 0;
      entry.windowStartedAt = now;
    }
    entry.failures += 1;
    if (entry.failures < this.options.maxFailures) return false;

    const longest = this.options.maxLockMs ?? this.options.lockMs;
    const lockMs = Math.min(this.options.lockMs * 2 ** entry.locks, longest);
    entry.lockedUntil = now + lockMs;
    entry.locks += 1;
    entry.failures = 0;
    entry.windowStartedAt = now;
    return true;
  }

  /** A successful attempt clears the key's history. */
  reset(key: string): void {
    this.entries.delete(key);
  }

  private isStale(entry: Entry, now: number): boolean {
    const quietFor = now - Math.max(entry.windowStartedAt, entry.lockedUntil);
    const keep = entry.locks > 0 ? FORGET_AFTER_MS : this.options.windowMs;
    return quietFor > keep;
  }

  /** Drop entries that no longer count for anything. */
  private sweep(now: number): void {
    if (this.entries.size < 512) return;
    for (const [key, entry] of this.entries) {
      if (this.isStale(entry, now)) this.entries.delete(key);
    }
  }
}
