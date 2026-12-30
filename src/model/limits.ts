/** The service refuses more (backend/decks.rs). */
export const MAX_SLIDES = 1000;
export const MAX_TITLE = 160;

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
