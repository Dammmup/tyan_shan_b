import { AttemptLimiter } from './attempt-limiter';

describe('AttemptLimiter', () => {
  const options = { maxFailures: 3, windowMs: 60_000, lockMs: 120_000 };
  const key = '10.0.0.1';

  it('allows attempts until the limit is reached', () => {
    const limiter = new AttemptLimiter(options);
    expect(limiter.retryAfterSeconds(key, 0)).toBe(0);
    expect(limiter.registerFailure(key, 0)).toBe(false);
    expect(limiter.registerFailure(key, 1_000)).toBe(false);
    expect(limiter.retryAfterSeconds(key, 2_000)).toBe(0);
  });

  it('locks once the failures pile up inside the window', () => {
    const limiter = new AttemptLimiter(options);
    limiter.registerFailure(key, 0);
    limiter.registerFailure(key, 1_000);
    expect(limiter.registerFailure(key, 2_000)).toBe(true);
    expect(limiter.retryAfterSeconds(key, 2_000)).toBe(120);
  });

  it('lets the client back in when the lock expires', () => {
    const limiter = new AttemptLimiter(options);
    limiter.registerFailure(key, 0);
    limiter.registerFailure(key, 1_000);
    limiter.registerFailure(key, 2_000);
    expect(limiter.retryAfterSeconds(key, 100_000)).toBeGreaterThan(0);
    expect(limiter.retryAfterSeconds(key, 122_001)).toBe(0);
  });

  it('does not lock on failures spread beyond the window', () => {
    const limiter = new AttemptLimiter(options);
    expect(limiter.registerFailure(key, 0)).toBe(false);
    expect(limiter.registerFailure(key, 61_000)).toBe(false);
    expect(limiter.registerFailure(key, 122_000)).toBe(false);
    expect(limiter.retryAfterSeconds(key, 122_000)).toBe(0);
  });

  it('forgets a client that gets it right', () => {
    const limiter = new AttemptLimiter(options);
    limiter.registerFailure(key, 0);
    limiter.registerFailure(key, 1_000);
    limiter.reset(key);
    expect(limiter.registerFailure(key, 2_000)).toBe(false);
    expect(limiter.retryAfterSeconds(key, 2_000)).toBe(0);
  });

  it('keeps clients independent', () => {
    const limiter = new AttemptLimiter(options);
    limiter.registerFailure('a', 0);
    limiter.registerFailure('a', 1);
    limiter.registerFailure('a', 2);
    expect(limiter.retryAfterSeconds('a', 2)).toBeGreaterThan(0);
    expect(limiter.retryAfterSeconds('b', 2)).toBe(0);
  });
});
