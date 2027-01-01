/**
 * Webkassa (KZ) HTTP client, API v4.
 *
 * Written against the integrators' documentation for protocol 2.0.4
 * (documenter.getpostman.com/view/48749526/2sBXc8o3JF, December 2026). Paths can
 * be overridden in the restaurant's fiscal settings if a cabinet differs.
 */
export type WebkassaConfig = {
  /** Host of the cabinet, e.g. https://devkkm.webkassa.kz */
  apiUrl: string;
  login: string;
  password: string;
  cashboxUniqueNumber: string;
  /** Issued by Webkassa to the integrator; every request needs it. */
  apiKey: string;
  checkPath?: string;
  zReportPath?: string;
  xReportPath?: string;
  moneyOperationPath?: string;
  /** How long to wait for an answer before treating it as no connection. */
  timeoutMs?: number;
};

/** 0 = not subject to VAT, 100 = VAT. */
export const TAX_TYPE_NONE = 0;
export const TAX_TYPE_VAT = 100;

/** 0 = goods, 1 = work, 2 = service. */
export const POSITION_GOODS = 0;
export const POSITION_SERVICE = 2;

/** Piece. */
export const UNIT_PIECE = 796;

/** Keep two decimals: our totals are already exact, nothing may be re-rounded. */
export const ROUND_TWO_DECIMALS = 0;

export const PAYMENT_CASH = 0;
export const PAYMENT_CARD = 1;
export const PAYMENT_MOBILE = 4;

export type WebkassaPosition = {
  Count: number;
  Price: number;
  Discount: number;
  Markup: number;
  TaxType: number;
  TaxPercent: number;
  /** VAT inside the position, in tenge. */
  Tax: number;
  PositionName: string;
  PositionType: number;
  UnitCode: number;
};

/** Discount (1) or markup (2) on the whole receipt. */
export type WebkassaModifier = {
  Sum: number;
  Text: string;
  Type: 1 | 2;
  TaxType: number;
  TaxPercent: number;
  Tax: number;
};

export type WebkassaPayment = { PaymentType: number; Sum: number };

export type ReturnBasis = {
  dateTime: string;
  total: number;
  checkNumber: string;
  registrationNumber: string;
  isOffline: boolean;
};

/** 2 = sale, 3 = refund (Webkassa OperationType). */
export const WEBKASSA_OPERATION_SALE = 2;
export const WEBKASSA_OPERATION_REFUND = 3;

/** 0 = deposit into the drawer, 1 = withdrawal (Webkassa OperationType). */
export const WEBKASSA_MONEY_DEPOSIT = 0;
export const WEBKASSA_MONEY_WITHDRAWAL = 1;

export const WEBKASSA_ERROR = {
  SESSION_EXPIRED: 2,
  NOT_AUTHORIZED: 3,
  SHIFT_OVER_24H: 11,
  SHIFT_ALREADY_CLOSED: 12,
  NO_OPEN_SHIFT: 13,
  DUPLICATE_EXTERNAL_NUMBER: 14,
  UNAVAILABLE: 505,
} as const;

export type PrintLine = {
  kind: 'text' | 'qr' | 'image';
  value: string;
  bold: boolean;
};

export type WebkassaTicket = {
  /** The fiscal sign («ФП»). */
  checkNumber: string;
  /** Sequence number within the shift. */
  checkOrderNumber?: string;
  shiftNumber?: string;
  dateTime?: string;
  offline: boolean;
  total?: number;
  registrationNumber?: string;
  uniqueNumber?: string;
  identityNumber?: string;
  address?: string;
  addressKz?: string;
  ofdName?: string;
  ofdNameKz?: string;
  ofdHost?: string;
  taxPayerName?: string;
  taxPayerBin?: string;
  ticketUrl?: string;
  ticketPrintUrl?: string;
  /** Ready-made receipt in Kazakh and Russian, when the provider returns it. */
  printLines: PrintLine[];
};

export type WebkassaReport = {
  reportNumber?: string;
  shiftNumber?: string;
};

/**
 * `offline`  — no answer, or the service is down: send the same thing again.
 * `rejected` — the service answered no: sending it again changes nothing.
 */
