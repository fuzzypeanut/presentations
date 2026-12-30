import type { DocumentSummary, PersistenceAdapter, RevisionHistoryAdapter } from '../adapters/interfaces';
import { createPresentation } from '../model/defaults';
import { isContent } from '../model/content';
import { incomplete, inspect, normalize, normalizeSlide, pruneAssets } from '../model/serialize';
import { MAX_CHUNKS, requireRoom, requireSize, storable, storedTitle } from '../model/limits';
import { mergePresentations } from './merge';
import { transient, watched } from './availability';
import { LocalDraftJournal } from './drafts';
import type { Asset, Presentation, Slide } from '../model/types';

export type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
export interface Summary extends DocumentSummary {
  revision: number;
  updatedAt: string;
  role: Role;
  starred: boolean;
}
type Descriptor = Omit<Presentation, 'slides' | 'assets'> & { slideIds: string[]; assetIds: string[] };
export type Role = 'owner' | 'editor' | 'commenter' | 'viewer';
export type View = 'personal' | 'recent' | 'shared' | 'starred';
export type Grant = ({ recipient: string } | { groupId: string }) & { role: Exclude<Role, 'owner'>; displayName?: string; disambiguator?: string };
export type Review = {id: string; actor: string; body: string; parent: string | null; objectId: string | null; resolved: boolean};
export type Selection = {slideId: string; objectIds: string[]};
export type Peer = {actor: string; selection: Selection};
type Part = { key: string; body: unknown } | {key: string; objects: {id: string; value: unknown}[]};
type Head = { id: string; revision: number };
type AssetDescriptor = Omit<Asset, 'data'> & { chunks: number };
const blockSize = 900_000;
const maximumRequest = 2_700_000;
/** Every slide changed or removed, and `meta`. The service has the same limit. */
const maximumParts = 1001;
const maximumObjects = 256;
const path = '/decks';
const saveAttempts = 20;
const readAttempts = 20;
// `transient` accepts this status: no change of the same object was found, so the editor keeps its draft and saves again.
const busy = () => Object.assign(new Error('Other members are changing this presentation. Your edits are kept and will be saved.'), { status: 429 });

/** The state of a presentation that this browser last read or wrote. */
interface Observed {
  revision: number;
  /** The stored presentation at `revision`. */
  doc: Presentation;
  /** What the editor's copy is based on. It differs from `doc` until the editor receives members' changes. */
  seen: Presentation;
  /** The revision of this editor's save when it was committed after a member's change, so `doc` is older than it. */
  behind?: number;
  /** `doc` has a member's change that the editor has not received. */
  ahead?: boolean;
}
type Receipt = { body: string; revision?: number };
/** A save whose result is not yet known. Sending it again with the same receipts applies it at most once. */
interface Attempt { doc: Presentation; merged: Presentation; from: Observed; receipts: Map<string, Receipt> }

function descriptor(doc: Presentation): Descriptor {
  const { slides, assets, ...rest } = doc;
  return { ...rest, meta: { ...rest.meta, modified: rest.meta.created }, slideIds: slides.map(slide => slide.id), assetIds: Object.keys(assets) };
}

const bytes = (text: string) => new TextEncoder().encode(text).length;
/** Whether a change fits in one request, with room for its identifier. */
const fits = (command: { parts: Part[] }) => command.parts.length <= maximumParts
  // Without writing all pictures of a presentation as one text only to measure it.
  && command.parts.reduce((size, part) => size + ('body' in part && typeof part.body === 'string' ? part.body.length : 0), 0) < maximumRequest
  && bytes(JSON.stringify(command)) < maximumRequest - 1000;

/** As few requests as possible. */
function batches(parts: Part[]): Part[][] {
  const lists: Part[][] = [];
  let room = 0;
  for (const part of parts) {
    const size = bytes(JSON.stringify(part)) + 1;
    if (size > room || lists.at(-1)!.length === maximumParts) {
      lists.push([]);
      room = maximumRequest - 1000;
    }
    lists.at(-1)!.push(part);
    room -= size;
  }
  return lists;
}

