/**
 * Content that this release cannot read, such as an object that a later release added. It is stored and passed on as it
 * is, and never interpreted: nothing in it is shown, fetched or changed.
 */
import type { FidelityIssue } from '../adapters/interfaces';
import type { Rect } from './geometry';
import type { Presentation, SlideElement, UnknownElement } from './types';
import { isEmbeddedRaster } from './util';

const KNOWN = ['shape', 'image', 'line', 'table', 'chart'];

export const isUnknown = (e: SlideElement): e is UnknownElement => !KNOWN.includes(e.type);

export const UNKNOWN_TEXT = 'This version of Presentations cannot show or change this object. It is kept as it is.';

/** Where the placeholder of an unknown object is shown. Its stored geometry can be missing or of another form. */
export function unknownBox(e: UnknownElement): Rect {
  const number = (value: unknown, fallback: number) => (Number.isFinite(value) ? (value as number) : fallback);
  return { x: number(e.x, 0), y: number(e.y, 0), w: Math.max(0, number(e.w, 200)), h: Math.max(0, number(e.h, 100)) };
}

/** The part of a document that can be exported to another format, and a report of what is left out. */
export function withoutUnknown(doc: Presentation): { doc: Presentation; issues: FidelityIssue[] } {
  const issues: FidelityIssue[] = [];
  const report = (count: number, slide?: number) => {
    if (count) issues.push({ severity: 'loss', feature: 'Unknown objects', slide,
      detail: `${count} object(s) ${slide ? '' : 'of layouts or masters '}that this version of Presentations cannot read left out.` });
  };
  const known = <T extends { elements: SlideElement[] }>(list: T[]) => list.map((item) =>
    item.elements.some(isUnknown) ? { ...item, elements: item.elements.filter((e) => !isUnknown(e)) } : item);
  const count = (list: { elements: SlideElement[] }[]) => list.reduce((sum, item) => sum + item.elements.filter(isUnknown).length, 0);
  doc.slides.forEach((slide, i) => report(count([slide]), i + 1));
  report(count([...doc.layouts, ...doc.masters]));
  const assets = Object.fromEntries(Object.entries(doc.assets).filter(([, asset]) => isEmbeddedRaster(asset.data)));
  return { doc: { ...doc, slides: known(doc.slides), layouts: known(doc.layouts), masters: known(doc.masters), assets }, issues };
}
