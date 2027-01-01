/**
 * Webkassa (KZ) HTTP client.
 *
 * Endpoint paths are configurable because Webkassa exposes several API
 * generations (v1 `/api/Check`, v4 `/api/v4/...`) and a cabinet may be issued
 * either. Defaults match the v1 shape from the public Postman collection; if
 * your cabinet differs, override the paths in the restaurant's fiscal settings
 * rather than patching this file.
 */
export type WebkassaConfig = {
  apiUrl: string;
  login: string;
  password: string;
  cashboxUniqueNumber: string;
  apiKey?: string;
  checkPath?: string;
  zReportPath?: string;
  xReportPath?: string;
  moneyOperationPath?: string;
};

export type WebkassaPosition = {
  Count: number;
  Price: number;
  TaxPercent: number;
  TaxType: number;
  PositionName: string;
  PositionType: number;
  UnitCode?: number;
  /** Per-position discount in tenge (already allocated from the order level). */
  Discount?: number;
  Markup?: number;
};

export type WebkassaPayment = {
  /** 0 = cash, 1 = card. */
  PaymentType: number;
  Sum: number;
};

/** 2 = sale, 3 = refund (Webkassa OperationType). */
export const WEBKASSA_OPERATION_SALE = 2;
export const WEBKASSA_OPERATION_REFUND = 3;

/** 0 = deposit into the drawer, 1 = withdrawal (Webkassa OperationType). */
export const WEBKASSA_MONEY_DEPOSIT = 0;
export const WEBKASSA_MONEY_WITHDRAWAL = 1;

export type WebkassaCheckResult = {
  ok: boolean;
  checkNumber?: string;
  ticketUrl?: string;
  ticketPrintUrl?: string;
  shiftNumber?: string;
  dateTime?: string;
  fiscalSign?: string;
  cashboxRegistrationNumber?: string;
  cashboxIdentityNumber?: string;
  ofdName?: string;
  taxPayerName?: string;
  taxPayerBin?: string;
  raw?: unknown;
  error?: string;
};

export type WebkassaReportResult = {
  ok: boolean;
  reportNumber?: string;
  shiftNumber?: string;
  ticketUrl?: string;
  raw?: unknown;
  error?: string;
};

const DEFAULT_API = 'https://devwkassa.webkassa.kz/api';
const DEFAULT_PATHS = {
  check: '/Check',
  zReport: '/ZReport',
  xReport: '/XReport',
  moneyOperation: '/MoneyOperation',
};

function baseUrl(cfg: WebkassaConfig): string {
  return (cfg.apiUrl || DEFAULT_API).replace(/\/$/, '');
}

function join(base: string, path: string): string {
  return base + (path.startsWith('/') ? path : '/' + path);
}

function headers(cfg: WebkassaConfig): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(cfg.apiKey ? { 'X-API-KEY': cfg.apiKey } : {}),
  };
}

type WebkassaEnvelope = {
  Data?: Record<string, unknown>;
  Errors?: Array<{ Text?: string; Code?: number }>;
};

function errorText(
  data: WebkassaEnvelope,
  status: number,
  what: string,
): string {
  const texts = (data?.Errors ?? [])
    .map((e) => (e?.Code ? `[${e.Code}] ` : '') + (e?.Text ?? ''))
    .map((t) => t.trim())
    .filter(Boolean);
  return texts.join('; ') || `${what} failed HTTP ${status}`;
}

