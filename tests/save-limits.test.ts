import { afterEach, expect, it, vi } from 'vitest';
import { configureAdapters, createLocalAdapters } from '../src/adapters/local';
import { configureFileHost, saveNow } from '../src/editor/actions';
import { ed } from '../src/editor/store.svelte';
import * as C from '../src/model/commands';
import { createImage, createPresentation } from '../src/model/defaults';
import type { Presentation } from '../src/model/types';
import { HostedPresentations, type Request } from '../src/native/services';

const refused = (status: number, message: string) => Object.assign(new Error(message), { status });
const bytes = (text: string) => new TextEncoder().encode(text).length;
/** A text that PostgreSQL cannot store: it has the NUL character or half of a character. */
const broken = (value: unknown): boolean => typeof value === 'string' ? value.includes('\0') || /\p{Cs}/u.test(value)
  : !!value && typeof value === 'object' && Object.values(value).some(broken);

/** What the service refuses (backend/decks.rs and delta.rs), for one presentation of one member. */
class Service {
  revision = 0;
  title = '';
  deleted = false;
  parts = new Map<string, any>();
  sizes: number[] = [];
  /** The write with this number fails. */
  fails = 0;
  request: Request = async <T>(path: string, init?: RequestInit) => {
    const query = new URLSearchParams(path.split('?')[1]);
    if (init?.method !== 'POST') {
      return structuredClone(query.has('part') ? this.parts.get(query.get('part')!) : { id: 'deck', revision: this.revision, title: this.title, role: 'owner' }) as T;
    }
    const text = String(init.body), command = JSON.parse(text);
    if (bytes(text) > 3 * 1024 * 1024) throw refused(413, 'TOO_LARGE');
    if (broken(command)) throw refused(503, 'UNAVAILABLE');
    const { operation, title, slideCount = 1, parts = [] } = command;
    const invalid = title !== undefined && (!title.trim() || [...title.trim()].length > 160 || /\p{Cc}/u.test(title.trim()))
      || slideCount < 1 || slideCount > 1000 || parts.length > 1001 || parts.some((part: any) => part.objects?.length > 256 || part.body?.slideIds?.length > 1000);
    if (invalid) throw refused(400, 'INVALID');
    const creates = operation === 'create' || operation === 'duplicate';
    if (!creates && new Headers(init.headers).get('If-Match') !== `"${this.revision}"`) throw refused(412, 'STALE');
    this.sizes.push(parts.length);
    if (this.sizes.length === this.fails) throw refused(507, 'STORAGE');
    this.deleted = operation === 'delete';
    this.title = title?.trim() ?? this.title;
    for (const { key, body, objects } of parts) {
      const old = this.parts.get(key);
      this.parts.set(key, objects ? { ...old, elements: old.elements.map((one: any) => objects.find(({ id }: any) => id === one.id)?.value ?? one) } : body);
    }
    // Nobody may see a list that names a missing part.
    const meta = this.parts.get('meta');
    expect([...(meta?.slideIds ?? []).map((id: string) => 'slide:' + id), ...(meta?.assetIds ?? []).map((id: string) => 'asset:' + id)]
      .filter(key => !this.parts.get(key))).toEqual([]);
    return { id: command.id, revision: ++this.revision } as T;
  };
}

async function editing(doc: Presentation = createPresentation()) {
  const service = new Service();
  const client = new HostedPresentations(service.request, 'household', 'ana');
  configureAdapters({ persistence: client, revisions: client });
  configureFileHost({ create: async () => {}, open: () => {}, library: () => {} });
  ed.readOnly = false;
  ed.replaceDoc(await client.create(doc));
  service.sizes = [];
  return { service, client, stored: () => client.load(ed.doc.id) };
}
const filled = (slides: number, notes = '') => {
  const doc = createPresentation();
  const [first] = doc.slides;
  doc.slides = Array.from({ length: slides }, (_, number) => ({ ...first, id: 's' + number, notes }));
  return doc;
};
const all = () => ed.doc.slides.map(slide => slide.id);
const fade = () => ed.exec('Transition', C.setSlideProps(all(), { transition: { type: 'fade', duration: 500 } }));
afterEach(() => {
  configureAdapters(createLocalAdapters());
  configureFileHost(undefined as never);
  ed.toasts = [];
  vi.restoreAllMocks();
});