export class WebkassaError extends Error {
  constructor(
    message: string,
    readonly kind: 'offline' | 'rejected',
    readonly code?: number,
  ) {
    super(message);
    this.name = 'WebkassaError';
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const PATHS = {
  authorize: '/api/v4/Authorize',
  check: '/api/v4/check',
  zReport: '/api/v4/ZReport',
  xReport: '/api/v4/XReport',
  moneyOperation: '/api/v4/MoneyOperation',
  ticketByExternalNumber: '/api/v4/Ticket/GetTicketByExternalCheckNumber',
  printFormat: '/api/v4/Ticket/PrintFormat',
};

type Json = Record<string, unknown>;
type Envelope = {
  Data?: Json | null;
  Errors?: Array<{ Text?: string; Code?: number }> | null;
};

const str = (v: unknown): string | undefined =>
  typeof v === 'string' || typeof v === 'number'
    ? String(v) || undefined
    : undefined;
const obj = (v: unknown): Json =>
  v && typeof v === 'object' ? (v as Json) : {};

/** Older settings were saved with `/api` on the end, overrides without it. */
export function endpoint(
  cfg: WebkassaConfig,
  fallback: string,
  override?: string,
): string {
  const host = cfg.apiUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/api(\/v\d+)?$/, '');
  const custom = override?.trim();
  if (!custom) return host + fallback;
  const path = custom.startsWith('/') ? custom : `/${custom}`;
  return host + (path.startsWith('/api') ? path : `/api${path}`);
}

export class WebkassaClient {
  private token: { value: string; issuedAt: number } | null = null;

  constructor(private readonly cfg: WebkassaConfig) {}

  /** POST with the session token; a stale session is renewed once. */
  private async call(path: string, body: Json): Promise<Json> {
    try {
      return await this.post(path, { Token: await this.session(), ...body });
    } catch (e) {
      const expired =
        e instanceof WebkassaError &&
        (e.code === WEBKASSA_ERROR.SESSION_EXPIRED ||
          e.code === WEBKASSA_ERROR.NOT_AUTHORIZED);
      if (!expired) throw e;
      this.token = null;
      return this.post(path, { Token: await this.session(), ...body });
    }
  }

  private async session(): Promise<string> {
    if (this.token && Date.now() - this.token.issuedAt < TOKEN_TTL_MS) {
      return this.token.value;
    }
    const data = await this.post(endpoint(this.cfg, PATHS.authorize), {
      Login: this.cfg.login,
      Password: this.cfg.password,
    });
    const value = str(data.Token);
    if (!value) {
      throw new WebkassaError('Webkassa не выдала сессию', 'rejected');
    }
    this.token = { value, issuedAt: Date.now() };
    return value;
  }

  private async post(url: string, body: Json): Promise<Json> {
    let res: Response;
    let envelope: Envelope;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.cfg.apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
      envelope = (await res.json().catch(() => null)) as Envelope;
    } catch {
      throw new WebkassaError('Нет связи с Webkassa', 'offline');
    }
    const error = envelope?.Errors?.[0];
    if (error) {
      const code = error.Code;
      const down = code === WEBKASSA_ERROR.UNAVAILABLE || code === -1;
      throw new WebkassaError(
        `${code !== undefined ? `[${code}] ` : ''}${error.Text?.trim() || 'Webkassa отклонила запрос'}`,
        down ? 'offline' : 'rejected',
        code,
      );
    }
    if (res.status === 401 || res.status === 403) {
      throw new WebkassaError(
        'Webkassa не приняла ключ API. Проверьте его в настройках.',
        'rejected',
      );
    }
    if (!res.ok || !envelope) {
      throw new WebkassaError(
        `Webkassa ответила ошибкой ${res.status}`,
        res.status >= 500 || !envelope ? 'offline' : 'rejected',
      );
    }
    return obj(envelope.Data);
  }

  async check(params: {
    operationType: number;
    positions: WebkassaPosition[];
    modifiers: WebkassaModifier[];
    payments: WebkassaPayment[];
    externalCheckNumber: string;
    externalOrderNumber: string;
    returnBasis?: ReturnBasis;
  }): Promise<WebkassaTicket> {
    const data = await this.call(
      endpoint(this.cfg, PATHS.check, this.cfg.checkPath),
      {
        CashboxUniqueNumber: this.cfg.cashboxUniqueNumber,
        OperationType: params.operationType,
        Positions: params.positions,
        ...(params.modifiers.length
          ? { TicketModifiers: params.modifiers }
          : {}),
        Payments: params.payments,
        // Tenders equal the total exactly, so there is never change to report.
        Change: 0,
        RoundType: ROUND_TWO_DECIMALS,
        ExternalCheckNumber: params.externalCheckNumber,
        ExternalOrderNumber: params.externalOrderNumber,
        ...(params.returnBasis
          ? { returnBasisDetails: params.returnBasis }
          : {}),
      },
    );
    return parseTicket(data, params.externalCheckNumber);
  }

