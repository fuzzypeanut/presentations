import type { Asset, Presentation, Slide, SlideElement, TextBody } from './types';
import { createPresentation, noStroke, textBody } from './defaults';
import { isEmbeddedFile, isEmbeddedRaster } from './util';
import { isUnknown } from './unknown';
import { THEMES } from './themes';

export const FILE_MAGIC = 'fuzzypeanut-presentation';

/** Serialise to the native JSON format (assets included as data URLs). */
export function serialize(doc: Presentation, pretty = false): string {
  return JSON.stringify({ format: FILE_MAGIC, version: 1, presentation: pruneAssets(doc) }, null, pretty ? 2 : 0);
}

/** Drop assets nothing refers to. Content that this release cannot read can refer to an asset too, in a field of any name. */
export function pruneAssets(doc: Presentation): Presentation {
  const used = new Set<string>();
  const visit = (value: unknown) => {
    if (typeof value === 'string') used.add(value);
    else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) {
      used.add(key);
      visit(item);
    }
  };
  if (Object.keys(doc.assets).length) visit({ ...doc, assets: null });
  const assets = Object.fromEntries(Object.entries(doc.assets).filter(([k]) => used.has(k)));
  return Object.keys(assets).length === Object.keys(doc.assets).length ? doc : { ...doc, assets };
}

export class FormatError extends Error {}

const newer = () => new FormatError('This presentation was made with a newer version of Presentations, which this version cannot read. Nothing was changed.');
const unreadable = () => new FormatError('This presentation has objects that could not be read. Nothing was changed.');

/** The service reads at most 128 levels, of which a request needs a few itself. */
const maxDepth = 100;
const maxUnknown = 1000;

/** Bounds stored or imported content before anything else reads it. Unknown parts are kept, so they are included. */
export function inspect<T>(value: T, depth = 1): T {
  if (!value || typeof value !== 'object') return value;
  if (depth > maxDepth) throw new FormatError('This presentation is nested too deeply.');
  // Copying an object with this key would change its prototype instead of keeping the value.
  if (Object.hasOwn(value, '__proto__')) throw unreadable();
  for (const item of Object.values(value)) inspect(item, depth + 1);
  return value;
}

/** Parse and normalise a native file; fills defaults so older or partial files still load. */
export function deserialize(json: string): Presentation {
  let raw: any;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new FormatError('The file is not valid JSON.');
  }
  const { format, version, presentation, ...rest } = raw?.format === FILE_MAGIC ? raw : { presentation: raw };
  if (format && ((version ?? 1) !== 1 || Object.keys(rest).length)) throw newer();
  const p = presentation;
  if (!p || !Array.isArray(p.slides) || p.slides.length > 1000) throw new FormatError('The file does not contain a presentation.');
  const doc = normalize(p);
  if (incomplete(doc)) throw unreadable();
  return doc;
}

function normBody(b: any, fallback?: TextBody): TextBody {
  const base = fallback ?? textBody('');
  if (!b || !Array.isArray(b.paragraphs)) return base;
  return {
    ...base,
    ...b,
    paragraphs: b.paragraphs.length
      ? b.paragraphs.map((p: any) => ({ ...p, runs: Array.isArray(p.runs) && p.runs.length ? p.runs.map((r: any) => ({ ...r, text: String(r.text ?? '') })) : [{ text: '' }] }))
      : base.paragraphs,
    insets: Array.isArray(b.insets) && b.insets.length === 4 ? b.insets : base.insets,
    defaults: { ...base.defaults, ...(b.defaults ?? {}) },
  };
}

function normElement(e: any): SlideElement | null {
  if (!e || typeof e !== 'object' || typeof e.type !== 'string' || !e.type || !e.id) return null;
  const common = { rotation: 0, opacity: 1, x: 0, y: 0, w: 100, h: 100 };
  switch (e.type) {
    case 'shape':
      return { ...common, shape: 'rect', fill: null, ...e, stroke: { ...noStroke(), ...(e.stroke ?? {}) }, text: normBody(e.text) };
    case 'image':
      return { ...common, crop: { l: 0, t: 0, r: 0, b: 0 }, lockAspect: true, ...e, stroke: { ...noStroke(), ...(e.stroke ?? {}) } };
    case 'line':
      return { ...common, startArrow: 'none', endArrow: 'none', ...e, stroke: { color: '#000000', width: 1, dash: 'solid', ...(e.stroke ?? {}) } };
    case 'table':
      return {
        ...common, borderColor: '#bdc1c6', borderWidth: 1, ...e,
        rows: (e.rows ?? []).map(({ h, cells, ...rest }: any) => ({
          h: h ?? 30, cells: (cells ?? []).map(({ fill, text, ...rest }: any) => ({ fill: fill ?? null, text: normBody(text), ...rest })), ...rest,
        })),
      };
    case 'chart':
      return { ...common, chartType: 'column', title: '', categories: [], series: [], legend: true, dataLabels: false, textColor: 'theme:dk1', fontSize: 12, ...e };
    default:
      return typeof e.id === 'string' ? e : null;
  }
}