it('saves a name that is too long or has control characters', async () => {
  const { service } = await editing();
  for (const [typed, saved] of [['é'.repeat(161), 'é'.repeat(160)], ['😀'.repeat(161), '😀'.repeat(160)], ['Budget\tMarch\n', 'Budget March'], ['\t', 'Untitled presentation']]) {
    ed.exec('Rename', C.renamePresentation(typed));
    expect([await saveNow(), service.title]).toEqual([true, saved]);
  }
});

it('imports a file with a long name', async () => {
  expect((await editing({ ...createPresentation(), title: '😀'.repeat(200) })).service.title).toBe('😀'.repeat(160));
});

it('names a copy without breaking a character apart', async () => {
  const { service, client } = await editing();
  await client.duplicate({ id: 'deck', title: '😀'.repeat(160) } as never);
  expect(service.title).toBe('😀'.repeat(153) + ' (copy)');
});

it('saves text with a character that the database cannot store', async () => {
  const { stored } = await editing();
  const escape = '\\' + 'u0000';
  ed.exec('Notes', C.setSlideProps(all(), { notes: ['a\0b', String.fromCharCode(0xd83d), escape, '😀'].join(' ') }));
  expect(await saveNow()).toBe(true);
  expect((await stored()).slides[0].notes).toBe(['ab', String.fromCharCode(0xfffd), escape, '😀'].join(' '));
});

it('saves a change of every slide at once, so that nobody sees half of it', async () => {
  const { service, stored } = await editing(filled(1000));
  fade();
  ed.exec('Page setup', C.setSlideSize(1280, 720));
  expect([await saveNow(), service.sizes]).toEqual([true, [1001]]);
  expect((await stored()).slides.every(slide => slide.transition.type === 'fade')).toBe(true);
});

it('saves when every slide is replaced', async () => {
  const { stored } = await editing(filled(600));
  const { slides } = ed.doc;
  ed.replaceDoc({ ...ed.doc, slides: slides.map(slide => ({ ...slide, id: 'new-' + slide.id })) });
  expect(await saveNow()).toBe(true);
  expect((await stored()).slides.map(slide => slide.id)).toEqual(all());
});

it('saves changes that are together larger than a request', async () => {
  const { service, stored } = await editing(filled(300, 'n'.repeat(8000)));
  ed.exec('Duplicate slides', C.duplicateSlides(all()));
  expect(await saveNow()).toBe(true);
  service.sizes = [];
  fade();
  expect([await saveNow(), service.sizes.length]).toEqual([true, 3]);
  const { slides } = await stored();
  expect([slides.length, slides.every(slide => slide.transition.type === 'fade')]).toEqual([600, true]);
});

const large = () => {
  const doc = filled(1000, 'n'.repeat(5000));
  doc.assets.photo = { id: 'photo', mime: 'image/png', data: 'data:image/png;base64,' + 'A'.repeat(4_000_000), w: 1, h: 1 };
  doc.slides[0].background = { color: 'theme:lt1', image: 'photo' };
  return doc;
};
it('imports a file that is larger than a request', async () => {
  const doc = large();
  const read = await (await editing(doc)).stored();
  expect([read.slides.length, read.slides[0].notes.length, read.assets.photo.data === doc.assets.photo.data]).toEqual([1000, 5000, true]);
});

it('leaves no part of a file that could not be imported', async () => {
  const service = new Service();
  service.fails = 4;
  await expect(new HostedPresentations(service.request, 'household', 'ana').create(large())).rejects.toThrow('STORAGE');
  expect(service.deleted).toBe(true);
});

