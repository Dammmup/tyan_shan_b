import { localDay, nextDay, safeTimeZone, startOfDay } from './time';

describe('time zones', () => {
  it('starts the day at local midnight', () => {
    expect(startOfDay('2027-01-01', 'Asia/Almaty').toISOString()).toBe(
      '2026-12-31T19:00:00.000Z',
    );
  });

  it('handles zones that are not whole hours from UTC', () => {
    expect(startOfDay('2027-01-01', 'Asia/Kolkata').toISOString()).toBe(
      '2026-12-31T18:30:00.000Z',
    );
  });

  it('handles the day the clocks change', () => {
    const zone = 'Europe/Berlin';
    const hours =
      (startOfDay(nextDay('2027-03-28'), zone).getTime() -
        startOfDay('2027-03-28', zone).getTime()) /
      3_600_000;
    expect(hours).toBe(23);
  });

  it('knows which local day a late evening belongs to', () => {
    const at = new Date('2026-12-31T20:00:00Z');
    expect(localDay(at, 'Asia/Almaty')).toBe('2027-01-01');
  });

  it('falls back from a zone that does not exist', () => {
    expect(safeTimeZone('Moon/Crater')).toBe('Asia/Almaty');
    expect(safeTimeZone('Asia/Aqtau')).toBe('Asia/Aqtau');
  });
});
