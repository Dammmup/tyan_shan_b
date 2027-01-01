/** Characters across 58 mm paper in the printer's ordinary font. */
export const PAPER_COLUMNS = 32;

/** Cut a line between words, keeping its indent; only a word wider than the
 * paper is cut in the middle. */
export function wrapLine(line: string, width = PAPER_COLUMNS): string[] {
  const indent = /^\s*/.exec(line)![0];
  const room = width - indent.length;
  const out: string[] = [];
  let current = '';
  for (let word of line.trim().split(' ')) {
    if (current && current.length + 1 + word.length <= room) {
      current += ` ${word}`;
      continue;
    }
    if (current) out.push(current);
    while (word.length > room) {
      out.push(word.slice(0, room));
      word = word.slice(room);
    }
    current = word;
  }
  out.push(current);
  return out.map((part) => indent + part);
}

/** A label on the left and its value against the right edge of the paper. */
export function spread(
  label: string,
  value: string,
  width = PAPER_COLUMNS,
): string[] {
  const lines = wrapLine(label, width);
  const last = lines[lines.length - 1];
  if (last.length + 1 + value.length > width) {
    return [...lines, value.padStart(width)];
  }
  return [...lines.slice(0, -1), last + value.padStart(width - last.length)];
}