it('saves a change of very many objects on a slide', async () => {
  const doc = createPresentation();
  const [shape] = doc.slides[0].elements;
  doc.slides[0].elements = Array.from({ length: 257 }, (_, number) => ({ ...shape, id: 'o' + number }));
  const { stored } = await editing(doc);
  ed.exec('Move', C.setGeometry({ kind: 'slide', id: ed.slide.id }, Object.fromEntries(ed.slide.elements.map(({ id }) => [id, { x: 5 }]))));
  expect(await saveNow()).toBe(true);
  expect((await stored()).slides[0].elements.filter(element => element.x === 5)).toHaveLength(257);
});

it('stores pictures apart from the slide, so that large photos on one slide do not stop saving', async () => {
  const { service, stored } = await editing();
  const photo = (id: string) => ({ id, mime: 'image/png', data: 'data:image/png;base64,' + id[0].repeat(5_000_000), w: 1, h: 1 });
  for (const id of ['a', 'b', 'c']) {
    ed.exec('Insert image', d => {
      C.addAsset(photo(id))(d);
      C.addElements(ed.ref, [createImage(id, 0, 0, 100, 100)])(d);
    });
    expect(await saveNow()).toBe(true);
  }
  ed.exec('Background', d => {
    C.addAsset(photo('d'))(d);
    C.setSlideProps(all(), { background: { color: 'theme:lt1', image: 'd' } })(d);
  });
  ed.exec('Duplicate', C.pasteElements(ed.ref, ed.slide.elements, 12, []));
  expect(await saveNow()).toBe(true);
  expect(JSON.stringify(service.parts.get('slide:' + ed.slide.id)).length).toBeLessThan(20_000);
  const { assets, slides } = await stored();
  expect([Object.values(assets).map(({ data }) => data.length), slides[0].elements.filter(({ type }) => type === 'image').length])
    .toEqual([Array(4).fill(photo('a').data.length), 6]);
});

it('refuses text and objects that make a slide too large, and goes on saving', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { service, client } = await editing();
  const [shape] = ed.slide.elements;
  expect(ed.exec('Paste', C.addElements(ed.ref, Array.from({ length: 20_000 }, (_, number) => ({ ...shape, id: 'o' + number }))))).toBe(false);
  expect(ed.toasts.at(-1)!.text).toBe('Could not paste: A slide can have at most 2.6 MB of text and objects. Pictures do not count.');
  ed.exec('Notes', C.setSlideProps(all(), { notes: 'n'.repeat(2_500_000) }));
  expect(await saveNow()).toBe(true);
  ed.exec('Notes', C.setSlideProps(all(), { notes: 'é'.repeat(1_400_000) }));
  ed.exec('Notes', C.setSlideProps(all(), { notes: 'Later' }));
  expect([await saveNow(), service.parts.get('slide:' + ed.slide.id).notes]).toEqual([true, 'Later']);
  const layouts = ed.doc.layouts.map(layout => ({ ...layout, name: 'n'.repeat(2_700_000) }));
  expect(ed.exec('Layout', d => { d.layouts = layouts; })).toBe(false);

  const revision = service.revision;
  for (const doc of [filled(1, 'n'.repeat(2_700_000)), { ...createPresentation(), assets: {
    big: { id: 'big', mime: 'image/png', data: 'data:image/png;base64,' + 'A'.repeat(28_000_000), w: 1, h: 1 } }, extra: 'big' } as Presentation]) {
    await expect(client.create(doc)).rejects.toThrow(/at most 2.6 MB|too large/);
  }
  expect(service.revision).toBe(revision);
});

it('refuses more slides than can be stored, and goes on saving', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { service } = await editing(filled(1000));
  const [first] = ed.doc.slides;
  for (const recipe of [C.addSlide(first.layoutId), C.duplicateSlides([first.id]), C.insertSlides([first], 1)]) {
    expect(ed.exec('Add slide', recipe)).toBe(false);
    expect(ed.toasts.at(-1)!.text).toBe('Could not add slide: A presentation can have at most 1000 slides.');
  }
  ed.exec('Notes', C.setSlideProps([first.id], { notes: 'Later' }));
  expect([await saveNow(), service.parts.get('slide:' + first.id).notes]).toEqual([true, 'Later']);
  await expect(editing(filled(1001))).rejects.toThrow('at most 1000 slides');
});
