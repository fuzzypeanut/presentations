/**
 * The rules for content of another application (PRD 0101). A file, a member with another program and the clipboard can bring
 * anything, so an element that breaks a rule counts as unknown: it is kept, and nothing in it is shown.
 */
import { isDraft, original } from 'immer';
import {
  contentInterface, contentLabel, contentLimits, contentMajor, contentReference, contentTable,
  type Content, type ContentCell, type ContentTable,
} from '../../../sdk-typescript/src/content';
import { asOf } from '../../../sdk-typescript/src/content-sources';
import type { Asset, ContentElement, Presentation, SlideElement } from './types';
import { escapeHtml } from './util';

/** The space for the line below the content that names its source and its time. */
export const NOTE_HEIGHT = 16;
export const MIN_FONT = 6, MAX_FONT = 40;

// Objects of the document never change, so each is checked once.
const checkedTables = new WeakMap<object, boolean>();
const checked = new WeakMap<object, boolean>();

function validTable(table: ContentTable): boolean {
  let valid = checkedTables.get(table);
  if (valid === undefined) checkedTables.set(table, valid = !!contentTable(table));
  return valid;
}

function valid(e: ContentElement): boolean {
  if (e.interface !== contentInterface || e.major !== contentMajor || !contentLabel(e.source) || !contentReference(e.reference)) return false;
  if (typeof e.provider !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(e.provider)) return false;
  if (typeof e.alt !== 'string' || !e.alt.trim() || [...e.alt].length > contentLimits.description || /[\0-\x09\x0b-\x1f\x7f-\x9f]|\p{Cs}/u.test(e.alt)) return false;
  if (typeof e.live !== 'boolean' || typeof e.outdated !== 'boolean') return false;
  if (![e.x, e.y, e.w, e.h, e.rotation, e.opacity].every(Number.isFinite)) return false;
  if (e.live) return !e.outdated && [e.title, e.takenAt, e.table, e.picture].every((field) => field === null);
  if (!contentLabel(e.title) || typeof e.takenAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(e.takenAt) || Number.isNaN(Date.parse(e.takenAt))) return false;
  if (e.table) return e.picture === null && validTable(e.table);
  const { picture } = e;
  return e.table === null && !!picture && typeof picture.assetId === 'string' && picture.scale >= 1 && picture.scale <= 4;
}

export function isContent(value: SlideElement): value is ContentElement {
  if (value.type !== 'content') return false;
  const element = (isDraft(value) ? original(value) : value) as ContentElement;
  let known = checked.get(element);
  if (known === undefined) checked.set(element, known = valid(element));
  return known;
}

const pages = (doc: Presentation) => [...doc.slides, ...doc.layouts, ...doc.masters];
export const countContents = (doc: Presentation) =>
  pages(doc).reduce((count, page) => count + page.elements.filter((e) => e.type === 'content').length, 0);
export const liveContents = (doc: Presentation) => pages(doc).flatMap((page) => page.elements.filter((e): e is ContentElement => isContent(e) && e.live));

/** What an element shows: its own copy, or what this member sees of the source now. */
export type Shown = { table: ContentTable } | { asset: Asset; scale: number };

/** The copy that a fixed element keeps of an answer of the provider. The picture becomes a file of the presentation. */
export function fixedCopy(content: Content, assetId: string): { fields: Pick<ContentElement, 'live' | 'title' | 'takenAt' | 'outdated' | 'table' | 'picture'>; asset?: Asset } {
  const { name: title, takenAt, outdated } = content;
  const fields = { live: false, title, takenAt, outdated };
  if (content.kind === 'table') return { fields: { ...fields, table: content.table, picture: null } };
  return { fields: { ...fields, table: null, picture: { assetId, scale: content.picture.scale } }, asset: pictureAsset(content.picture, assetId) };
}

export function pictureAsset({ png, width, height }: { png: string; width: number; height: number }, id: string): Asset {
  return { id, mime: 'image/png', data: 'data:image/png;base64,' + png, w: width, h: height };
}

/** The name for a screen reader. */
export function contentName({ source, live, alt }: ContentElement, kind: 'table' | 'picture' | undefined, title: string | null): string {
  const what = kind === 'table' ? 'Table' : kind === 'picture' ? 'Picture' : 'Content';
  return `${live && kind ? 'Live ' + what.toLowerCase() : live ? 'Live content' : what} from ${source}: ${title ?? alt}`;
}

/** Cells as text with a tab between them, as programs exchange tables. */
export const tableText = (table: ContentTable) => table.rows.map((row) => row.map((cell) => cell.text.replace(/[\t\n]+/g, ' ')).join('\t')).join('\n');

/** A stored table for the clipboard of other programs. */
export function contentHtml(e: SlideElement): string {
  if (!isContent(e) || !e.table) return '';
  return '<table>' + e.table.rows.map((row) => '<tr>' + row.map(({ text, header, bold, italic, align, colspan, rowspan }) => {
    const tag = header ? 'th' : 'td';
    const span = (colspan ? ` colspan="${colspan}"` : '') + (rowspan ? ` rowspan="${rowspan}"` : '') + (align ? ` style="text-align:${align}"` : '');
    const inside = escapeHtml(text).replaceAll('\n', '<br>');
    return `<${tag}${span}>${bold ? '<b>' : ''}${italic ? '<i>' : ''}${inside}${italic ? '</i>' : ''}${bold ? '</b>' : ''}</${tag}>`;
  }).join('') + '</tr>').join('') + '</table>';
}

/* --------------------------------------------------- tables on a slide */

