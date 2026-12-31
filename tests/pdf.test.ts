/** Where the PDF export puts its words. The widths are those of the standard PDF fonts, in thousandths of the size. */
import { expect, it } from 'vitest';
import { inflateSync } from 'node:zlib';
import { exportPdf } from '../src/io/pdf';
import { createPresentation, createTextBox, paragraph } from '../src/model/defaults';
import type { RunStyle } from '../src/model/types';

async function words(text: string, width: number, style: RunStyle) {
  const doc = createPresentation(), box = createTextBox(100, 100, width, 200);
  box.text.paragraphs = [paragraph(text, style)];
  box.text.insets = [0, 0, 0, 0];
  doc.slides[0].elements = [box];
  const pdf = Buffer.from(await (await exportPdf(doc)).blob.arrayBuffer()).toString('latin1');
  const page = [...pdf.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)].map((stream) => {
    try { return inflateSync(Buffer.from(stream[1], 'latin1')).toString('latin1'); } catch { return ''; }
  }).find((content) => content.includes('Tj'))!;
  return [...page.matchAll(/BT\n([\s\S]*?)ET/g)].map(([, block]) => {
    const [, x, y] = /([\d.-]+) ([\d.-]+) T[dm]\n/.exec(block)!;
    return { text: /\((.*)\) Tj/.exec(block)![1], x: Number(x), y: Number(y) };
  });
}

it('puts one space between words', async () => {
  // Pixels are 0.75 points: 40 pt are 53 pixels in jsPDF, which are 39.75 pt.
  const [first, second] = await words('Household plan', 800, { size: 40, bold: true, font: 'Roboto' });
  expect([first.text, second.text]).toEqual(['Household', 'plan']);
  // H o u s e h o l d and the space of Helvetica Bold.
  // The table of jsPDF is a little rounded.
  expect(Math.abs(second.x - first.x - (722 + 611 + 611 + 556 + 556 + 611 + 611 + 278 + 611 + 278) / 1000 * 39.75)).toBeLessThan(1);
  const fixed = await words('To AVA from WAVE', 800, { size: 18, font: 'Courier New' });
  expect(fixed.map((word) => word.text)).toEqual(['To', 'AVA', 'from', 'WAVE']);
  expect(fixed.slice(1).map((word) => word.x - fixed[0].x)).toEqual([3, 7, 12].map((letters) => expect.closeTo(letters * 0.6 * 18, 1)));
  // Pairs like AV stand at their full widths, because the export does not move them together.
  const [pair, after] = await words('AVAVAV x', 800, { size: 18, font: 'Arial' });
  expect(Math.abs(after.x - pair.x - (6 * 667 + 278) / 1000 * 18)).toBeLessThan(1);
});

it('wraps text where it no longer fits', async () => {
  // 20 letters of 14.4 pixels are 288 pixels wide.
  const lines = async (width: number) => new Set((await words('Fourteen and letters', width, { size: 18, font: 'Courier New' })).map((word) => word.y)).size;
  expect(await lines(290)).toBe(1);
  expect(await lines(286)).toBe(2);
});
