import { formatTenge, tiynsToTengeDisplay } from '../../common/utils/money';
import { PAPER_COLUMNS, spread, wrapLine } from '../../common/utils/paper';
import type { TenderSums } from '../../common/utils/payments';
import type { RichLine } from '../printers/print-queue.service';
import {
  PAYMENT_CARD,
  PAYMENT_CASH,
  PAYMENT_MOBILE,
  POSITION_GOODS,
  POSITION_SERVICE,
  TAX_TYPE_NONE,
  TAX_TYPE_VAT,
  UNIT_PIECE,
  WebkassaModifier,
  WebkassaPayment,
  WebkassaPosition,
  WebkassaTicket,
} from './webkassa.client';

export interface ReceiptLine {
  name: string;
  quantity: number;
  priceTiyns: number;
  /** Taken off or added to this line, in tiyns. */
  discountTiyns?: number;
  markupTiyns?: number;
  service?: boolean;
}

export interface ReceiptModifier {
  kind: 'discount' | 'markup';
  text: string;
  textKz: string;
  amountTiyns: number;
}

/** A receipt in our own terms, before it is turned into anyone's format. */
export interface Receipt extends TenderSums {
  refund: boolean;
  lines: ReceiptLine[];
  modifiers: ReceiptModifier[];
}

export interface VatRule {
  enabled: boolean;
  percent: number;
}

/** VAT that is already inside an amount, to the tiyn. */
export function vatInside(amountTiyns: number, percent: number): number {
  return Math.round((amountTiyns * percent) / (100 + percent));
}

export function lineTotal(line: ReceiptLine): number {
  return (
    line.quantity * line.priceTiyns -
    (line.discountTiyns ?? 0) +
    (line.markupTiyns ?? 0)
  );
}

export function receiptTotal(receipt: Receipt): number {
  return (
    receipt.lines.reduce((sum, l) => sum + lineTotal(l), 0) +
    receipt.modifiers.reduce(
      (sum, m) => sum + (m.kind === 'markup' ? m.amountTiyns : -m.amountTiyns),
      0,
    )
  );
}

export function receiptVat(receipt: Receipt, vat: VatRule): number {
  if (!vat.enabled) return 0;
  return (
    receipt.lines.reduce(
      (sum, l) => sum + vatInside(lineTotal(l), vat.percent),
      0,
    ) +
    receipt.modifiers.reduce((sum, m) => {
      const tax = vatInside(m.amountTiyns, vat.percent);
      return sum + (m.kind === 'markup' ? tax : -tax);
    }, 0)
  );
}

const tenge = tiynsToTengeDisplay;

export function toWebkassa(
  receipt: Receipt,
  vat: VatRule,
): {
  positions: WebkassaPosition[];
  modifiers: WebkassaModifier[];
  payments: WebkassaPayment[];
} {
  const tax = (amountTiyns: number) => ({
    TaxType: vat.enabled ? TAX_TYPE_VAT : TAX_TYPE_NONE,
    TaxPercent: vat.enabled ? vat.percent : 0,
    Tax: vat.enabled ? tenge(vatInside(amountTiyns, vat.percent)) : 0,
  });
  return {
    positions: receipt.lines.map((l) => ({
      Count: l.quantity,
      Price: tenge(l.priceTiyns),
      Discount: tenge(l.discountTiyns ?? 0),
      Markup: tenge(l.markupTiyns ?? 0),
      ...tax(lineTotal(l)),
      PositionName: l.name.slice(0, 256),
      PositionType: l.service ? POSITION_SERVICE : POSITION_GOODS,
      UnitCode: UNIT_PIECE,
    })),
    modifiers: receipt.modifiers.map((m) => ({
      Sum: tenge(m.amountTiyns),
      Text: m.text,
      Type: m.kind === 'discount' ? 1 : 2,
      ...tax(m.amountTiyns),
    })),
    payments: [
      { PaymentType: PAYMENT_CASH, Sum: tenge(receipt.cashTiyns) },
      { PaymentType: PAYMENT_CARD, Sum: tenge(receipt.cardTiyns) },
      { PaymentType: PAYMENT_MOBILE, Sum: tenge(receipt.qrTiyns ?? 0) },
    ].filter((p) => p.Sum > 0),
  };
}

const RULE = '-'.repeat(PAPER_COLUMNS);

/**
 * Our own layout of a receipt, in Kazakh and Russian: the non-fiscal slip, and
 * the stand-in when the provider's layout cannot be fetched.
 */
