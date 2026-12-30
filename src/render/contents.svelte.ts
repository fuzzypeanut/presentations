/** What the applications behind inserted content (PRD 0101) offer this member now, for everything that draws slides. */
import { contentHost, ContentSources, isContent as isAnswer, readingText, type ContentContext, type ContentHost, type Reading } from '../../../sdk-typescript/src/content-sources';
import type { ContentPicture } from '../../../sdk-typescript/src/content';
import { contentOrigin, fitTable, innerHeight, pictureAsset, type Shown } from '../model/content';
import type { Asset, ContentElement } from '../model/types';

/** A presentation from elsewhere can hold any number of live elements. Only so many different ones are read. */
const MOST_READ = 60;

let version = $state(0);
let sources = new ContentSources();
let host: ContentHost | undefined;
let asked = new Set<string>();
/** What a print or a file goes on without. */
let left = $state.raw(new Set<string>());
let round = 0;
const key = (e: ContentElement) => e.provider + ' ' + e.reference;
let unsubscribe = () => {};

/** Without a context, as in the application that runs alone, no source is available. */
export function configureContents(context?: ContentContext) {
  unsubscribe();
  host = context && contentHost(context);
  sources = new ContentSources(host);
  asked = new Set();
  left = new Set();
  round++;
  unsubscribe = sources.subscribe(() => { version++; });
  void sources.find();
  version++;
}

export const contents = {
  get host() { return host; },
  /** The applications that offer content. Undefined while that is unknown. */
  get offered() { void version; return sources.offered; },
  find: () => sources.find(),
  available(e: ContentElement) { void version; return sources.available(e.provider); },
  /** What a live element shows. The first call reads it. */
  reading(e: ContentElement): Reading {
    void version;
    if (left.has(key(e)) || (!asked.has(key(e)) && asked.size >= MOST_READ)) return 'FAILED';
    asked.add(key(e));
    return sources.reading(e);
  },
  refresh: (e: ContentElement) => sources.refresh(e),
  /** Reads with this member's access, without a change of what is shown. */
  read: (place: { provider: string; reference: string }) => sources.read(place),
  /** Shows these as not loaded until the next call, also when their answer arrives in the meantime. */
  leave(elements: ContentElement[] = []) { left = new Set(elements.map(key)); },
  /** Changes when everything that was read is dropped. */
  get round() { return round; },
  /** Nothing of another presentation, or of one that is closed to this member now, stays. */
  clear() { asked = new Set(); left = new Set(); round++; sources.clear(); version++; },
};

const pictures = new WeakMap<ContentPicture, Asset>();
function asset(picture: ContentPicture): Asset {
  let made = pictures.get(picture);
  if (!made) pictures.set(picture, made = pictureAsset(picture, 'live_' + crypto.randomUUID().replaceAll('-', '')));
  return made;
}

/** What a live element shows to this member, or the text in its place. */
export function liveContent(e: ContentElement, reading: Reading): Shown | string {
  if (!isAnswer(reading)) return readingText(e.source, reading);
  return reading.kind === 'table' ? { table: reading.table } : { asset: asset(reading.picture), scale: reading.picture.scale };
}

/** What is known of an element: the reading of live content, its table as it is drawn, a warning, and where it is from. */
export function describeContent(e: ContentElement) {
  const reading = e.live ? contents.reading(e) : undefined;
  const from = !e.live ? { name: e.title!, takenAt: e.takenAt!, outdated: e.outdated } : reading && isAnswer(reading) ? reading : undefined;
  const table = reading ? (isAnswer(reading) && reading.kind === 'table' ? reading.table : undefined) : e.table ?? undefined;
  const fit = table && fitTable(table, e.w, innerHeight(e));
  return {
    reading, table, fit, title: from?.name ?? null,
    warning: [fit && !fit.whole ? 'Not all rows fit here.' : '', !e.live && contents.available(e) === false ? 'The source is not available.' : ''].filter(Boolean).join(' '),
    origin: from ? contentOrigin(e, from) : undefined,
  };
}
