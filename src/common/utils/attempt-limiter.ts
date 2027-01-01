/**
 * Small in-memory limiter for credential endpoints.
 *
 * A staff PIN is four digits — ten thousand candidates — so an unthrottled
 * endpoint is brute-forceable in minutes. One cafe runs one API instance, so a
 * process-local counter is enough; behind several instances this would need to
 * move to shared storage.
 */
export interface AttemptLimiterOptions {
  /** Failures allowed inside the window before the key is locked. */
  maxFailures: number;
  /** How long failures accumulate, in ms. */
  windowMs: number;
  /** How long a locked key stays locked, in ms. */
  lockMs: number;
}

interface Entry {
  failures: number;
  windowStartedAt: number;
  lockedUntil: number;
}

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
    const entry = this.entries.get(key);

    if (!entry || now - entry.windowStartedAt > this.options.windowMs) {
      this.entries.set(key, {
        failures: 1,
        windowStartedAt: now,
        lockedUntil: 0,
      });
      return false;
    }

    entry.failures += 1;
    if (entry.failures >= this.options.maxFailures) {
      entry.lockedUntil = now + this.options.lockMs;
      entry.failures = 0;
      entry.windowStartedAt = now;
      return true;
    }
    return false;
  }

  /** A successful attempt clears the key's history. */
  reset(key: string): void {
    this.entries.delete(key);
  }

  /** Drop entries that are neither locked nor inside their window any more. */
  private sweep(now: number): void {
    if (this.entries.size < 512) return;
    for (const [key, entry] of this.entries) {
      const stale =
        entry.lockedUntil <= now &&
        now - entry.windowStartedAt > this.options.windowMs;
      if (stale) this.entries.delete(key);
    }
  }
}
