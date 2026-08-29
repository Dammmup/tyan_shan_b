/**
 * Webkassa (KZ) HTTP client.
 * Auth + Check endpoints follow the public Postman collection shape.
 * Override base URL via restaurant.fiscal.apiUrl or WEBKASSA_API_URL.
 */
export type WebkassaConfig = {
  apiUrl: string;
  login: string;
  password: string;
  cashboxUniqueNumber: string;
  apiKey?: string;
};

export type WebkassaPosition = {
  Count: number;
  Price: number;
  TaxPercent: number;
  TaxType: number;
  PositionName: string;
  PositionType: number;
  UnitCode?: number;
};

export type WebkassaPayment = {
  PaymentType: number;
  Sum: number;
};

export type WebkassaCheckResult = {
  ok: boolean;
  checkNumber?: string;
  ticketUrl?: string;
  raw?: unknown;
  error?: string;
};

const DEFAULT_API = 'https://devwkassa.webkassa.kz/api';

export async function webkassaAuthorize(cfg: WebkassaConfig): Promise<string> {
  const base = (cfg.apiUrl || DEFAULT_API).replace(/\/$/, '');
  const res = await fetch(`${base}/Authorize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cfg.apiKey ? { 'X-API-KEY': cfg.apiKey } : {}),
    },
    body: JSON.stringify({ Login: cfg.login, Password: cfg.password }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    Data?: { Token?: string };
    Errors?: Array<{ Text?: string }>;
    ErrorCode?: number;
  };
  const token = data?.Data?.Token;
  if (!res.ok || !token) {
    const msg =
      data?.Errors?.map((e) => e.Text).filter(Boolean).join('; ') ||
      `Authorize failed HTTP ${res.status}`;
    throw new Error(msg);
  }
  return token;
}

export async function webkassaCheck(params: {
  cfg: WebkassaConfig;
  token: string;
  positions: WebkassaPosition[];
  payments: WebkassaPayment[];
  externalCheckNumber: string;
  externalOrderNumber: string;
}): Promise<WebkassaCheckResult> {
  const base = (params.cfg.apiUrl || DEFAULT_API).replace(/\/$/, '');
  const body = {
    Token: params.token,
    CashboxUniqueNumber: params.cfg.cashboxUniqueNumber,
    OperationType: 2,
    Positions: params.positions,
    Payments: params.payments,
    ExternalCheckNumber: params.externalCheckNumber,
    ExternalOrderNumber: params.externalOrderNumber,
  };
  const res = await fetch(`${base}/Check`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(params.cfg.apiKey ? { 'X-API-KEY': params.cfg.apiKey } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as {
    Data?: {
      CheckNumber?: string | number;
      TicketUrl?: string;
      CheckOrderNumber?: string | number;
    };
    Errors?: Array<{ Text?: string }>;
  };
  if (!res.ok || data?.Errors?.length) {
    return {
      ok: false,
      error:
        data?.Errors?.map((e) => e.Text).filter(Boolean).join('; ') ||
        `Check failed HTTP ${res.status}`,
      raw: data,
    };
  }
  const checkNumber = String(
    data?.Data?.CheckNumber ?? data?.Data?.CheckOrderNumber ?? params.externalCheckNumber,
  );
  return {
    ok: true,
    checkNumber,
    ticketUrl: data?.Data?.TicketUrl,
    raw: data,
  };
}
