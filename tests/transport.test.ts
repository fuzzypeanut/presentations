import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { request } from '../../sdk-typescript/src/transport';
import { configureAdapters, createLocalAdapters } from '../src/adapters/local';
import { configureFileHost, saveNow } from '../src/editor/actions';
import { ed } from '../src/editor/store.svelte';
import { createPresentation } from '../src/model/defaults';
import { untilAvailable } from '../src/native/availability';
import { HostedPresentations } from '../src/native/services';

// The editor on the platform's own transport. Only `fetch` is simulated.
const base = '/api/v1/plugins/org.fuzzypeanut.presentations';
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const page = () => new Response('<!doctype html><title>Please wait</title>', { headers: { 'Content-Type': 'text/html' } });
const brokenOff = () => new Response(new ReadableStream({
  start(body) { body.enqueue(new TextEncoder().encode('{"id":"deck","rev')); body.error(new TypeError('network error')); },
}));

/** The revision and replay rules of the service for one presentation. */
class Service {
  revision = 0;
  title = '';
  parts = new Map<string, any>();
  changed: string[] = [];
  writes: { id: string; body: string; applied: boolean }[] = [];
  receipts = new Map<string, number>();
  /** Answers one write in place of the service, which may have stored it. */
  lose?: { stored: boolean; answer: () => Response };
  reads: (() => Response)[] = [];

  constructor() {
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => this.answer(new URL(path, 'https://fp.example').searchParams, init));
  }
  private answer(query: URLSearchParams, init: RequestInit) {
    if (query.has('sync')) return json({ revision: this.revision, role: 'owner', peers: [], reset: false, parts: this.changed });
    if (init.method !== 'POST') {
      return this.reads.shift()?.() ?? json(query.has('part') ? this.parts.get(query.get('part')!) ?? null
        : { id: 'deck', revision: this.revision, title: this.title, role: 'owner' });
    }
    const body = String(init.body), command = JSON.parse(body), id = command.requestId;
    const lost = this.lose;
    this.lose = undefined;
    if (lost && !lost.stored) {
      this.writes.push({ id, body, applied: false });
      return lost.answer();
    }
    const known = this.receipts.get(id);
    const expected = new Headers(init.headers).get('If-Match');
    if (known === undefined && expected && expected !== `"${this.revision}"`) return json({ code: 'STALE' }, 412);
    this.writes.push({ id, body, applied: known === undefined });
    if (known === undefined) {
      this.title = command.title ?? this.title;
      for (const part of command.parts) this.parts.set(part.key, part.objects ? { ...this.parts.get(part.key),
        elements: this.parts.get(part.key).elements.map((element: any) => part.objects.find((object: any) => object.id === element.id)?.value ?? element) } : part.body);
      this.receipts.set(id, ++this.revision);
    }
    return lost?.answer() ?? json({ id: command.id, revision: this.receipts.get(id) });
  }
}
async function opened() {
  const service = new Service();
  const client = new HostedPresentations((path, options) => request(base + path, options), 'household', 'ana');
  const { id } = await client.create(createPresentation());
  service.writes = [];
  const slide = () => service.parts.get('slide:' + service.parts.get('meta').slideIds[0]);
  return { service, client, id, slide, doc: await client.load(id) };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => {
  configureAdapters(createLocalAdapters());
  configureFileHost(undefined as never);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

for (const [answer, name] of [[brokenOff, 'breaks off'], [page, 'is a page of a proxy']] as const) {
  for (const stored of [true, false]) {
    it(`saves once and by itself when the answer ${name} and the edit was ${stored ? '' : 'not '}stored`, async () => {
      const { service, client, doc, slide } = await opened();
      configureAdapters({ persistence: client, revisions: client });
      configureFileHost({ create: async () => {}, open: () => {}, library: () => {} });
      const note = (notes: string) => ed.replaceDoc({ ...doc, slides: doc.slides.map((item, index) => index ? item : { ...item, notes }) });
      service.lose = { stored, answer };
      note('First');
      expect(await saveNow()).toBe(false);
      await vi.advanceTimersByTimeAsync(20_000);
      expect([ed.saveState, slide().notes]).toEqual(['saved', 'First']);
      expect(service.writes).toHaveLength(2);
      expect(service.writes[1].body).toBe(service.writes[0].body);
      expect(service.writes.filter(write => write.applied)).toHaveLength(1);
      note('Second');
      expect(await saveNow()).toBe(true);
      expect([slide().notes, service.revision]).toEqual(['Second', 3]);
    });
  }
}

it('waits while a proxy answers for the service as a presentation opens', async () => {
  const { service, client, id } = await opened();
  service.reads = [page, page];
  const loaded = untilAvailable(() => client.load(id), () => true);
  await vi.advanceTimersByTimeAsync(4000);
  expect((await loaded).id).toBe(id);
});

/** Without an id an object cannot be kept. */
const video = { type: 'video', x: 0, y: 0, w: 10, h: 10 };

it('never writes a slide that holds an object it cannot read', async () => {
  const { service, client, id, slide } = await opened();
  slide().elements.push(video);
  const doc = await client.load(id);
  expect(client.unreadable(id)).toBe(true);
  // Changing a property of the slide would store the whole slide again.
  const edited = { ...doc, slides: doc.slides.map(item => ({ ...item, notes: 'Changed' })) };
  await expect(client.save(edited)).rejects.toThrow('could not be read');
  expect([slide().elements.at(-1), service.writes]).toEqual([video, []]);
});

it('does not save over an object that a member added and that it cannot read', async () => {
  const { service, client, id, doc, slide } = await opened();
  slide().elements.push(video);
  service.revision++;
  service.changed = ['slide:' + doc.slides[0].id];
  await expect(client.save({ ...doc, slides: doc.slides.map(item => ({ ...item, notes: 'Changed' })) })).rejects.toThrow('could not be read');
  expect([client.unreadable(id), slide().elements.at(-1), service.writes]).toEqual([true, video, []]);
});
