import { PAPER_COLUMNS, spread, wrapLine } from './paper';

describe('lines on paper', () => {
  it('break between words and keep the indent', () => {
    expect(wrapLine('   Баклажаны в кисло-сладком соусе с рисом')).toEqual([
      '   Баклажаны в кисло-сладком',
      '   соусе с рисом',
    ]);
  });

  it('cut only a word wider than the paper', () => {
    expect(wrapLine('x'.repeat(40)).map((l) => l.length)).toEqual([32, 8]);
  });

  it('put amounts against the right edge, whatever the label', () => {
    for (const label of ['Итого:', 'Мобильді төлем / Мобильный платёж:']) {
      const lines = spread(label, '12 000 ₸');
      expect(lines[lines.length - 1]).toHaveLength(PAPER_COLUMNS);
      expect(lines[lines.length - 1].endsWith(' 12 000 ₸')).toBe(true);
    }
  });

  it('give an amount a line of its own when it does not fit', () => {
    expect(spread('Чай ташкентский с мёдом', '11 890 ₸')).toEqual([
      'Чай ташкентский с мёдом 11 890 ₸',
    ]);
    expect(spread('Чай ташкентский с лимоном', '11 890 ₸')).toEqual([
      'Чай ташкентский с лимоном',
      '11 890 ₸'.padStart(PAPER_COLUMNS),
    ]);
  });
});