  /** The receipt we already sent, when the answer to it was lost. */
  async ticketByExternalNumber(externalCheckNumber: string) {
    const data = await this.call(
      endpoint(this.cfg, PATHS.ticketByExternalNumber),
      {
        CashboxUniqueNumber: this.cfg.cashboxUniqueNumber,
        ExternalCheckNumber: externalCheckNumber,
      },
    );
    return parseTicket(data, externalCheckNumber);
  }

  /** The provider's own bilingual layout of a receipt, 80 mm paper. */
  async printFormat(externalCheckNumber: string): Promise<PrintLine[]> {
    const data = await this.call(endpoint(this.cfg, PATHS.printFormat), {
      CashboxUniqueNumber: this.cfg.cashboxUniqueNumber,
      ExternalCheckNumber: externalCheckNumber,
      PaperKind: 0,
    });
    return parsePrintLines(data.Lines);
  }

  /** Close the fiscal shift on the register. This is what reaches the OFD. */
  zReport(): Promise<WebkassaReport> {
    return this.report(PATHS.zReport, this.cfg.zReportPath);
  }

  /** Interim totals; does not close the shift. */
  xReport(): Promise<WebkassaReport> {
    return this.report(PATHS.xReport, this.cfg.xReportPath);
  }

  private async report(
    path: string,
    override?: string,
  ): Promise<WebkassaReport> {
    const data = await this.call(endpoint(this.cfg, path, override), {
      CashboxUniqueNumber: this.cfg.cashboxUniqueNumber,
    });
    return {
      reportNumber: str(data.ReportNumber),
      shiftNumber: str(data.ShiftNumber),
    };
  }

  /** Mirror cash put into or taken out of the drawer. */
  async moneyOperation(params: {
    operationType: number;
    /** Amount in tenge. */
    sum: number;
    externalCheckNumber: string;
  }): Promise<void> {
    await this.call(
      endpoint(this.cfg, PATHS.moneyOperation, this.cfg.moneyOperationPath),
      {
        CashboxUniqueNumber: this.cfg.cashboxUniqueNumber,
        OperationType: params.operationType,
        Sum: params.sum,
        ExternalCheckNumber: params.externalCheckNumber,
      },
    );
  }
}

function parsePrintLines(raw: unknown): PrintLine[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) => obj(entry))
    .sort((a, b) => Number(a.Order ?? 0) - Number(b.Order ?? 0))
    .map((line) => ({
      kind: line.Type === 2 ? 'qr' : line.Type === 1 ? 'image' : 'text',
      value: typeof line.Value === 'string' ? line.Value : '',
      bold: line.Style === 1,
    }));
}

function parseTicket(data: Json, externalCheckNumber: string): WebkassaTicket {
  const cashbox = obj(data.Cashbox);
  const ofd = obj(cashbox.Ofd);
  const org = obj(data.Organization);
  return {
    checkNumber: str(data.CheckNumber) ?? externalCheckNumber,
    checkOrderNumber: str(data.CheckOrderNumber),
    shiftNumber: str(data.ShiftNumber),
    dateTime: str(data.DateTime),
    offline: data.OfflineMode === true,
    total: typeof data.Total === 'number' ? data.Total : undefined,
    registrationNumber: str(cashbox.RegistrationNumber),
    uniqueNumber: str(cashbox.UniqueNumber),
    identityNumber: str(cashbox.IdentityNumber),
    address: str(cashbox.Address),
    addressKz: str(cashbox.AddressKz),
    ofdName: str(ofd.Name),
    ofdNameKz: str(ofd.NameKz),
    ofdHost: str(ofd.Host),
    taxPayerName: str(org.TaxPayerName),
    taxPayerBin: str(org.TaxPayerIN),
    ticketUrl: str(data.TicketUrl),
    ticketPrintUrl: str(data.TicketPrintUrl),
    printLines: parsePrintLines(data.TicketPrintFormat),
  };
}