async function post(
  cfg: WebkassaConfig,
  path: string,
  body: unknown,
): Promise<{ res: Response; data: WebkassaEnvelope }> {
  const res = await fetch(join(baseUrl(cfg), path), {
    method: 'POST',
    headers: headers(cfg),
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as WebkassaEnvelope;
  return { res, data };
}

const str = (v: unknown): string | undefined =>
  v === undefined || v === null || v === '' ? undefined : String(v);

export async function webkassaAuthorize(cfg: WebkassaConfig): Promise<string> {
  const { res, data } = await post(cfg, '/Authorize', {
    Login: cfg.login,
    Password: cfg.password,
  });
  const token = str((data?.Data as { Token?: string } | undefined)?.Token);
  if (!res.ok || !token) {
    throw new Error(errorText(data, res.status, 'Authorize'));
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
  operationType?: number;
  /** Change handed back to the guest, in tenge. */
  change?: number;
}): Promise<WebkassaCheckResult> {
  const { cfg } = params;
  const { res, data } = await post(cfg, cfg.checkPath || DEFAULT_PATHS.check, {
    Token: params.token,
    CashboxUniqueNumber: cfg.cashboxUniqueNumber,
    OperationType: params.operationType ?? WEBKASSA_OPERATION_SALE,
    Positions: params.positions,
    Payments: params.payments,
    Change: params.change ?? 0,
    ExternalCheckNumber: params.externalCheckNumber,
    ExternalOrderNumber: params.externalOrderNumber,
  });

  if (!res.ok || data?.Errors?.length) {
    return {
      ok: false,
      error: errorText(data, res.status, 'Check'),
      raw: data,
    };
  }

  const d = (data?.Data ?? {}) as Record<string, unknown>;
  const cashbox = (d.Cashbox ?? {}) as Record<string, unknown>;
  const ofd = (cashbox.Ofd ?? {}) as Record<string, unknown>;
  const taxPayer = (cashbox.TaxPayer ?? d.TaxPayer ?? {}) as Record<
    string,
    unknown
  >;

  return {
    ok: true,
    checkNumber:
      str(d.CheckNumber) ??
      str(d.CheckOrderNumber) ??
      params.externalCheckNumber,
    ticketUrl: str(d.TicketUrl),
    ticketPrintUrl: str(d.TicketPrintUrl),
    shiftNumber: str(d.ShiftNumber),
    dateTime: str(d.DateTime),
    fiscalSign: str(d.FiscalSign) ?? str(d.CheckSign),
    cashboxRegistrationNumber: str(cashbox.RegistrationNumber),
    cashboxIdentityNumber:
      str(cashbox.IdentityNumber) ?? str(cashbox.UniqueNumber),
    ofdName: str(ofd.Name),
    taxPayerName: str(taxPayer.Name),
    taxPayerBin: str(taxPayer.Bin) ?? str(taxPayer.Iin),
    raw: data,
  };
}

/** Close the fiscal shift on the cash register. This is what reaches the OFD. */
export async function webkassaZReport(params: {
  cfg: WebkassaConfig;
  token: string;
}): Promise<WebkassaReportResult> {
  const { cfg } = params;
  const { res, data } = await post(
    cfg,
    cfg.zReportPath || DEFAULT_PATHS.zReport,
    {
      Token: params.token,
      CashboxUniqueNumber: cfg.cashboxUniqueNumber,
    },
  );
  if (!res.ok || data?.Errors?.length) {
    return {
      ok: false,
      error: errorText(data, res.status, 'ZReport'),
      raw: data,
    };
  }
  const d = (data?.Data ?? {}) as Record<string, unknown>;
  return {
    ok: true,
    reportNumber: str(d.ReportNumber) ?? str(d.ZReportNumber),
    shiftNumber: str(d.ShiftNumber),
    ticketUrl: str(d.TicketUrl),
    raw: data,
  };
}

/** Interim totals; does not close the shift. */
export async function webkassaXReport(params: {
  cfg: WebkassaConfig;
  token: string;
}): Promise<WebkassaReportResult> {
  const { cfg } = params;
  const { res, data } = await post(
    cfg,
    cfg.xReportPath || DEFAULT_PATHS.xReport,
    {
      Token: params.token,
      CashboxUniqueNumber: cfg.cashboxUniqueNumber,
    },
  );
  if (!res.ok || data?.Errors?.length) {
    return {
      ok: false,
      error: errorText(data, res.status, 'XReport'),
      raw: data,
    };
  }
  const d = (data?.Data ?? {}) as Record<string, unknown>;
  return {
    ok: true,
    reportNumber: str(d.ReportNumber),
    shiftNumber: str(d.ShiftNumber),
    ticketUrl: str(d.TicketUrl),
    raw: data,
  };
}

/**
 * Mirror a drawer deposit/withdrawal to the register, so the cash line of the
 * Z-report matches what the POS counted.
 */
export async function webkassaMoneyOperation(params: {
  cfg: WebkassaConfig;
  token: string;
  operationType: number;
  /** Amount in tenge. */
  sum: number;
  externalCheckNumber?: string;
}): Promise<WebkassaReportResult> {
  const { cfg } = params;
  const { res, data } = await post(
    cfg,
    cfg.moneyOperationPath || DEFAULT_PATHS.moneyOperation,
    {
      Token: params.token,
      CashboxUniqueNumber: cfg.cashboxUniqueNumber,
      OperationType: params.operationType,
      Sum: params.sum,
      ...(params.externalCheckNumber
        ? { ExternalCheckNumber: params.externalCheckNumber }
        : {}),
    },
  );
  if (!res.ok || data?.Errors?.length) {
    return {
      ok: false,
      error: errorText(data, res.status, 'MoneyOperation'),
      raw: data,
    };
  }
  const d = (data?.Data ?? {}) as Record<string, unknown>;
  return { ok: true, reportNumber: str(d.CheckNumber), raw: data };
}
