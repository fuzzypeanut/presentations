/**
 * Content that this release cannot read, such as an object that a later release added. It is stored and passed on as it
 * is, and never interpreted: nothing in it is shown, fetched or changed.
 */
import type { FidelityIssue } from '../adapters/interfaces';
import type { Rect } from './geometry';
import { TRANSITION_LABELS } from './animation';
import { isContent } from './content';
import { withoutContent } from './plainContent';
import { SHAPE_KINDS } from './types';
import type { Layout, Master, Presentation, Slide, SlideElement, TextBody, UnknownElement } from './types';
import { deepClone, isEmbeddedRaster } from './util';

const KNOWN = ['shape', 'image', 'line', 'table', 'chart'];

export const isUnknown = (e: SlideElement): e is UnknownElement => !KNOWN.includes(e.type) && !isContent(e);

export const UNKNOWN_TEXT = 'This version of Presentations cannot show or change this object. It is kept as it is.';

/** Where the placeholder of an unknown object is shown. Its stored geometry can be missing or of another form. */
export function unknownBox(e: UnknownElement): Rect {
  const number = (value: unknown, fallback: number) => (Number.isFinite(value) ? (value as number) : fallback);
  return { x: number(e.x, 0), y: number(e.y, 0), w: Math.max(0, number(e.w, 200)), h: Math.max(0, number(e.h, 100)) };
}

const ARROWS = ['none', 'arrow', 'triangle', 'oval', 'diamond'];

/** The part of a document that can be exported to another format, and a report of what is left out or replaced. */
export function withoutUnknown(stored: Presentation): { doc: Presentation; issues: FidelityIssue[] } {
  // Who exports live content has put in its place before what the member sees (editor/contents.ts).
  const doc = withoutContent(stored, (e) => e.alt);
  const issues: FidelityIssue[] = [];
  const assets = Object.fromEntries(Object.entries(doc.assets).filter(([, asset]) => isEmbeddedRaster(asset.data)));

  function read<T extends Slide | Layout | Master>(stored: T[], slide?: number): T[] {
    const pages = deepClone(stored);
    const where = slide ? '' : ' of layouts or masters';
    const replaced = new Set<string>();
    let objects = 0;
    let pictures = 0;
    /** Replaces a value of a later release by the default. The writers have no form for it. */
    const known = (owner: any, key: string, values: readonly unknown[], fallback: unknown, name: string) => {
      if (values.includes(owner[key])) return;
      if (owner[key] !== undefined && owner[key] !== null) replaced.add(name);
      owner[key] = fallback;
    };
    const text = (body: TextBody) => {
      known(body, 'vAlign', ['top', 'middle', 'bottom'], 'top', 'vertical alignment');
      known(body, 'autofit', ['none', 'shrink', 'resize'], 'none', 'text fitting');
      for (const paragraph of body.paragraphs) {
        known(paragraph, 'align', ['left', 'center', 'right', 'justify'], undefined, 'text alignment');
        known(paragraph, 'list', ['bullet', 'number'], undefined, 'list');
      }
    };
    for (const page of pages) {
      if (page.background?.image && !Object.hasOwn(assets, page.background.image)) {
        page.background.image = null;
        pictures++;
      }
      if ('transition' in page) known(page.transition, 'type', Object.keys(TRANSITION_LABELS), 'none', 'transition');
      page.elements = page.elements.filter((e) => {
        if (isUnknown(e)) return void objects++;
        if (e.type === 'image' && !Object.hasOwn(assets, e.assetId)) return void pictures++;
        known(e, 'placeholder', ['title', 'subtitle', 'body'], undefined, 'placeholder');
        if (e.type === 'shape') {
          known(e, 'shape', SHAPE_KINDS, 'rect', 'shape');
          text(e.text);
        } else if (e.type === 'line') {
          known(e, 'startArrow', ARROWS, 'none', 'arrow');
          known(e, 'endArrow', ARROWS, 'none', 'arrow');
          if (e.connector) known(e.connector, 'kind', ['straight', 'elbow'], 'straight', 'connector');
        } else if (e.type === 'table') e.rows.forEach((row) => row.cells.forEach((cell) => text(cell.text)));
        else if (e.type === 'chart') known(e, 'chartType', ['column', 'bar', 'line', 'pie'], 'column', 'chart type');
        if ('stroke' in e) known(e.stroke, 'dash', ['solid', 'dash', 'dot', 'dashDot'], 'solid', 'line dash');
        return true;
      });
    }
    const report = (feature: string, detail: string) => issues.push({ severity: 'loss', feature, detail, slide });
    if (objects) report('Unknown objects', `${objects} object(s)${where} that this version of Presentations cannot read left out.`);
    if (pictures) report('Image format', `${pictures} picture(s)${where} without an image that this version of Presentations can show left out.`);
    if (replaced.size) report('Unknown formatting', `Kinds${where} that this version of Presentations cannot read were replaced by the default: ${[...replaced].join(', ')}.`);
    return pages;
  }

  const slides = doc.slides.flatMap((slide, i) => read([slide], i + 1));
  const pages = read<Layout | Master>([...doc.layouts, ...doc.masters]);
  const layouts = pages.slice(0, doc.layouts.length) as Layout[];
  return { doc: { ...doc, slides, layouts, masters: pages.slice(doc.layouts.length) as Master[], assets }, issues };
}
