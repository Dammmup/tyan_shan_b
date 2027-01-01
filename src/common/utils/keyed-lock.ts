/**
 * Runs async sections one at a time per key.
 *
 * The API is a single Node process next to a standalone MongoDB, so there are
 * no multi-document transactions to lean on. Anything that reads a bill and
 * writes it back takes this lock instead, keyed by restaurant: two terminals
 * then cannot interleave, and a cafe's write load is far too small to notice.
 *
 * Two rules keep it safe: never call an external service while holding it, and
 * never take it twice in one call chain — it is not re-entrant.
 */
export class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, section: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);

    await previous;
    try {
      return await section();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }

  /** Number of keys currently held or waited for. Used by tests. */
  get size(): number {
    return this.tails.size;
  }
}

/** Serialises every write to a restaurant's bills, drawer and shift. */
export const restaurantLock = new KeyedLock();

/** Serialises calls to one restaurant's cash register (Webkassa requires it). */
export const registerLock = new KeyedLock();
