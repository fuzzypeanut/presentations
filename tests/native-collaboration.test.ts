import { isDeepStrictEqual as matches } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configureAdapters, createLocalAdapters } from '../src/adapters/local';
import { configureFileHost, saveNow } from '../src/editor/actions';
import { ed } from '../src/editor/store.svelte';
import { createImage, createPresentation } from '../src/model/defaults';
import type { Presentation, Slide } from '../src/model/types';
import { transient } from '../src/native/availability';
import { HostedPresentations } from '../src/native/services';

type Stored = { revision: number; body: any };
const failure = (status: number) => Object.assign(new Error('Request failed.'), { status });
const copy = <T>(value: T): T => structuredClone(value);

/** The save, read and synchronization rules of backend/decks.rs and backend/delta.rs for one deck. */
class Server {
  revision = 0;
  parts = new Map<string, Stored[]>();
  receipts = new Map<string, { body: string; revision: number }>();
  saves = 0;
  beforeSave?: () => void | Promise<void>;
  beforePart?: (key: string) => void | Promise<void>;
  role = 'editor';
  loseResponse = false;
  offline = false;

  at(key: string, revision = this.revision) {
    return this.parts.get(key)?.filter(part => part.revision <= revision).at(-1)?.body ?? null;
  }
  put(key: string, body: any) {
    this.parts.set(key, [...this.parts.get(key) ?? [], { revision: this.revision, body: copy(body) }]);
  }
  request = async <T>(path: string, options: RequestInit = {}): Promise<T> => {
    await Promise.resolve();
    if (this.offline) throw new TypeError('Failed to fetch');
    const query = new URL(path, 'https://fp.example').searchParams;
    if (query.has('sync')) {
      const since = Number(query.get('at') ?? 0);
      return { revision: this.revision, role: this.role, peers: [], reset: false,
        parts: [...this.parts].filter(([, list]) => list.at(-1)!.revision > since).map(([key]) => key) } as T;
    }
    if (query.has('part')) {
      const [key, revision] = [query.get('part')!, Number(query.get('at'))];
      await this.beforePart?.(key);
      if (this.role === 'viewer' && this.parts.get(key)!.at(-1)!.revision > revision) throw failure(412);
      return copy(this.at(key, revision)) as T;
    }
    if (options.method !== 'POST') return { revision: this.revision, title: this.at('meta').title } as T;
    const body = String(options.body);
    const command = JSON.parse(body);
    const receipt = this.receipts.get(command.requestId);
    if (receipt) {
      if (receipt.body !== body) throw failure(409);
      return { id: command.id, revision: receipt.revision } as T;
    }
    if (command.operation === 'save') {
      this.saves++;
      await this.beforeSave?.();
      const expected = Number(new Headers(options.headers).get('If-Match')!.replaceAll('"', ''));
      for (const part of command.parts) {
        const base = this.at(part.key, expected), head = copy(this.at(part.key));
        if (!part.objects) { if (!matches(base, head)) throw failure(412); continue; }
        part.body = head;
        for (const { id, value } of part.objects) {
          const index = head.elements.findIndex((element: any) => element.id === id);
          if (index < 0 || !matches(base.elements.find((element: any) => element.id === id), head.elements[index])) throw failure(412);
          head.elements[index] = value;
        }
      }
    }
    this.revision++;
    for (const part of command.parts) this.put(part.key, part.body);
    this.receipts.set(command.requestId, { body, revision: this.revision });
    if (this.loseResponse) { this.loseResponse = false; throw new TypeError('Failed to fetch'); }
    return { id: command.id, revision: this.revision } as T;
  };
}

/** One edit of one object. */
function rename(doc: Presentation, slide: number, element: number, name: string): Presentation {
  const next = copy(doc);
  (next.slides[slide].elements[element] as any).name = name;
  return next;
}
const nameOf = (doc: Presentation, slide: number, element: number) => (doc.slides[slide].elements[element] as any).name;

