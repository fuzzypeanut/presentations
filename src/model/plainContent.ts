/** Turns content of other applications into ordinary tables and pictures, for files of programs that do not know the element. */
import type { ContentTable } from '../../../sdk-typescript/src/content';
import { CELL_INSETS, fitTable, innerHeight, isContent, placedCells, type Shown } from './content';
import { createImage, createTextBox, paragraph, tableCell } from './defaults';
import type { Asset, ContentElement, Presentation, SlideElement, TableElement } from './types';

function ordinaryTable(table: ContentTable, w: number, h: number): Pick<TableElement, 'type' | 'colWidths' | 'rows' | 'borderColor' | 'borderWidth'> {
  const { font: size, columns, rows } = fitTable(table, w, h);
  const cell = (text: string, header = false, style = {}, align?: 'left' | 'center' | 'right') => {
    const made = tableCell('', { fill: header ? 'theme:lt2' : null });
    return { ...made, text: { ...made.text, insets: CELL_INSETS, defaults: { ...made.text.defaults, size },
      paragraphs: text.split('\n').map((line) => paragraph(line, style, align ? { align } : {})) } };
  };
  const grid = rows.map((height) => ({ h: height, cells: columns.map(() => cell('')) }));
  // A table on a slide has no merged cells, so the text stands in the first of them.
  for (const { cell: { text, header, bold, italic, align }, row, column } of placedCells(table)) {
    grid[row].cells[column] = cell(text, !!header, { ...(bold || header ? { bold: true } : {}), ...(italic ? { italic: true } : {}) }, align);
  }
  return { type: 'table', colWidths: columns, rows: grid, borderColor: '#bdc1c6', borderWidth: 1 };
}

/** The ordinary object in the place of the element, with the same id. A text stands there for what cannot be shown. */
function ordinary(e: ContentElement, shown: Shown | string): SlideElement {
  const { id, x, y, w, h, rotation, opacity, groupId, link, locked, flipH, flipV } = e;
  const common = { id, rotation, opacity, groupId, link, locked, name: e.name ?? e.alt };
  if (typeof shown === 'string') return { ...createTextBox(x, y, w, h, shown), ...common };
  if ('table' in shown) {
    const table = ordinaryTable(shown.table, w, innerHeight(e));
    return { ...common, ...table, x, y, w, h: table.rows.reduce((total, row) => total + row.h, 0) };
  }
  const { w: width, h: height } = shown.asset;
  const scale = Math.min(w / width, innerHeight(e) / height);
  return { ...createImage(shown.asset.id, x + (w - width * scale) / 2, y + (innerHeight(e) - height * scale) / 2, width * scale, height * scale), ...common, flipH, flipV };
}

/** `read` gives what this member sees now of a live element, or the text that stands in its place. */
export function withoutContent(doc: Presentation, read: (e: ContentElement) => Shown | string): Presentation {
  const assets: Record<string, Asset> = { ...doc.assets };
  const plain = <T extends { elements: SlideElement[] }>(page: T): T => (!page.elements.some(isContent) ? page : { ...page, elements: page.elements.map((e) => {
    if (!isContent(e)) return e;
    const own = e.picture && doc.assets[e.picture.assetId];
    const shown = e.live ? read(e) : e.table ? { table: e.table } : own ? { asset: own, scale: e.picture!.scale } : e.alt;
    if (typeof shown === 'object' && 'asset' in shown) assets[shown.asset.id] = shown.asset;
    return ordinary(e, shown);
  }) });
  const [slides, layouts, masters] = [doc.slides.map(plain), doc.layouts.map(plain), doc.masters.map(plain)];
  const same = [[slides, doc.slides], [layouts, doc.layouts], [masters, doc.masters]].every(([a, b]) => a.every((page, i) => page === b[i]));
  return same ? doc : { ...doc, slides, layouts, masters, assets };
}
