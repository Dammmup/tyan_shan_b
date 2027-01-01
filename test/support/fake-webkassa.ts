import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';

type Mode =
  | 'ok'
  /** The service answers that it is down. */
  | 'down'
  /** Accepts the connection and never answers. */
  | 'silent'
  /** Does what it is asked, but the answer is lost on the way. */
  | 'lost-answer';

interface Document {
  kind: 'sale' | 'refund' | 'cash' | 'z';
  external?: string;
  total: number;
  body: any;
}

const money = (n: number) => Math.round(n * 100);

/**
 * Stands in for the Webkassa register: checks requests the way the documented
 * API does and keeps what it accepted.
 */
export class FakeWebkassa {
  mode: Mode = 'ok';
  /** The fiscal shift has been open for over a day. */
  tired = false;
  shiftOpen = false;
  readonly accepted: Document[] = [];
  readonly rejected: string[] = [];
  private constructor(private readonly server: Server) {}

  static async start(): Promise<FakeWebkassa> {
    const server = createServer();
    const fake = new FakeWebkassa(server);
    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      let raw = '';
      req.on('data', (chunk) => (raw += String(chunk)));
      req.on('end', () => fake.handle(req, res, raw));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    return fake;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  reset(): void {
    this.mode = 'ok';
    this.tired = false;
    this.shiftOpen = false;
    this.accepted.length = 0;
    this.rejected.length = 0;
  }

  kinds(): string[] {
    return this.accepted.map((d) => d.kind);
  }

  private handle(req: IncomingMessage, res: ServerResponse, raw: string): void {
    const reply = (body: unknown) => {
      if (this.mode === 'lost-answer' && !req.url?.endsWith('/Authorize')) {
        req.socket.destroy();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    };
    const refuse = (Code: number, Text: string) => {
      this.rejected.push(Text);
      reply({ Errors: [{ Code, Text }] });
    };
    if (this.mode === 'silent') return;
    if (this.mode === 'down') return refuse(505, 'Сервис недоступен');
    if (req.headers['x-api-key'] !== 'test-key') {
      res.statusCode = 401;
      return reply({});
    }
    const body = JSON.parse(raw || '{}');
    const path = (req.url ?? '').toLowerCase();
    if (path === '/api/v4/authorize') return reply({ Data: { Token: 'tok' } });
    if (body.Token !== 'tok') return refuse(3, 'Не авторизован');
    if (body.CashboxUniqueNumber !== 'BOX') return refuse(5, 'Нет такой кассы');

    if (path === '/api/v4/zreport') {
      if (!this.shiftOpen) return refuse(13, 'Смена не открыта');
      this.shiftOpen = false;
      this.tired = false;
      this.accepted.push({ kind: 'z', total: 0, body });
      return reply({ Data: { ReportNumber: 7, ShiftNumber: 3 } });
    }
    if (path === '/api/v4/check') return this.check(body, reply, refuse);
    if (path === '/api/v4/moneyoperation') {
      if (this.known(body.ExternalCheckNumber)) return refuse(14, 'Дубликат');
      this.shiftOpen = true;
      this.accepted.push({
        kind: 'cash',
        external: body.ExternalCheckNumber,
        total: body.OperationType === 0 ? body.Sum : -body.Sum,
        body,
      });
      return reply({ Data: {} });
    }
    if (path === '/api/v4/ticket/getticketbyexternalchecknumber') {
      const found = this.known(body.ExternalCheckNumber);
      return found
        ? reply({ Data: this.ticket(found) })
        : refuse(15, 'Чек не найден');
    }
    if (path === '/api/v4/ticket/printformat') {
      return reply({
        Data: {
          Lines: [
            { Order: 1, Type: 0, Value: 'ФИСКАЛДЫ ЧЕК / ФИСКАЛЬНЫЙ ЧЕК' },
            { Order: 2, Type: 2, Value: 'https://consumer.test/1' },
          ],
        },
      });
    }
    res.statusCode = 404;
    return reply({});
  }

  private known(external: string): Document | undefined {
    return this.accepted.find((d) => d.external === external);
  }

  private check(
    body: any,
    reply: (b: unknown) => void,
    refuse: (code: number, text: string) => void,
  ): void {
    if (this.tired) return refuse(11, 'Смена длится больше 24 часов');
    if (this.known(body.ExternalCheckNumber)) return refuse(14, 'Дубликат');
    const lines = body.Positions as any[];
    let total = 0;
    for (const p of lines) {
      const sum =
        p.Count * money(p.Price) - money(p.Discount) + money(p.Markup);
      const tax =
        p.TaxType === 100
          ? Math.round((sum * p.TaxPercent) / (100 + p.TaxPercent))
          : 0;
      if (Math.abs(tax - money(p.Tax)) > 1) {
        return refuse(9, 'Неверная сумма НДС');
      }
      if (!p.PositionName || !p.UnitCode) return refuse(9, 'Позиция не полна');
      total += sum;
    }
    for (const m of body.TicketModifiers ?? []) {
      total += (m.Type === 2 ? 1 : -1) * money(m.Sum);
    }
    const paid = (body.Payments as any[]).reduce((s, p) => s + money(p.Sum), 0);
    if (total <= 0) return refuse(9, 'Сумма чека должна быть больше 0');
    if (total !== paid) return refuse(9, `Чек ${total}, оплата ${paid}`);
    const refund = body.OperationType === 3;
    if (refund) {
      const basis = body.returnBasisDetails;
      const original = this.accepted.find(
        (d) => d.kind === 'sale' && this.number(d) === basis?.checkNumber,
      );
      if (!original) return refuse(16, 'Нет чека-основания');
      if (money(basis.total) !== original.total) {
        return refuse(16, 'Сумма чека-основания не совпадает');
      }
    }
    this.shiftOpen = true;
    const document: Document = {
      kind: refund ? 'refund' : 'sale',
      external: body.ExternalCheckNumber,
      total,
      body,
    };
    this.accepted.push(document);
    reply({ Data: this.ticket(document) });
  }

  private number(d: Document): string {
    return String(1000 + this.accepted.indexOf(d));
  }

  private ticket(d: Document) {
    return {
      CheckNumber: this.number(d),
      ShiftNumber: 3,
      DateTime: '01.01.2027 12:00:00',
      Total: d.total / 100,
      Cashbox: {
        UniqueNumber: 'BOX',
        RegistrationNumber: 'RNM-1',
        Ofd: { Name: 'ОФД' },
      },
      Organization: { TaxPayerName: 'ТОО Тест', TaxPayerIN: '000000000000' },
      TicketUrl: 'https://consumer.test/1',
    };
  }
}
