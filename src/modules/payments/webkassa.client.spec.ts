import {
  endpoint,
  WebkassaClient,
  WebkassaConfig,
  WebkassaError,
} from './webkassa.client';

const cfg: WebkassaConfig = {
  apiUrl: 'https://example.test',
  login: 'user',
  password: 'pass',
  cashboxUniqueNumber: 'BOX-1',
  apiKey: 'key',
};

const sale = {
  operationType: 2,
  positions: [],
  modifiers: [],
  payments: [{ PaymentType: 0, Sum: 100 }],
  externalCheckNumber: 'p1',
  externalOrderNumber: 'o1',
};

type Call = { url: string; headers: Record<string, string>; body: any };

/** Answers requests in order and remembers what was asked. */
function serve(...answers: unknown[]): Call[] {
  const calls: Call[] = [];
  global.fetch = jest.fn((url: string, init: RequestInit) => {
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(init.body as string),
    });
    const answer = answers.shift();
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(answer),
    });
  }) as unknown as typeof fetch;
  return calls;
}

describe('WebkassaClient', () => {
  afterEach(() => jest.restoreAllMocks());

  it('signs in once and sends the key with every request', async () => {
    const calls = serve(
      { Data: { Token: 'tok-1' } },
      { Data: { CheckNumber: 42, TicketUrl: 'https://t' } },
      { Data: { CheckNumber: 43 } },
    );
    const client = new WebkassaClient(cfg);
    const first = await client.check(sale);
    await client.check({ ...sale, externalCheckNumber: 'p2' });

    expect(first.checkNumber).toBe('42');
    expect(calls.map((c) => c.url)).toEqual([
      'https://example.test/api/v4/Authorize',
      'https://example.test/api/v4/check',
      'https://example.test/api/v4/check',
    ]);
    expect(calls.every((c) => c.headers['x-api-key'] === 'key')).toBe(true);
    expect(calls[1].body).toMatchObject({
      Token: 'tok-1',
      CashboxUniqueNumber: 'BOX-1',
      OperationType: 2,
      ExternalCheckNumber: 'p1',
      Change: 0,
    });
  });

  it('signs in again when the session has expired', async () => {
    const calls = serve(
      { Data: { Token: 'old' } },
      { Errors: [{ Code: 2, Text: 'Срок действия сессии истек' }] },
      { Data: { Token: 'new' } },
      { Data: { CheckNumber: 7 } },
    );
    const ticket = await new WebkassaClient(cfg).check(sale);
    expect(ticket.checkNumber).toBe('7');
    expect(calls[3].body.Token).toBe('new');
  });

  it('tells a refusal from a lost connection', async () => {
    serve(
      { Data: { Token: 't' } },
      { Errors: [{ Code: 9, Text: 'Неверная сумма' }] },
    );
    const refused = await new WebkassaClient(cfg)
      .check(sale)
      .catch((e: unknown) => e as WebkassaError);
    expect(refused).toMatchObject({ kind: 'rejected', code: 9 });

    serve(new Error('ENOTFOUND'));
    const offline = await new WebkassaClient(cfg)
      .check(sale)
      .catch((e: unknown) => e as WebkassaError);
    expect(offline).toMatchObject({ kind: 'offline' });
  });

  it('accepts addresses and paths saved by earlier versions', () => {
    const old = { ...cfg, apiUrl: 'https://example.test/api/' };
    expect(endpoint(old, '/api/v4/check')).toBe(
      'https://example.test/api/v4/check',
    );
    expect(endpoint(old, '/api/v4/check', 'v4/check')).toBe(
      'https://example.test/api/v4/check',
    );
  });
});