/** Element lists that lack an entry of the stored list, because it has no id or type by which it could be kept. */
const shortened = new WeakSet<SlideElement[]>();

const normEls = (els: any): SlideElement[] => {
  let read = Array.isArray(els) ? els.map(normElement).filter(Boolean) as SlideElement[] : [];
  const unknown = read.filter(isUnknown);
  if (unknown.length > maxUnknown) throw new FormatError('This presentation has too many objects that this version cannot read.');
  // Objects are shown and combined by id, so one that shares its id cannot be kept.
  if (unknown.length) read = read.filter((e) => !isUnknown(e) || read.filter((other) => other.id === e.id).length === 1);
  if (els && read.length !== els.length) shortened.add(read);
  return read;
};

/** Whether storing a slide, layout or master of `doc` again could remove an object that this editor cannot read. */
export const incomplete = (doc: Presentation) =>
  [...doc.slides, ...doc.layouts, ...doc.masters].some(({ elements }) => shortened.has(elements));

export function normalizeSlide(s: any, layouts: Presentation['layouts']): Slide {
  const { id, layoutId, elements, background, notes, hidden, transition, animations, ...rest } = s;
  return {
    id,
    layoutId: layouts.some((layout) => layout.id === layoutId) ? layoutId : layouts[layouts.length - 1].id,
    elements: normEls(elements),
    background: background ?? null,
    notes: String(notes ?? ''),
    hidden: !!hidden,
    transition: { type: 'none', duration: 500, ...(transition ?? {}) },
    animations: Array.isArray(animations) ? animations : [],
    ...rest,
  };
}

export function normalize(p: any): Presentation {
  inspect(p);
  if ((p.schema ?? 1) !== 1) throw newer();
  const { schema: _schema, id, title, size, theme, masters: _masters, layouts: _layouts, slides: _slides, assets, guides, meta, ...rest } = p;
  const base = createPresentation();
  const masters = Array.isArray(p.masters) && p.masters.length ? p.masters.map((m: any) => ({ ...m, background: m.background ?? { color: 'theme:lt1' }, elements: normEls(m.elements) })) : base.masters;
  const layouts = Array.isArray(p.layouts) && p.layouts.length
    ? p.layouts.map((l: any) => ({ ...l, masterId: l.masterId ?? masters[0].id, elements: normEls(l.elements) }))
    : base.layouts.map((l) => ({ ...l, masterId: masters[0].id }));
  const slides: Slide[] = p.slides.map((slide: unknown) => normalizeSlide(slide, layouts));
  return {
    schema: 1,
    id: id ?? base.id,
    title: title ?? 'Untitled presentation',
    size: [size?.w, size?.h].every(n => Number.isFinite(n) && n >= 1 && n <= 10000) ? { ...size } : base.size,
    theme: theme?.colors ? { ...THEMES[0], ...theme, colors: { ...THEMES[0].colors, ...theme.colors }, fonts: { ...THEMES[0].fonts, ...(theme.fonts ?? {}) } } : base.theme,
    masters,
    layouts,
    slides: slides.length ? slides : base.slides,
    assets: Object.fromEntries(Object.entries(assets ?? {}).flatMap(([id, value]) => {
      const asset = value as Partial<Asset> | null;
      if (!asset || !isEmbeddedFile(asset.data) || typeof asset.mime !== 'string') return [];
      // A file of another kind, such as a video, is only kept. Images are shown, so their fields are checked.
      if (!isEmbeddedRaster(asset.data)) return [[id, { ...asset, id } as Asset]];
      return [[id, { ...asset, id, mime: asset.mime, data: asset.data,
        w: Number.isFinite(asset.w) ? asset.w! : 1, h: Number.isFinite(asset.h) ? asset.h! : 1,
        name: typeof asset.name === 'string' ? asset.name : undefined }]];
    })),
    guides: { ...guides, x: guides?.x ?? [], y: guides?.y ?? [] },
    meta: { ...meta, created: meta?.created ?? base.meta.created, modified: meta?.modified ?? base.meta.modified },
    ...rest,
  };
}
