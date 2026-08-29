/**
 * Unit tests for Webkassa payment-type mapping helpers used by FiscalService.
 * Network calls are covered by adapter contract below (mock fetch).
 */
import { webkassaAuthorize, webkassaCheck } from './webkassa.client';

describe('webkassa.client', () => {
  const cfg = {
    apiUrl: 'https://example.test/api',
    login: 'user',
    password: 'pass',
    cashboxUniqueNumber: 'BOX-1',
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('authorize returns token', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ Data: { Token: 'tok-1' } }),
    }) as unknown as typeof fetch;

    await expect(webkassaAuthorize(cfg)).resolves.toBe('tok-1');
  });

  it('check returns check number on success', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ Data: { CheckNumber: 42, TicketUrl: 'https://t' } }),
    }) as unknown as typeof fetch;

    const res = await webkassaCheck({
      cfg,
      token: 'tok',
      positions: [
        {
          Count: 1,
          Price: 100,
          TaxPercent: 12,
          TaxType: 100,
          PositionName: 'Tea',
          PositionType: 1,
        },
      ],
      payments: [{ PaymentType: 0, Sum: 100 }],
      externalCheckNumber: 'p1',
      externalOrderNumber: 'o1',
    });
    expect(res.ok).toBe(true);
    expect(res.checkNumber).toBe('42');
  });

  it('check surfaces provider errors', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ Errors: [{ Text: 'Cashbox offline' }] }),
    }) as unknown as typeof fetch;

    const res = await webkassaCheck({
      cfg,
      token: 'tok',
      positions: [],
      payments: [{ PaymentType: 0, Sum: 1 }],
      externalCheckNumber: 'p1',
      externalOrderNumber: 'o1',
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('Cashbox offline');
  });
});