export interface PlacedCell { cell: ContentCell; row: number; column: number }
/** Each cell with its place in the grid. The contract says that they cover the grid once. */
export function placedCells(table: ContentTable): PlacedCell[] {
  const covered = new Array<number>(table.columns).fill(0);
  return table.rows.flatMap((cells, row) => {
    let column = 0;
    const placed = cells.map((cell) => {
      while (covered[column]) column++;
      const start = column;
      for (let i = 0; i < (cell.colspan ?? 1); i++) covered[column++] = cell.rowspan ?? 1;
      return { cell, row, column: start };
    });
    for (let i = 0; i < covered.length; i++) covered[i]--;
    return placed;
  });
}

export interface Fit {
  /** In points. */
  font: number;
  columns: number[];
  rows: number[];
  /** Whether all rows have their place. */
  whole: boolean;
}
export const CELL_INSETS: [number, number, number, number] = [2, 5, 2, 5];
/** A little more than the average letter, so that the text rather has too much room than too little. */
const LETTER = 0.6, LINE = 1.2, PX = 96 / 72;
/** The width of a letter in the line under the content, which has 10 pixels. */
const NOTE_LETTER = 6;

const fits = new WeakMap<ContentTable, Map<string, Fit>>();
/**
 * The largest text with which the table fits into `w` × `h`. It is worked out from the text alone, so that the table looks the
 * same for every member, in the slideshow and in files.
 */
export function fitTable(table: ContentTable, w: number, h: number, most = MAX_FONT): Fit {
  let known = fits.get(table);
  if (!known) fits.set(table, known = new Map());
  const key = [Math.round(w), Math.round(h), most].join();
  let fit = known.get(key);
  if (fit) return fit;
  const cells = placedCells(table).map(({ cell, row, column }) => ({
    row, column, colspan: cell.colspan ?? 1, rowspan: cell.rowspan ?? 1, lines: cell.text.split('\n').map((line) => line.length),
  }));
  // A column is as wide as its longest line, within reason. Long texts wrap.
  const weights = new Array<number>(table.columns).fill(4);
  for (const { column, colspan, lines } of cells) if (colspan === 1) weights[column] = Math.max(weights[column], Math.min(40, Math.max(...lines) + 2));
  const sum = weights.reduce((a, b) => a + b, 0);
  const columns = weights.map((weight) => (weight / sum) * w);
  for (let font = most; ; font = Math.max(MIN_FONT, font * 0.93)) {
    const letter = font * PX * LETTER, line = font * PX * LINE;
    const rows = new Array<number>(table.rows.length).fill(line + CELL_INSETS[0] + CELL_INSETS[2]);
    for (const { row, column, colspan, rowspan, lines } of cells) {
      let width = -CELL_INSETS[1] - CELL_INSETS[3];
      for (let i = column; i < column + colspan; i++) width += columns[i];
      const count = lines.reduce((total, length) => total + Math.max(1, Math.ceil((length * letter) / Math.max(1, width))), 0);
      const need = count * line + CELL_INSETS[0] + CELL_INSETS[2];
      let have = 0;
      for (let i = row; i < row + rowspan; i++) have += rows[i];
      if (need > have) rows[row + rowspan - 1] += need - have;
    }
    const whole = rows.reduce((a, b) => a + b, 0) <= h && Math.min(...columns) >= letter + CELL_INSETS[1] + CELL_INSETS[3];
    if (!whole && font > MIN_FONT) continue;
    fit = { font: Math.floor(font * 10) / 10, columns, rows, whole };
    break;
  }
  if (known.size > 20) known.clear(); // While somebody drags the corner.
  known.set(key, fit);
  return fit;
}

/** The place of the content in its element, above the note. */
export const innerHeight = (e: ContentElement) => Math.max(1, e.h - NOTE_HEIGHT);

/** The line under the content. The time comes before the name, which can be long. */
export const contentOrigin = ({ live, source }: { live: boolean; source: string }, from: { name: string; takenAt: string; outdated: boolean }) =>
  `${live ? 'Live from ' : ''}${source}, ${asOf(from)}: ${from.name}`;

/** The size for a new element on a slide, with room for the line under it, or null for a table that nobody could read there. */
export function newSize(shown: Shown, slide: { w: number; h: number }, origin: string): { w: number; h: number } | null {
  const [mostW, mostH] = [slide.w * 0.9, slide.h * 0.85 - NOTE_HEIGHT];
  const least = Math.min(mostW, 420, origin.length * NOTE_LETTER);
  if ('asset' in shown) {
    const [w, h] = [shown.asset.w / shown.scale, shown.asset.h / shown.scale];
    const fit = Math.min(1, mostW / w, mostH / h);
    return { w: Math.max(least, w * fit), h: Math.max(8, h * fit) + NOTE_HEIGHT };
  }
  const { table } = shown;
  const letters = placedCells(table).reduce((widths, { cell, column }) => {
    if ((cell.colspan ?? 1) === 1) widths[column] = Math.max(widths[column], Math.min(40, ...cell.text.split('\n').map((line) => line.length + 2)));
    return widths;
  }, new Array<number>(table.columns).fill(4));
  // 14 points, as in the tables of Presentations.
  const wanted = letters.reduce((a, b) => a + b, 0) * 14 * PX * LETTER + table.columns * (CELL_INSETS[1] + CELL_INSETS[3]);
  const w = Math.min(mostW, Math.max(160, least, wanted));
  const fit = fitTable(table, w, mostH, 14);
  return fit.whole ? { w, h: Math.ceil(fit.rows.reduce((a, b) => a + b, 0)) + NOTE_HEIGHT + 1 } : null;
}