export function layoutReceipt(input: {
  receipt: Receipt;
  vat: VatRule;
  cafeName: string;
  address?: string;
  orderNumber: string;
  tableName?: string;
  cashierName?: string;
  /** Present once the OFD has accepted the receipt. */
  ticket?: Partial<WebkassaTicket>;
  /** Printed instead of «Фискальный чек» when there is no ticket. */
  notice?: string[];
  /** Part of the total that was taken earlier as a deposit. */
  depositTiyns?: number;
  receivedCashTiyns?: number | null;
  changeTiyns?: number;
  printedAt: string;
}): RichLine[] {
  const { receipt, vat, ticket: t } = input;
  const out: RichLine[] = [];
  const print = (lines: string[], bold = false) =>
    lines.forEach((value) => out.push({ kind: 'text', value, bold }));
  const text = (value: string, bold = false) => print(wrapLine(value), bold);
  const row = (label: string, amountTiyns: number, bold = false) =>
    print(spread(`${label}:`, formatTenge(amountTiyns)), bold);

  text(t?.taxPayerName || input.cafeName, true);
  if (t?.taxPayerBin) text(`ЖСН/БСН / ИИН/БИН: ${t.taxPayerBin}`);
  if (t?.addressKz) text(t.addressKz);
  const address = t?.address || input.address;
  if (address) text(address);
  if (input.notice) input.notice.forEach((n) => text(n, true));
  else text('ФИСКАЛДЫ ЧЕК / ФИСКАЛЬНЫЙ ЧЕК', true);
  text(
    `${receipt.refund ? 'САТУДЫ ҚАЙТАРУ / ВОЗВРАТ ПРОДАЖИ' : 'САТУ / ПРОДАЖА'}${t?.checkOrderNumber ? ` №${t.checkOrderNumber}` : ''}`,
  );
  if (t?.shiftNumber) text(`Ауысым / Смена: ${t.shiftNumber}`);
  text(`Тапсырыс / Заказ: ${input.orderNumber}`);
  if (input.tableName) {
    text(`Үстел / Стол: ${input.tableName.replace(/^стол\s+/i, '')}`);
  }
  if (input.cashierName) text(`Кассир: ${input.cashierName}`);
  text(RULE);

  receipt.lines.forEach((l, i) => {
    text(`${i + 1}. ${l.name}`);
    text(`   ${l.quantity} дана/шт × ${formatTenge(l.priceTiyns)}`);
    if (l.discountTiyns) row('   Жеңілдік/Скидка', -l.discountTiyns);
    if (l.markupTiyns) row('   Қызмет көрсету/Обслуживание', l.markupTiyns);
    row('   Құны/Стоимость', lineTotal(l));
  });
  text(RULE);
  for (const m of receipt.modifiers) {
    row(
      `${m.textKz} / ${m.text}`,
      m.kind === 'discount' ? -m.amountTiyns : m.amountTiyns,
    );
  }
  row('БАРЛЫҒЫ / ИТОГО', receiptTotal(receipt), true);
  if (receipt.cashTiyns) row('Қолма-қол / Наличные', receipt.cashTiyns);
  if (receipt.cardTiyns) row('Банк картасы / Карта', receipt.cardTiyns);
  if (receipt.qrTiyns) {
    row('Мобильді төлем / Мобильный платёж', receipt.qrTiyns);
  }
  if (input.depositTiyns) {
    row('Оның ішінде алдын ала / В том числе предоплата', input.depositTiyns);
  }
  if (input.receivedCashTiyns)
    row('Алынды / Получено', input.receivedCashTiyns);
  if (input.changeTiyns) row('Қайтарым / Сдача', input.changeTiyns);
  if (vat.enabled) {
    row(`ҚҚС / НДС ${vat.percent}%`, receiptVat(receipt, vat));
  } else {
    text('ҚҚС-сыз / Без НДС');
  }
  text(RULE);

  print(spread('Уақыты / Время:', t?.dateTime ?? input.printedAt));
  if (t?.checkNumber) text(`ФБ / ФП: ${t.checkNumber}`);
  if (t?.registrationNumber) text(`КТН / РНМ: ${t.registrationNumber}`);
  if (t?.uniqueNumber) text(`КЗН / ЗНМ: ${t.uniqueNumber}`);
  if (t?.offline) text('ДЕРБЕС РЕЖИМ / АВТОНОМНЫЙ РЕЖИМ', true);
  if (t?.ofdNameKz) text(`ФДО: ${t.ofdNameKz}`);
  if (t?.ofdName) text(`ОФД: ${t.ofdName}`);
  if (t?.ofdHost) text(`Чекті тексеру / Проверка чека: ${t.ofdHost}`);
  if (t?.ticketUrl) out.push({ kind: 'qr', value: t.ticketUrl });
  return out;
}

/** For agents that only print text: a QR code becomes the address it holds. */
export function plainLines(lines: RichLine[]): string[] {
  return lines.map((l) => l.value);
}
