import type { Presentation } from './types';

/** The service refuses more (backend/decks.rs). */
export const MAX_SLIDES = 1000;
export const MAX_TITLE = 160;

/** Of a slide without its pictures, which are stored apart. A slide goes into one request (src/native/services.ts). */
export const MAX_SLIDE = 2_600_000;
/** The service gives back no more pieces of a picture. */
export const MAX_CHUNKS = 30;

export const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** Refuses a change that makes a slide, or the masters and layouts, too large to be stored. One that is already can shrink. */
export function requireSize(after: Presentation, before?: Presentation) {
  const old = new Set(before?.slides);
  for (const slide of after.slides) {
    if (old.has(slide)) continue;
    const size = bytes(slide);
    if (size > MAX_SLIDE && size > bytes(before?.slides.find(({ id }) => id === slide.id) ?? null)) {
      throw new Error('A slide can have at most 2.6 MB of text and objects. Pictures do not count.');
    }
  }
  if (before && after.masters === before.masters && after.layouts === before.layouts) return;
  const size = bytes([after.masters, after.layouts]);
  if (size > MAX_SLIDE && size > bytes([before?.masters, before?.layouts])) {
    throw new Error('The masters and layouts can have at most 2.6 MB of text and objects. Pictures do not count.');
  }
}

export function requireRoom(slides: number) {
  if (slides > MAX_SLIDES) throw new Error(`A presentation can have at most ${MAX_SLIDES} slides.`);
}

/** The name as the service stores it: characters count, not UTF-16 units, and a control character is a space. */
export function storedTitle(title: string): string {
  return [...String(title).replace(/\p{Cc}/gu, ' ').trim()].slice(0, MAX_TITLE).join('').trim() || 'Untitled presentation';
}

/** PostgreSQL cannot store the NUL character or half of a surrogate pair. `JSON.stringify` writes both as an escape. */
export function storable(json: string): string {
  return json.replace(/\\(?:(u0000)|(ud[89a-f]..)|[^])/g, (escape, nul, half) => nul ? '' : half ? '\u{fffd}' : escape);
}