const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function slidePart(slide: Slide, previous?: Slide): Part | undefined {
  const key = 'slide:' + slide.id;
  if (slide === previous || equal(slide, previous)) return;
  if (previous) {
    const {elements, ...properties} = slide;
    const {elements: old, ...oldProperties} = previous;
    if (equal(properties, oldProperties) && elements.length === old.length
      && elements.every((element, index) => element.id === old[index].id)) {
      const objects = elements.flatMap((element, index) => equal(element, old[index]) ? [] : [{id: element.id, value: element}]);
      if (objects.length <= maximumObjects) return {key, objects};
    }
  }
  return {key, body: slide};
}

function assetParts(asset: Asset): Part[] {
  const { data, ...meta } = asset;
  const chunks = Math.ceil(data.length / blockSize);
  if (chunks > MAX_CHUNKS) throw new Error(`The picture ${asset.name ?? ''} is too large. Use one up to 16 MiB.`);
  return [
    { key: 'asset:' + asset.id, body: { ...meta, chunks } },
    ...Array.from({ length: chunks }, (_, index) => ({
      key: `chunk:${asset.id}:${index}`,
      body: data.slice(index * blockSize, (index + 1) * blockSize),
    })),
  ];
}

/** The text for a refusal that trying again cannot change. */
const full = 'The space for your presentations is full, so no new one can be stored. Deleting presentations does not free space. An administrator can raise the limit.';

export class HostedPresentations implements PersistenceAdapter, RevisionHistoryAdapter {
  /** Whether the presentation listed last has no space for a revision from before a large change. */
  paused = false;
  /** Where the revisions before the ones listed last begin, if there are any. */
  before: number | null = null;
  private observed = new Map<string, Observed>();
  private pending = new Map<string, Receipt>();
  private attempts = new Map<string, Attempt>();
  private selections = new Map<string, Selection>();
  private queue = Promise.resolve();

  private readonly request: Request;

  constructor(request: Request, private readonly organization: string, private readonly actor: string) {
    this.request = watched(request);
  }

  draft(id: string, onError: (failed: boolean) => void) {
    return new LocalDraftJournal(this.request, this.organization, this.actor, id, onError);
  }

