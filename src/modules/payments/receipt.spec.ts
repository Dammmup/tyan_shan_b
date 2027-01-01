import {
  layoutReceipt,
  Receipt,
  receiptTotal,
  receiptVat,
  toWebkassa,
  vatInside,
} from './receipt';

const receipt: Receipt = {
  refund: false,
  lines: [
    { name: 'Лагман', quantity: 2, priceTiyns: 250_000 },
    { name: 'Чай', quantity: 1, priceTiyns: 50_000 },
  ],
  modifiers: [
    {
      kind: 'discount',
      text: 'Скидка',
      textKz: 'Жеңілдік',
      amountTiyns: 55_000,
    },
    {
      kind: 'markup',
      text: 'Обслуживание',
      textKz: 'Қызмет көрсету',
      amountTiyns: 49_500,
    },
  ],
  cashTiyns: 300_000,
  cardTiyns: 244_500,
};
const vat = { enabled: true, percent: 16 };

describe('receipt', () => {
  it('takes VAT out of the amount, not on top of it', () => {
    expect(vatInside(116_00, 16)).toBe(16_00);
  });

  it('adds up to what was paid', () => {
    expect(receiptTotal(receipt)).toBe(receipt.cashTiyns + receipt.cardTiyns);
  });

  it('sends every line with its tax and the whole-bill discount apart', () => {
    const sent = toWebkassa(receipt, vat);
    expect(sent.positions[0]).toMatchObject({
      Count: 2,
      Price: 2500,
      TaxType: 100,
      TaxPercent: 16,
      Tax: 689.66,
    });
    expect(sent.modifiers.map((m) => [m.Type, m.Sum])).toEqual([
      [1, 550],
      [2, 495],
    ]);
    expect(sent.payments).toEqual([
      { PaymentType: 0, Sum: 3000 },
      { PaymentType: 1, Sum: 2445 },
    ]);
  });

  it('marks everything as not subject to VAT on the simplified regime', () => {
    const none = { enabled: false, percent: 16 };
    const sent = toWebkassa(receipt, none);
    expect(receiptVat(receipt, none)).toBe(0);
    expect(
      [...sent.positions, ...sent.modifiers].every(
        (p) => p.TaxType === 0 && p.Tax === 0,
      ),
    ).toBe(true);
  });

  it('prints in Kazakh and Russian with the requisites the law asks for', () => {
    const lines = layoutReceipt({
      receipt,
      vat,
      cafeName: 'Тянь-Шань',
      orderNumber: 'A1',
      printedAt: '01.01.2027 12:00',
      ticket: {
        checkNumber: '987654',
        registrationNumber: 'RNM',
        uniqueNumber: 'ZNM',
        taxPayerBin: 'BIN',
        ofdName: 'ОФД',
        ticketUrl: 'https://consumer.example/1',
      },
    });
    const text = lines.map((l) => l.value).join('\n');
    for (const part of [
      'ФИСКАЛЬНЫЙ ЧЕК',
      'НДС 16%',
      'ФП: 987654',
      'РНМ: RNM',
      'ЗНМ: ZNM',
      'ИИН/БИН: BIN',
    ]) {
      expect(text).toContain(part);
    }
    expect(text).toMatch(/БАРЛЫҒЫ \/ ИТОГО: +5 445 ₸/);
    expect(lines.at(-1)).toMatchObject({ kind: 'qr' });
    const wide = lines.filter((l) => l.kind === 'text' && l.value.length > 32);
    expect(wide).toEqual([]);
  });
});
