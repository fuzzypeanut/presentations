import { normalizeSlide } from '../model/serialize';
import type { Asset, Presentation, Slide } from '../model/types';

/** Structural equality that ignores key order and treats a missing key as undefined, as stored JSON does. */
function same(a: any, b: any): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((value, index) => same(value, b[index]));
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every(key => same(a[key], b[key]));
}

function conflict() {
  return Object.assign(new Error('A member changed the same part of this presentation.'), { status: 412 });
}

/** Takes the side that changed. Two different changes to one value are a conflict. */
function pick<T>(base: T, mine: T, theirs: T): T {
  if (same(mine, base) || same(mine, theirs)) return theirs;
  if (same(theirs, base)) return mine;
  throw conflict();
}

function pickAll<T extends object>(base: T, mine: T, theirs: T, except: string[]): T {
  const merged: any = { ...theirs };
  for (const key of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    if (!except.includes(key)) merged[key] = pick((base as any)[key], (mine as any)[key], (theirs as any)[key]);
  }
  return merged;
}

function mergeList<T extends { id: string }>(base: T[], mine: T[], theirs: T[],
  merge: (base: T, mine: T, theirs: T) => T, unchanged: (a: T, b: T) => boolean = same): T[] {
  const [before, own, other] = [base, mine, theirs].map(list => new Map(list.map(item => [item.id, item])));
  const items = new Map<string, T>();
  for (const id of new Set([...own.keys(), ...other.keys()])) {
    const [from, left, right] = [before.get(id), own.get(id), other.get(id)];
    if (left && right) items.set(id, from ? merge(from, left, right) : pick(undefined as T | undefined, left, right)!);
    else if (!from) items.set(id, (left ?? right)!);
    // Removed on one side: the other side must not have changed it.
    else if (!unchanged(from, (left ?? right)!)) throw conflict();
  }
  const kept = base.map(item => item.id).filter(id => own.has(id) && other.has(id));
  const order = (list: T[]) => list.map(item => item.id).filter(id => before.has(id) && own.has(id) && other.has(id));
  const [ownOrder, otherOrder] = [order(mine), order(theirs)];
  if (!same(ownOrder, kept) && !same(otherOrder, kept) && !same(ownOrder, otherOrder)) throw conflict();
  const [lead, added] = same(ownOrder, kept) ? [theirs, mine] : [mine, theirs];
  const result = lead.map(item => item.id).filter(id => items.has(id));
  added.forEach((item, index) => {
    if (!items.has(item.id) || result.includes(item.id)) return;
    // After the nearest earlier item that is still present, or first.
    const previous = added.slice(0, index).reverse().find(earlier => result.includes(earlier.id));
    result.splice(previous ? result.indexOf(previous.id) + 1 : 0, 0, item.id);
  });
  return result.map(id => items.get(id)!);
}

/**
 * Combines the editor's document with what members stored. `base` is the document that the editor started from.
 * Changes to different slides, objects and settings are both kept; different changes to one of them throw status 412.
 */
export function mergePresentations(base: Presentation, mine: Presentation, theirs: Presentation): Presentation {
  if (base === theirs) return mine;
  const layouts = [...theirs.layouts, ...mine.layouts];
  const normal = (slide: Slide) => normalizeSlide(slide, layouts);
  const mergeSlide = (from: Slide, left: Slide, right: Slide): Slide => {
    if (left === from) return right;
    if (right === from) return left;
    const [start, own, other] = [from, left, right].map(normal);
    return { ...pickAll(start, own, other, ['elements']), elements: mergeList(start.elements, own.elements, other.elements, pick) };
  };
  const assets: Record<string, Asset> = { ...mine.assets, ...theirs.assets };
  for (const id of Object.keys(assets)) {
    if (mine.assets[id] && theirs.assets[id]) assets[id] = pick(base.assets[id], mine.assets[id], theirs.assets[id]);
  }
  const slides = mergeList(base.slides, mine.slides, theirs.slides, mergeSlide, (a, b) => a === b || same(normal(a), normal(b)));
  // Each side kept a slide that the other deleted.
  if (!slides.length) throw conflict();
  return {
    ...pickAll(base, mine, theirs, ['slides', 'assets', 'meta']),
    slides,
    assets,
  };
}