  private async write(command: object, revision?: number, kept?: Map<string, Receipt>): Promise<Head> {
    const receipts = kept ?? this.pending;
    const replay = JSON.stringify(command);
    let receipt = receipts.get(replay);
    if (!receipt) {
      // The last check of the content. Without it, a refused character would keep every later change from being saved.
      const body = storable(JSON.stringify({ ...command, requestId: crypto.randomUUID() }));
      if (bytes(body) > maximumRequest) {
        throw new Error('This change exceeds the size limit. Make smaller edits and try again.');
      }
      receipt = { body, revision };
      receipts.set(replay, receipt);
    }
    try {
      return await this.request<Head>(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(receipt.revision ? { 'If-Match': '"' + receipt.revision + '"' } : {}) },
      body: receipt.body,
      }).then(response => { if (!kept) receipts.delete(replay); return response; });
    } catch (failure) {
      const {status, code} = (failure ?? {}) as {status?: number; code?: string};
      if (status && status >= 400 && status < 500 && !transient(failure)) receipts.delete(replay);
      throw code === 'STORAGE_LIMIT' ? Object.assign(new Error(full), {status, code}) : failure;
    }
  }

  async page(q = '', sort = 'recent', offset = 0, view: View = 'recent') {
    return this.request<{ items: Summary[]; next: number | null }>(
      path + '?' + new URLSearchParams({ q, sort, offset: String(offset), view }),
    );
  }

  async list(docId?: string, before?: number): Promise<any> {
    if (!docId) return (await this.page()).items.map(item => ({ ...item, modified: item.updatedAt }));
    const result = await this.request<{ items: { revision: number; changedAt: string; operation: string }[]; before?: number | null; paused?: boolean }>(
      path + '?' + new URLSearchParams({ id: docId, history: 'true', ...(before ? { at: String(before) } : {}) }),
    );
    this.paused = result.paused ?? false;
    this.before = result.before ?? null;
    return result.items.map(item => ({
      id: String(item.revision), docId, created: item.changedAt,
      label: item.operation === 'save' ? 'Autosave' : item.operation,
      slideCount: this.observed.get(docId)?.doc.slides.length ?? 0,
    }));
  }

  private part<T>(id: string, part: string, at: number) {
    return this.request<T>(path + '?' + new URLSearchParams({ id, part, at: String(at) }));
  }

  private async assets(ids: string[], part: <T>(key: string) => Promise<T>) {
    const assets: Record<string, Asset> = {};
    for (const assetId of ids) {
      const { chunks, ...meta } = await part<AssetDescriptor>('asset:' + assetId);
      if (!Number.isInteger(chunks) || chunks < 1 || chunks > MAX_CHUNKS) throw new Error('Invalid stored image.');
      const blocks: string[] = [];
      for (let i = 0; i < chunks; i++) blocks.push(await part(`chunk:${assetId}:${i}`));
      assets[assetId] = { ...meta, data: blocks.join('') };
    }
    return assets;
  }

  async thumbnail(item: Summary): Promise<Presentation> {
    const { slideIds, assetIds, ...meta } = await this.part<Descriptor>(item.id, 'meta', item.revision);
    const slide = await this.part<Slide>(item.id, 'slide:' + slideIds[0], item.revision);
    const bare = normalize({ ...meta, id: item.id, title: item.title, slides: [slide], assets: {} });
    const ids = new Set<string>();
    for (const page of [slide, ...bare.layouts, ...bare.masters]) {
      if (page.background?.image) ids.add(page.background.image);
      for (const element of page.elements) {
        if (element.type === 'image') ids.add(element.assetId);
        else if (isContent(element) && element.picture) ids.add(element.picture.assetId);
      }
    }
    return normalize({ ...bare, assets: await this.assets(assetIds.filter(id => ids.has(id)), key => this.part(item.id, key, item.revision)) });
  }

  summary(id: string) {
    return this.request<Summary>(path + '?' + new URLSearchParams({id}));
  }

  recipients(id: string, query: string, cursor: string | undefined, signal: AbortSignal) {
    return this.request<import('../../../design-system/src/RecipientPicker.svelte').RecipientPage>(path+'/'+id+'/recipients',{
      method:'POST',headers:{'Content-Type':'application/json'},signal,body:JSON.stringify({query,cursor}),
    });
  }

  grants(id: string) {
    return this.request<{entries: Grant[]}>(path + '?' + new URLSearchParams({id, grants: 'true'}));
  }

  share(id: string, grant: ({recipient: string} | {groupId: string}) & {role: Grant['role'] | 'revoked'}) {
    return this.write({operation: 'share', id, grant});
  }

  comments(id: string, slide: string) {
    return this.request<{items: Review[]}>(path + '?' + new URLSearchParams({id, comments: slide}));
  }

  comment(id: string, comment: {id: string; slideId?: string; objectId?: string; parent?: string; body?: string; resolved?: boolean}) {
    return this.write({operation: 'comment', id, comment});
  }

  star(id: string, starred: boolean) {
    return this.write({operation: 'star', id, starred});
  }

  async restore(id: string, restore: number) {
    const head = await this.summary(id);
    await this.write({operation: 'restore', id, restore}, head.revision);
    return this.load(id);
  }

  /** The stored presentation has objects that this editor cannot read. Saving it could remove them. */
  unreadable(id: string) {
    const observed = this.observed.get(id);
    return !!observed && incomplete(observed.doc);
  }

  revision(id: string) { return this.observed.get(id)?.revision; }

  /** The revision that a local draft of the editor's copy can replace, or 0 when that would undo a member's change. */
  draftRevision(id: string) {
    const observed = this.observed.get(id);
    return observed && (observed.ahead || observed.behind ? 0 : observed.revision);
  }

  /** Without a selection, as in an audience window, members do not see this window as a collaborator. */
  async live(id: string, selection?: Selection) {
    if (selection) this.selections.set(id, selection);
    const revision = this.revision(id);
    return this.request<{revision: number; role: Role; peers: Peer[]; parts: string[]; reset: boolean}>(
      path + '?' + new URLSearchParams({id, sync: 'true', ...(revision ? {at: String(revision)} : {})}),
      selection ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(selection)} : {},
    );
  }

  async refresh(id: string, revision: number, keys: string[], reset: boolean, accept: () => boolean) {
    const previous = this.observed.get(id);
    if (!previous || this.attempts.has(id)) return;
    // An update from before this editor's own save would take that save back in the editor.
    if (previous.behind && revision < previous.behind) return;
    const current = previous.revision >= revision;
    if (current && previous.seen === previous.doc) return;
    const read = current ? previous : await this.stored(id, previous.doc, revision, keys, reset);
    const {doc} = read;
    if (this.observed.get(id) !== previous || !accept()) return;
    this.observed.set(id, {doc, revision: Math.max(read.revision, previous.revision), seen: doc});
    return doc;
  }

  /** The presentation at `revision` or, when it changes meanwhile, later. Reads only the parts that changed since `previous`. */
  private async stored(id: string, previous: Presentation, revision: number, keys: string[], reset: boolean) {
    if (!reset && keys.every(key => key.startsWith('slide:'))) {
      try {
        return {revision, doc: {...previous, slides: await Promise.all(previous.slides.map(slide =>
          keys.includes('slide:' + slide.id) ? this.part<Slide>(id, 'slide:' + slide.id, revision)
            .then(part => normalizeSlide(inspect(part, 3), previous.layouts)) : slide))}};
      } catch (failure) { if ((failure as {status?: number})?.status !== 412) throw failure; }
    }
    return this.whole(id, revision);
  }

  /**
   * All parts at one revision. The service gives viewers and commenters only the present parts. When one of them changed
   * after the reading began, it goes on at the newer revision with the parts that are still the same.
   */
  private async whole(id: string, revision: number, title?: string) {
    const parts = new Map<string, Promise<unknown>>();
    for (let attempt = 1; ; attempt++) {
      const part = <T>(key: string) => {
        let body = parts.get(key);
        if (!body) parts.set(key, body = this.part(id, key, revision));
        return body as Promise<T>;
      };
      try {
        const { slideIds, assetIds, ...meta } = await part<Descriptor>('meta');
        const slides: Slide[] = [];
        // Pin all parts to a single revision and keep I/O bounded for large decks.
        for (let cursor = 0; cursor < slideIds.length; cursor += 8) {
          slides.push(...await Promise.all(slideIds.slice(cursor, cursor + 8).map(slide => part<Slide>('slide:' + slide))));
        }
        const assets = await this.assets(assetIds, part);
        return {revision, doc: normalize({ ...meta, id, title: title ?? meta.title, slides, assets })};
      } catch (failure) {
        if ((failure as {status?: number})?.status !== 412) throw failure;
        if (attempt === readAttempts) throw busy();
        const update = await this.request<{revision: number; parts: string[]; reset: boolean}>(
          path + '?' + new URLSearchParams({id, sync: 'true', at: String(revision)}));
        const settled = await Promise.allSettled(parts.values());
        [...parts.keys()].forEach((key, index) => {
          if (update.reset || update.parts.includes(key) || settled[index].status === 'rejected') parts.delete(key);
        });
        revision = update.revision;
        title = undefined;
      }
    }
  }

  /** Reads what members stored since the last observed revision, without changing what the editor shows. */
  private async catchUp(id: string) {
    const previous = this.observed.get(id)!;
    const update = await this.live(id, this.selections.get(id) ?? {slideId: previous.seen.slides[0].id, objectIds: []});
    if (update.revision <= previous.revision) return false;
    const {doc, revision} = await this.stored(id, previous.doc, update.revision, update.parts, update.reset);
    this.observed.set(id, {doc, revision, seen: previous.seen, ahead: true});
    return true;
  }

  async load(id: string, version?: string): Promise<Presentation> {
    const item = await this.summary(id);
    const { doc, revision } = await (version ? this.whole(id, Number(version)) : this.whole(id, item.revision, item.title));
    if (!version) {
      this.attempts.delete(id);
      this.observed.set(id, { revision, doc, seen: doc });
    }
    return doc;
  }

  async create(doc = createPresentation(), label = 'Saved version'): Promise<any> {
    if (this.observed.has(doc.id)) {
      await this.save(doc);
      const revision = this.observed.get(doc.id)!.revision;
      return { id: String(revision), docId: doc.id, created: new Date().toISOString(), label, slideCount: doc.slides.length };
    }
    requireRoom(doc.slides.length);
    requireSize(doc);
    const cleaned = pruneAssets({ ...doc, id: crypto.randomUUID(), title: storedTitle(doc.title) });
    const command = (doc: Presentation) => ({ operation: 'create', id: doc.id, title: doc.title, slideCount: doc.slides.length,
      parts: [{ key: 'meta', body: descriptor(doc) }, ...doc.slides.map(slide => ({ key: 'slide:' + slide.id, body: slide })),
        ...Object.values(doc.assets).flatMap(assetParts)],
    });
    const store = async (doc: Presentation) => {
      await this.write(command(doc));
      this.observed.set(doc.id, { revision: 1, doc, seen: doc });
    };
    if (fits(command(cleaned))) await store(cleaned);
    else {
      // Begins with an empty slide. The rest follows like a change.
      const { id, layoutId } = cleaned.slides[0];
      await store({ ...cleaned, assets: {}, slides: [normalizeSlide({ id, layoutId, elements: [] }, cleaned.layouts)] });
      try { await this.save(cleaned); } catch (failure) {
        await this.remove(cleaned.id).catch(() => {});
        throw failure;
      }
    }
    return cleaned;
  }

  save(doc: Presentation): Promise<void> {
    const title = storedTitle(doc.title);
    const task = this.queue.then(() => this.saveChanges(pruneAssets(title === doc.title ? doc : { ...doc, title })));
    this.queue = task.catch(() => {});
    return task;
  }

  private async saveChanges(doc: Presentation) {
    if (!this.observed.has(doc.id)) throw new Error('Open this presentation in its own tab before editing.');
    const unconfirmed = this.attempts.get(doc.id);
    if (unconfirmed) {
      try { await this.commit(unconfirmed); } catch (failure) {
        // A refused save was never applied. Its changes are still part of the document that is saved below.
        if (this.attempts.has(doc.id)) throw failure;
      }
    }
    for (let attempt = 1; ; attempt++) {
      if (this.observed.get(doc.id)!.behind) await this.catchUp(doc.id);
      const from = this.observed.get(doc.id)!;
      if (incomplete(from.doc)) throw new Error('This presentation has objects that could not be read. It was not saved, so that they are not lost.');
      // Changes to different objects are combined. A change to the same object is refused here or by the server.
      const merged = pruneAssets(mergePresentations(from.seen, doc, from.doc));
      try { return await this.commit({doc, merged, from, receipts: new Map()}); } catch (failure) {
        if ((failure as {status?: number})?.status !== 412) throw failure;
        if (attempt === saveAttempts) throw busy();
        if (!await this.catchUp(doc.id)) throw failure;
      }
    }
  }

  private async commit(attempt: Attempt) {
    const {doc, merged, from, receipts} = attempt;
    this.attempts.set(doc.id, attempt);
    try {
      const {revision, uninterrupted} = await this.send(merged, from, receipts);
      this.observed.set(doc.id, uninterrupted ? {revision, doc: merged, seen: doc, ahead: from.ahead}
        // Another writer committed in between. Keep the old revision as the synchronization cursor.
        : {revision: from.revision, doc: from.doc, seen: doc, behind: revision});
      this.attempts.delete(doc.id);
    } catch (failure) {
      // Without a readable answer the write may be stored, so its request identifiers are used again. The Shell reports an
      // answer that is not JSON as an unknown outcome, which is transient. JSON of another form gives a TypeError here.
      if (!transient(failure) && !(failure instanceof TypeError)) this.attempts.delete(doc.id);
      throw failure;
    }
  }

  private async send(doc: Presentation, previous: Observed, receipts: Map<string, Receipt>) {
    const added: Part[] = [];
    const changed: Part[] = [];
    const last: Part[] = [];
    const old = previous.doc;
    const oldSlides = new Map(old.slides.map(slide => [slide.id, slide]));
    for (const slide of doc.slides) {
      const change = slidePart(slide, oldSlides.get(slide.id));
      if (change) (oldSlides.has(slide.id) ? changed : added).push(change);
      oldSlides.delete(slide.id);
    }
    for (const id of oldSlides.keys()) last.push({ key: 'slide:' + id, body: null });
    const meta = descriptor(doc);
    if (!equal(meta, descriptor(old))) last.push({ key: 'meta', body: meta });
    const command = (parts: Part[]) => ({
      operation: 'save', id: doc.id, parts,
      ...(doc.title !== old.title ? {title: doc.title} : {}),
      ...(doc.slides.length !== old.slides.length ? {slideCount: doc.slides.length} : {}),
    });
    // Members see a change as a whole. When it does not fit in one request, the new slides go ahead: nobody sees them
    // before `meta` names them. Only a change of the present slides that is still too large arrives in steps.
    let early: Part[] = [];
    let actions = [...added, ...changed, ...last];
    if (!fits(command(actions))) [early, actions] = [added, [...changed, ...last]];
    if (!fits(command(actions))) [early, actions] = [[...added, ...changed], last];
    const newAssets = Object.values(doc.assets).filter(asset => !equal(old.assets[asset.id], asset));
    // Upload large assets in parts before the revision that references them.
    // A failed upload never points the live deck at an incomplete asset.
    let revision = previous.revision;
    let uninterrupted = true;
    for (const parts of [...newAssets.flatMap(assetParts).map(part => [part]), ...batches(early)]) {
      const result = await this.write({ operation: 'save', id: doc.id, parts }, uninterrupted ? revision : previous.revision, receipts);
      uninterrupted &&= result.revision === revision + 1;
      revision = result.revision;
    }
    if (!actions.length) return {revision, uninterrupted};
    const next = await this.write(command(actions), uninterrupted ? revision : previous.revision, receipts);
    return {revision: next.revision, uninterrupted: uninterrupted && next.revision === revision + 1};
  }

  async rename(item: Summary, title: string) {
    await this.write({ operation: 'rename', id: item.id, title: storedTitle(title) }, item.revision);
  }
  async duplicate(item: Summary) {
    return this.write({ operation: 'duplicate', id: crypto.randomUUID(), title: [...item.title].slice(0, 153).join('') + ' (copy)', source: item.id });
  }
  async remove(id: string, knownRevision?: number) {
    const revision = knownRevision ?? (await this.request<Summary>(path + '?id=' + encodeURIComponent(id))).revision;
    await this.write({ operation: 'delete', id }, revision);
    this.observed.delete(id);
    this.attempts.delete(id);
  }
}
