/**
 * Tables on the clipboard: from Spreadsheets, Documents, a web page or another office program, as HTML.
 * The markup is foreign. It is parsed where nothing runs or loads, and only text and the formatting named here are taken.
 */
import type { HAlign, ListKind, Paragraph, RunStyle, TableCell } from '../model/types';
import { tableCell } from '../model/defaults';
import { normalizeParagraph } from '../model/text';

export const MAX_ROWS = 200;
export const MAX_COLUMNS = 50;
const MAX_MARKUP = 4_000_000;
const MAX_TABLES = 10;

export interface PastedTable {
  /** Column widths of the source in px. Null when it does not give all of them. */
  widths: number[] | null;
  rows: TableCell[][];
  /** Merged cells were split: a table on a slide has none. */
  merged: boolean;
  /** Whether the source names the size of all its text. If not, its widths belong to the smaller text of a sheet. */
  sized: boolean;
}

export type PastedTables = { kind: 'tables'; tables: PastedTable[] } | { kind: 'too-large' };

/** Text that is not shown, and embedded things. */
const SKIP = new Set(['STYLE', 'SCRIPT', 'TITLE', 'META', 'LINK', 'BASE', 'TEMPLATE', 'NOSCRIPT', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'MATH', 'SELECT', 'TEXTAREA', 'BUTTON']);
const BLOCK = new Set(['P', 'DIV', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE', 'SECTION', 'ARTICLE']);
/** Points of <font size>, which LibreOffice writes. */
const FONT_SIZES = [7.5, 10, 12, 13.5, 18, 24, 36];

const skipped = (el: Element) => SKIP.has(el.tagName.toUpperCase());
const alignment = (value: string): HAlign | undefined => (['left', 'center', 'right', 'justify'].includes(value) ? (value as HAlign) : undefined);

/**
 * Reads the declarations of an element. The Shell's policy leaves the style of foreign markup empty, so the text of the
 * attribute is applied to an element of our own.
 */
class Styles {
  private probe = document.createElement('span');
  private canvas = document.createElement('canvas').getContext('2d');
  private rules = new Map<string, string>();
  private colors = new Map<string, string | null>();

  /** Excel and Word put the formatting of cells in classes. Only simple selectors are read: a tag, a class, or both. */
  constructor(blocks: Iterable<Element>) {
    let left = 500_000;
    for (const block of blocks) {
      const css = block.textContent ?? '';
      if ((left -= css.length) < 0) break;
      try {
        // A sheet that no document uses loads nothing, and replaceSync ignores @import.
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(css);
        for (const rule of sheet.cssRules) {
          if (!(rule instanceof CSSStyleRule)) continue;
          for (const selector of rule.selectorText.split(',')) {
            const name = selector.trim().toLowerCase();
            if (name && /^(?:(?:[a-z][a-z0-9]*)?(?:\.[\w-]+)?|t[dh] p)$/.test(name)) this.rules.set(name, (this.rules.get(name) ?? '') + ';' + rule.style.cssText);
          }
        }
      } catch {
        /* the table is still readable without its classes */
      }
    }
  }

  /** The result is valid until the next call. */
  of(el: Element): CSSStyleDeclaration {
    const css: string[] = [];
    const attribute = (name: string, property: string, allowed: RegExp) => {
      const value = el.getAttribute(name)?.trim();
      if (value && allowed.test(value)) css.push(property + ':' + value);
    };
    attribute('align', 'text-align', /^(?:left|center|right|justify)$/i);
    attribute('valign', 'vertical-align', /^(?:top|middle|bottom)$/i);
    attribute('bgcolor', 'background-color', /^#?\w+$/);
    if (el.tagName === 'FONT') {
      attribute('color', 'color', /^#?\w+$/);
      attribute('face', 'font-family', /^[^;:(){}]+$/);
      const size = Number(el.getAttribute('size'));
      if (Number.isInteger(size) && size >= 1 && size <= 7) css.push('font-size:' + FONT_SIZES[size - 1] + 'pt');
    }
    if (this.rules.size) {
      const tag = el.tagName.toLowerCase();
      const classes = [...el.classList].slice(0, 10).map((name) => '.' + name.toLowerCase());
      // LibreOffice Writer has rules for the paragraphs of cells. What a paragraph itself says comes after them.
      if (tag === 'p' && el.parentElement) css.unshift(this.rules.get(el.parentElement.tagName.toLowerCase() + ' p') ?? '');
      for (const name of [tag, ...classes, ...classes.map((c) => tag + c)]) css.push(this.rules.get(name) ?? '');
    }
    css.push(el.getAttribute('style') ?? '');
    this.probe.style.cssText = css.join(';');
    return this.probe.style;
  }

  /** '#rrggbb', or null for none, transparent, or a value that depends on the source. */
  color(value: string): string | null {
    if (!value || /^(?:inherit|initial|unset|revert|revert-layer|currentcolor|transparent)$/i.test(value) || !this.canvas) return null;
    let known = this.colors.get(value);
    if (known === undefined) {
      const read = (before: string) => {
        this.canvas!.fillStyle = before;
        this.canvas!.fillStyle = value;
        return String(this.canvas!.fillStyle);
      };
      const color = read('#000000');
      // An unreadable value leaves what was set before.
      if (color !== read('#ffffff')) known = null;
      else if (color.startsWith('#')) known = color;
      else {
        const [r, g, b, a] = (color.match(/[\d.]+/g) ?? []).map(Number);
        const mixed = (c: number) => Math.round(255 + (c - 255) * a).toString(16).padStart(2, '0');
        known = a > 0 ? '#' + mixed(r) + mixed(g) + mixed(b) : null;
      }
      this.colors.set(value, known);
    }
    return known;
  }
}

function points(value: string): number | undefined {
  const [, number, unit] = /^([\d.]+)(pt|px)$/.exec(value) ?? [];
  const size = Number(number) * (unit === 'px' ? 0.75 : 1);
  return size >= 1 && size <= 400 ? Math.round(size * 10) / 10 : undefined;
}

function pixels(attribute: string | null, css: string): number | null {
  const [, number, unit] = /^([\d.]+)(pt|px)?$/.exec(css || attribute?.trim() || '') ?? [];
  const width = Number(number) * (unit === 'pt' ? 4 / 3 : 1);
  return width > 0 && width <= 10_000 ? width : null;
}

/** The formatting of the text in an element, inside text with the formatting "outer". */
function runStyle(el: Element, css: CSSStyleDeclaration, styles: Styles, outer: RunStyle, cell: boolean): RunStyle {
  const style = { ...outer };
  const tag = el.tagName;
  if (tag === 'B' || tag === 'STRONG' || tag === 'TH') style.bold = true;
  if (tag === 'I' || tag === 'EM') style.italic = true;
  if (tag === 'U' || tag === 'INS') style.underline = true;
  if (tag === 'S' || tag === 'STRIKE' || tag === 'DEL') style.strike = true;
  if (tag === 'SUP' || css.verticalAlign === 'super') style.baseline = 'super';
  if (tag === 'SUB' || css.verticalAlign === 'sub') style.baseline = 'sub';
  if (css.fontWeight) style.bold = css.fontWeight.startsWith('bold') || Number(css.fontWeight) >= 600;
  if (css.fontStyle) style.italic = css.fontStyle !== 'normal';
  const lines = css.textDecorationLine || css.textDecoration;
  if (lines.includes('underline')) style.underline = true;
  if (lines.includes('line-through')) style.strike = true;
  const color = styles.color(css.color);
  if (color) style.color = color;
  const size = points(css.fontSize);
  if (size) style.size = size;
  const font = css.fontFamily.split(',')[0].trim().replace(/^['"]|['"]$/g, '');
  if (font && font.length <= 120 && !/^(?:inherit|initial|unset|var\(.*)$/i.test(font)) style.font = font;
  const highlight = cell ? null : styles.color(css.backgroundColor);
  if (highlight) style.highlight = highlight;
  for (const key of ['bold', 'italic'] as const) if (!style[key]) delete style[key];
  return style;
}

interface Place { align?: HAlign; list?: ListKind; level?: number }

function paragraphs(td: Element, outer: RunStyle, place: Place, styles: Styles, keepSpaces: boolean): Paragraph[] {
  const lines: Paragraph[] = [];
  let runs: Paragraph['runs'] = [];
  const end = (at: Place, always = false) => {
    if (!keepSpaces && runs.length) runs[runs.length - 1].text = runs[runs.length - 1].text.trimEnd();
    if (runs.length || always) lines.push(normalizeParagraph({ ...at, runs: runs.length ? runs : [{ text: '' }] }));
    runs = [];
  };
  const visit = (node: Node, style: RunStyle, at: Place, depth: number) => {
    if (node.nodeType === Node.TEXT_NODE) {
      let text = node.nodeValue ?? '';
      if (!keepSpaces) {
        text = text.replace(/[ \t\r\n\f]+/g, ' ');
        if (!runs.length || runs[runs.length - 1].text.endsWith(' ')) text = text.replace(/^ /, '');
      }
      text = text.replace(/\xa0/g, ' ').replace(/[\x00-\x08\x0b-\x1f]/g, '');
      if (text) runs.push({ ...style, text });
      return;
    }
    if (!(node instanceof Element) || skipped(node) || depth > 100) return;
    if (node.tagName === 'BR') return end(at, true);
    const css = styles.of(node);
    if (css.display === 'none') return;
    const block = BLOCK.has(node.tagName);
    const inner = { ...at };
    if (block) {
      end(at);
      const align = alignment(css.textAlign);
      if (align) inner.align = align;
      if (node.tagName === 'LI') {
        inner.list = node.parentElement?.tagName === 'OL' ? 'number' : 'bullet';
        inner.level = at.list ? Math.min((at.level ?? 0) + 1, 4) : 0;
      }
    }
    const next = runStyle(node, css, styles, style, false);
    for (const child of node.childNodes) visit(child, next, inner, depth + 1);
    if (block) end(inner);
  };
  for (const child of td.childNodes) visit(child, outer, place, 0);
  end(place);
  return lines.length ? lines : [{ ...place, runs: [{ text: '' }] }];
}

function readTable(table: HTMLTableElement, styles: Styles, keepSpaces: boolean): PastedTable | 'too-large' {
  const hidden = (el: Element) => styles.of(el).display === 'none';
  const source = [...table.rows].filter((row) => !hidden(row));
  if (source.length > MAX_ROWS) return 'too-large';
  const tableFill = styles.color(styles.of(table).backgroundColor);
  const grid: (TableCell | undefined)[][] = source.map(() => []);
  const cellWidths: (number | null)[] = [];
  let merged = false;
  let sized = true;
  for (const [r, row] of source.entries()) {
    const rowCss = styles.of(row);
    const rowFill = styles.color(rowCss.backgroundColor) ?? tableFill;
    const rowVertical = rowCss.verticalAlign;
    const rowStyle = runStyle(row, rowCss, styles, {}, true);
    let c = 0;
    for (const td of row.cells) {
      const css = styles.of(td);
      if (css.display === 'none') continue;
      while (grid[r][c]) c++;
      const span = (name: string) => Math.max(1, Math.trunc(Number(td.getAttribute(name))) || 1);
      const down = td.getAttribute('rowspan')?.trim() === '0' ? source.length : span('rowspan');
      const across = span('colspan');
      if (c + across > MAX_COLUMNS) return 'too-large';
      const align = alignment(css.textAlign);
      const vertical = css.verticalAlign || rowVertical;
      if (across === 1) cellWidths[c] ??= pixels(td.getAttribute('width'), css.width);
      const fill = styles.color(css.backgroundColor) ?? rowFill;
      const text = paragraphs(td, runStyle(td, css, styles, rowStyle, true), align ? { align } : {}, styles, keepSpaces);
      for (const run of text.flatMap((p) => p.runs)) {
        if (run.text.trim() && !run.size) sized = false;
        // Black on no fill is the paper of the source. A slide has its own text colour. On a fill, black stays black.
        if (!fill && !run.highlight && run.color === '#000000') delete run.color;
        else if (fill && !run.color) run.color = '#000000';
      }
      const last = Math.min(source.length, r + down);
      if (last - r > 1 || across > 1) merged = true;
      for (let y = r; y < last; y++) for (let x = c; x < c + across; x++) grid[y][x] ??= tableCell('', { fill });
      const cell = tableCell('', { fill });
      cell.text.paragraphs = text;
      cell.text.vAlign = vertical === 'top' || vertical === 'bottom' ? vertical : 'middle';
      grid[r][c] = cell;
      c += across;
    }
  }
  const columns = grid.reduce((most, cells) => Math.max(most, cells.length), 0);
  const cols: (number | null)[] = [];
  // A group without columns of its own stands for as many as it spans, as LibreOffice Calc writes it.
  for (const col of table.querySelectorAll('col, colgroup:not(:has(col))')) {
    if (cols.length >= columns) break;
    if (hidden(col)) continue;
    const width = pixels(col.getAttribute('width'), styles.of(col).width);
    const span = Math.min(MAX_COLUMNS, Math.max(1, Math.trunc(Number(col.getAttribute('span'))) || 1));
    for (let i = 0; i < span; i++) cols.push(width);
  }
  const widths = [cols, cellWidths].map((list) => Array.from({ length: columns }, (_, i) => list[i] ?? 0)).find((list) => list.every(Boolean)) ?? null;
  return { widths, rows: grid.map((cells) => Array.from({ length: columns }, (_, i) => cells[i] ?? tableCell(''))), merged, sized };
}

/**
 * The tables of a clipboard that holds nothing else. Null when there is none, when other text stands beside it, and for a
 * single cell. Those are pasted as text, as before, so nothing is left out.
 */
export function tablesFromHtml(html: string): PastedTables | null {
  if (!/<table[\s>]/i.test(html)) return null;
  if (html.length > MAX_MARKUP) return { kind: 'too-large' };
  const template = document.createElement('template');
  template.innerHTML = html;
  const content = template.content;
  const found = [...content.querySelectorAll('table')];
  if (!found.length || found.length > MAX_TABLES || found.some((table) => table.querySelector('table') || table.caption?.textContent?.trim())) return null;
  const outside = document.createTreeWalker(content, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    (node) => (node instanceof Element && (node.tagName === 'TABLE' || skipped(node)) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT));
  while (outside.nextNode()) if (outside.currentNode.nodeType === Node.TEXT_NODE && outside.currentNode.nodeValue!.trim()) return null;
  const styles = new Styles(content.querySelectorAll('style'));
  const keepSpaces = !!content.querySelector('[data-pm-slice]');
  const tables: PastedTable[] = [];
  for (const table of found) {
    const read = readTable(table, styles, keepSpaces);
    if (read === 'too-large') return { kind: 'too-large' };
    if (read.rows.length && read.rows[0].length) tables.push(read);
  }
  if (!tables.length || (tables.length === 1 && tables[0].rows.length === 1 && tables[0].rows[0].length === 1)) return null;
  return { kind: 'tables', tables };
}