async function shared() {
  const server = new Server();
  const [ana, ben] = ['ana', 'ben'].map(actor => new HostedPresentations(server.request, 'household', actor));
  const start = createPresentation();
  const first = start.slides[0];
  while (first.elements.length < 2) first.elements.push({ ...copy(first.elements[0]), id: crypto.randomUUID() });
  start.slides.push({ ...copy(first), id: crypto.randomUUID(), elements: first.elements.map(element => ({ ...copy(element), id: crypto.randomUUID() })) } as Slide);
  const { id } = await ana.create(start);
  return { server, id, ana, ben, mine: await ana.load(id), theirs: await ben.load(id) };
}
const latest = (server: Server, id: string) => new HostedPresentations(server.request, 'household', 'reader').load(id);

describe('hosted collaboration', () => {
  afterEach(() => {
    vi.useRealTimers();
    configureFileHost(undefined);
    configureAdapters(createLocalAdapters());
  });

  it('keeps saving an object that is still being edited while a member edits another one', async () => {
    const { server, id, ana, ben, mine, theirs } = await shared();
    await ben.save(rename(theirs, 0, 1, 'Ben'));
    let doc = rename(mine, 0, 0, 'Ana 1');
    await ana.save(doc);
    // No synchronization happens between a member's own consecutive saves of one object.
    await ana.save(doc = rename(doc, 0, 0, 'Ana 2'));
    await ana.save(doc = rename(doc, 0, 0, 'Ana 3'));
    const stored = await latest(server, id);
    expect([nameOf(stored, 0, 0), nameOf(stored, 0, 1)]).toEqual(['Ana 3', 'Ben']);
    const update = await ana.live(id, { slideId: doc.slides[0].id, objectIds: [] });
    const shown = await ana.refresh(id, update.revision, update.parts, update.reset, () => true);
    expect([nameOf(shown!, 0, 0), nameOf(shown!, 0, 1)]).toEqual(['Ana 3', 'Ben']);
  });

  it('keeps what a member changed while a change too large for one request is saved', async () => {
    for (const when of [1, 2]) {
      const { server, id, ana, mine, theirs } = await shared();
      server.beforeSave = () => {
        if (server.saves !== when) return;
        server.revision++;
        server.put('slide:' + theirs.slides[1].id, rename(theirs, 1, 1, 'Ben').slides[1]);
      };
      await ana.save({ ...mine, slides: mine.slides.map(slide => ({ ...slide, notes: 'n'.repeat(1_500_000) })) });
      const stored = await latest(server, id);
      expect([nameOf(stored, 1, 1), ...stored.slides.map(slide => slide.notes.length)]).toEqual(['Ben', 1_500_000, 1_500_000]);
    }
  });

  it('stops a save that members keep overtaking, keeps the edit and saves it once they pause', async () => {
    const { server, id, ana, mine, theirs } = await shared();
    let others = 0;
    let doc = theirs;
    // Another member's change of one slide is committed just before each of these saves, which restructure that slide.
    server.beforeSave = () => {
      if (server.saves > 200) throw new Error('The save has no bound.');
      server.revision++;
      doc = rename(doc, 1, 1, 'Ben ' + ++others);
      server.put('slide:' + doc.slides[1].id, doc.slides[1]);
    };
    const edited = copy(mine);
    edited.slides[1].elements.push({ ...copy(edited.slides[1].elements[0]), id: crypto.randomUUID(), name: 'Ana' } as any);
    const error = await ana.save(edited).catch((problem: unknown) => problem);
    expect(transient(error)).toBe(true);
    expect(server.saves).toBeLessThanOrEqual(20);
    expect((await latest(server, id)).slides[1].elements.some((element: any) => element.name === 'Ana')).toBe(false);
    server.beforeSave = undefined;
    await ana.save(edited);
    const stored = await latest(server, id);
    expect(nameOf(stored, 1, 1)).toBe('Ben ' + others);
    expect(stored.slides[1].elements.some((element: any) => element.name === 'Ana')).toBe(true);
  });

  it('opens and follows a presentation for a viewer while a member keeps changing it', async () => {
    const { server, id, theirs } = await shared();
    const viewer = new HostedPresentations(server.request, 'household', 'viewer');
    server.role = 'viewer';
    let doc = theirs, others = 0;
    // The service refuses the slide at the revision the reading began with, because it has changed since.
    const change = (slide: number) => {
      server.revision++;
      doc = rename(doc, slide, 0, 'Ben ' + ++others);
      server.put('slide:' + doc.slides[slide].id, doc.slides[slide]);
    };
    const during = (times: number) => {
      server.beforePart = key => { if (key === 'slide:' + doc.slides[1].id && times-- > 0) change(times % 2); };
    };
    during(3);
    const shown = await viewer.load(id);
    expect([nameOf(shown, 0, 0), nameOf(shown, 1, 0)]).toEqual([nameOf(doc, 0, 0), nameOf(doc, 1, 0)]);
    expect(viewer.revision(id)).toBe(server.revision);
    change(1);
    const update = await viewer.live(id);
    during(2);
    const next = await viewer.refresh(id, update.revision, update.parts, update.reset, () => true);
    expect([nameOf(next!, 0, 0), nameOf(next!, 1, 0)]).toEqual([nameOf(doc, 0, 0), nameOf(doc, 1, 0)]);
    expect(viewer.revision(id)).toBe(server.revision);
    during(Infinity);
    expect(transient(await viewer.load(id).catch((problem: unknown) => problem))).toBe(true);
  });

  it('keeps content of a later release while both releases change one slide', async () => {
    const { server, id, ana, ben } = await shared();
    // A later release stored an object, fields and an asset that this one does not know.
    const key = 'slide:' + server.at('meta').slideIds[0];
    const clip = { id: 'clip', type: 'video', source: { assetId: 'movie' } };
    const slide = copy(server.at(key));
    server.revision++;
    server.put(key, { ...slide, audio: 'song', elements: [clip, ...slide.elements] });
    server.put('meta', { ...server.at('meta'), sections: [1], assetIds: ['movie'] });
    server.put('asset:movie', { id: 'movie', mime: 'video/webm', chunks: 1 });
    server.put('chunk:movie:0', 'data:video/webm;codecs=vp9,opus;base64,AAAA');
    const [mine, theirs] = [await ana.load(id), await ben.load(id)];
    expect([ana.unreadable(id), 'slideIds' in mine, server.revision]).toEqual([false, false, 2]);

    // The later release changes its object while this one changes another object, and then the list of objects.
    const changed = { ...clip, source: { assetId: 'movie', start: 3 } };
    server.beforeSave = () => {
      server.beforeSave = undefined;
      server.revision++;
      server.put(key, { ...server.at(key), elements: [changed, ...slide.elements] });
    };
    await ana.save(rename(mine, 0, 1, 'Ana'));
    expect(server.at(key)).toMatchObject({ audio: 'song', elements: [changed, { name: 'Ana' }, {}] });
    const added = copy(theirs);
    added.slides[0].notes = 'Ben';
    added.slides[0].elements.push({ ...copy(added.slides[0].elements[1]), id: 'added' } as any);
    added.title = 'Renamed';
    await ben.save(added);
    expect(server.at(key)).toMatchObject({ audio: 'song', notes: 'Ben', elements: [changed, { name: 'Ana' }, {}, { id: 'added' }] });
    expect(server.at(key).elements[0]).toEqual(changed);
    expect(server.at('meta')).toMatchObject({ title: 'Renamed', sections: [1], assetIds: ['movie'] });

    // A file that cannot be kept makes the presentation view-only, so a change of the title does not remove it.
    server.put('chunk:movie:0', 'data:video/webm;base64,AAA');
    const viewed = await ana.load(id);
    expect(ana.unreadable(id)).toBe(true);
    await expect(ana.save({ ...viewed, title: 'Again' })).rejects.toThrow('could not be read');
    expect(server.at('meta')).toMatchObject({ title: 'Renamed', assetIds: ['movie'] });

    // A version that this release cannot read is refused, and nothing is written.
    server.put('meta', { ...server.at('meta'), schema: 2 });
    const saves = server.saves;
    await expect(ana.load(id)).rejects.toThrow('newer version');
    expect(server.saves).toBe(saves);
  });

  it('opens a presentation with an empty image, as earlier imports stored it, for editing', async () => {
    const doc = createPresentation();
    const data = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2xsAAAAASUVORK5CYII=';
    for (const [id, content] of [['empty', 'data:image/png;base64,'], ['whole', data]]) {
      doc.assets[id] = { id, mime: 'image/png', data: content, w: 1, h: 1 };
      doc.slides[0].elements.push(createImage(id, 0, 0, 10, 10));
    }
    const server = new Server();
    const ana = new HostedPresentations(server.request, 'household', 'ana');
    const { id } = await ana.create(doc);
    const opened = await ana.load(id);
    expect(ana.unreadable(id)).toBe(false);
    await ana.save({ ...opened, title: 'Renamed' });
    const stored = await latest(server, id);
    expect(server.at('meta').title).toBe('Renamed');
    expect(stored.slides).toEqual(opened.slides);
    expect(stored.slides[0].elements.filter((element) => element.type === 'image')).toHaveLength(2);
    expect(Object.values(stored.assets).map((asset) => asset.data)).toEqual([data]);
  });

  it('keeps its own save when an update from before that save arrives after it', async () => {
    const { server, id, ana, ben, mine, theirs } = await shared();
    await ben.save(rename(theirs, 0, 1, 'Ben'));
    const update = await ana.live(id, { slideId: mine.slides[0].id, objectIds: [] });
    const doc = rename(mine, 0, 0, 'Ana 1');
    await ana.save(doc);
    const shown = await ana.refresh(id, update.revision, update.parts, update.reset, () => true) ?? doc;
    expect(nameOf(shown, 0, 0)).toBe('Ana 1');
    await ana.save(rename(shown, 0, 0, 'Ana 2'));
    const stored = await latest(server, id);
    expect([nameOf(stored, 0, 0), nameOf(stored, 0, 1)]).toEqual(['Ana 2', 'Ben']);
  });

  it('does not let a restored draft undo a change that the editor has not received', async () => {
    const { server, id, ana, ben, mine, theirs } = await shared();
    let doc = rename(mine, 0, 0, 'Ana 1');
    // An editor without draftRevision() marks a draft with the revision that it last observed.
    const draftRevision = () => (ana.draftRevision ?? ana.revision).call(ana, id);
    await ana.save(doc);
    expect(draftRevision()).toBe(server.revision);
    await ben.save(rename(theirs, 0, 1, 'Ben'));
    // Both saves happen while the member keeps typing, so the editor never receives Ben's change.
    await ana.save(doc = rename(doc, 0, 0, 'Ana 2'));
    await ana.save(doc = rename(doc, 0, 0, 'Ana 3'));
    const draft = { revision: draftRevision(), content: rename(doc, 0, 0, 'Ana 4') };
    // The page reloads. The editor restores a draft only at the revision that it was made from.
    const reloaded = new HostedPresentations(server.request, 'household', 'ana');
    await reloaded.load(id);
    if (draft.revision === reloaded.revision(id)) await reloaded.save(draft.content);
    expect(nameOf(await latest(server, id), 0, 1)).toBe('Ben');
    const update = await ana.live(id, { slideId: doc.slides[0].id, objectIds: [] });
    await ana.refresh(id, update.revision, update.parts, update.reset, () => true);
    expect(draftRevision()).toBe(server.revision);
  });

  it('refuses to delete the last two slides from two sides', async () => {
    const { server, id, ana, ben, mine, theirs } = await shared();
    await ben.save({ ...theirs, slides: [theirs.slides[0]] });
    await expect(ana.save({ ...mine, slides: [mine.slides[1]] })).rejects.toMatchObject({ status: 412 });
    expect((await latest(server, id)).slides).toHaveLength(1);
  });

  it('adds an object to a slide that a member changed at the same time', async () => {
    const { server, id, ana, ben, mine, theirs } = await shared();
    await ben.save(rename(theirs, 0, 1, 'Ben'));
    const doc = copy(mine);
    const added = { ...copy(doc.slides[0].elements[0]), id: crypto.randomUUID() };
    doc.slides[0].elements.push(added);
    await ana.save(doc);
    const stored = await latest(server, id);
    expect(nameOf(stored, 0, 1)).toBe('Ben');
    expect(stored.slides[0].elements.map(element => element.id)).toEqual(doc.slides[0].elements.map(element => element.id));
  });

  it('combines slides that two members add, move and delete', async () => {
    const { server, id, ana, ben, mine, theirs } = await shared();
    const blank = (doc: Presentation) => ({ ...copy(doc.slides[1]), id: crypto.randomUUID(), elements: [] });
    const [fromBen, fromAna] = [blank(theirs), blank(mine)];
    await ben.save({ ...theirs, slides: [theirs.slides[1], theirs.slides[0], fromBen] });
    await ana.save({ ...mine, slides: [mine.slides[0], fromAna, mine.slides[1]] });
    expect((await latest(server, id)).slides.map(slide => slide.id))
      .toEqual([mine.slides[1].id, mine.slides[0].id, fromAna.id, fromBen.id]);
    const [left, right] = [await ana.load(id), await ben.load(id)];
    await ben.save(rename(right, 1, 0, 'Ben'));
    await expect(ana.save({ ...left, slides: left.slides.filter((_, index) => index !== 1) })).rejects.toMatchObject({ status: 412 });
  });

  it('refuses to overwrite an object that a member changed first', async () => {
    const { server, id, ana, ben, mine, theirs } = await shared();
    await ben.save(rename(theirs, 0, 0, 'Ben'));
    await expect(ana.save(rename(mine, 0, 0, 'Ana'))).rejects.toMatchObject({ status: 412 });
    expect(nameOf(await latest(server, id), 0, 0)).toBe('Ben');
  });

  it('applies a save once when its response was lost and editing continued', async () => {
    const { server, id, ana, mine } = await shared();
    server.loseResponse = true;
    await expect(ana.save(rename(mine, 0, 0, 'Ana 1'))).rejects.toThrow('Failed to fetch');
    await ana.save(rename(mine, 0, 0, 'Ana 2'));
    expect(nameOf(await latest(server, id), 0, 0)).toBe('Ana 2');
    expect(server.revision).toBe(3);
  });

  it('shows a change that arrives while members keep saving', async () => {
    const { server, id, ana, ben, mine, theirs } = await shared();
    await ben.save(rename(theirs, 0, 1, 'Ben 1'));
    const update = await ana.live(id, { slideId: mine.slides[0].id, objectIds: [] });
    await ben.save(rename(theirs, 0, 1, 'Ben 2'));
    const shown = await ana.refresh(id, update.revision, update.parts, update.reset, () => true);
    expect(shown && nameOf(shown, 0, 1)).toBe('Ben 1');
    expect(server.revision).toBe(3);
  });

  it('saves by itself after the service is reachable again', async () => {
    const { server, id, ana, mine } = await shared();
    configureAdapters({ persistence: ana, revisions: ana });
    configureFileHost({ create: async () => {}, open: () => {}, library: () => {} });
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    ed.replaceDoc(rename(mine, 0, 0, 'Offline'));
    server.offline = true;
    expect(await saveNow()).toBe(false);
    expect(ed.saveState).toBe('error');
    await vi.advanceTimersByTimeAsync(4000);
    expect(ed.saveState).toBe('error');
    server.offline = false;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ed.saveState).toBe('saved');
    expect(nameOf(await latest(server, id), 0, 0)).toBe('Offline');
  });
});

describe('the limit of the stored presentations', () => {
  it('names the reason and the remedy when no presentation can be stored', async () => {
    const refusal = (code: string) => new HostedPresentations(async () => { throw Object.assign(new Error('Refused.'), { status: 413, code }); }, 'household', 'ana');
    const doc = createPresentation();
    await expect(refusal('STORAGE_LIMIT').create(doc)).rejects.toThrow(/space for your presentations is full.*Deleting presentations does not free space.*administrator/);
    await expect(refusal('DECK_TOO_LARGE').create(doc)).rejects.toThrow('Refused.');
  });
});
