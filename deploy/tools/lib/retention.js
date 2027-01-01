'use strict';
const HOUR = 3600_000;

/**
 * Which copies to delete: every copy of the last two days stays, then the last
 * one of each day for keepDays days. The newest few always stay, so a computer
 * that was off for months does not wipe its own history.
 *
 * @param {{ name: string, at: string | Date, size?: number }[]} copies
 */
function toDelete(
  copies,
  { keepDays, now = new Date(), maxBytes = Infinity, minKeep = 5 },
) {
  const sorted = [...copies].sort((a, b) => new Date(b.at) - new Date(a.at));
  const days = new Set();
  const drop = [];
  let bytes = 0;
  sorted.forEach((copy, i) => {
    const at = new Date(copy.at);
    const age = now - at;
    const day = `${at.getFullYear()}-${at.getMonth()}-${at.getDate()}`;
    const lastOfDay = !days.has(day);
    days.add(day);
    const wanted =
      i < minKeep ||
      age < 48 * HOUR ||
      (lastOfDay && age < keepDays * 24 * HOUR);
    // The newest copy stays even if it alone is over the size limit.
    const fits = i === 0 || bytes + (copy.size ?? 0) <= maxBytes;
    if (wanted && fits) bytes += copy.size ?? 0;
    else drop.push(copy);
  });
  return drop;
}

module.exports = { toDelete };
