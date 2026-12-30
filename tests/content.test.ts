import { beforeEach, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { render } from 'svelte/server';
import type { Content } from '../../sdk-typescript/src/content';
import * as A from '../src/editor/actions';
import { contentItems, insertFrom, openSource, refreshContent, type ContentRequest } from '../src/editor/contents';
import { liveContentReady, plainPresentation } from '../src/editor/liveContent';
import { ed } from '../src/editor/store.svelte';
import { exportOdp } from '../src/io/odp/export';
import { exportPptx } from '../src/io/pptx/export';
import * as C from '../src/model/commands';
import { fitTable, isContent, newSize, placedCells } from '../src/model/content';
import { createPresentation, createTextBox } from '../src/model/defaults';
import { deserialize, FILE_MAGIC, pruneAssets, serialize } from '../src/model/serialize';
import type { ContentElement, SlideElement } from '../src/model/types';
import { isUnknown } from '../src/model/unknown';
import ContentBox from '../src/render/ContentBox.svelte';
import { configureContents, contents } from '../src/render/contents.svelte';
import ContentForm from '../src/ui/ContentForm.svelte';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2xsAAAAASUVORK5CYII=';
const sheets = { pluginId: 'org.example.sheets', name: 'Sheets', interface: 'fp.content.provider', major: 1 } as any;
const place = { x: 10, y: 20, w: 300, h: 100, rotation: 0, opacity: 1 };
const origin = { type: 'content', interface: 'fp.content.provider', major: 1, provider: 'org.example.sheets', source: 'Sheets', reference: 'a-1' } as const;
const table = (text = '5') => ({ columns: 2, rows: [[{ text: 'Costs <b>', header: 'column' as const, colspan: 2 }], [{ text: 'May', header: 'row' as const }, { text, align: 'right' as const }]] });
const fixed = (id = 'fixed', text = '5'): ContentElement => ({ ...place, ...origin, id, live: false, alt: 'Costs in May', title: 'Costs, A1:B2', takenAt: '2026-12-30T10:00:00.000Z', outdated: false, table: table(text), picture: null });
const live = (id = 'live'): ContentElement => ({ ...place, ...origin, id, live: true, alt: 'Our costs', title: null, takenAt: null, outdated: false, table: null, picture: null });
const answer = (text = '5'): Content => ({ kind: 'table', name: 'Costs, A1:B2', alt: 'Costs in May', takenAt: '2026-12-31T10:00:00.000Z', outdated: false, table: table(text) });
const chart: Content = { kind: 'picture', name: 'Chart', alt: 'Costs as bars', takenAt: '2026-12-31T10:00:00.000Z', outdated: false, picture: { png: PNG, width: 800, height: 400, scale: 2 } };

/** The Shell and a provider. */
let read: ReturnType<typeof vi.fn<() => Promise<Content>>>;
let host: any;
function open(...elements: SlideElement[]) {
  const doc = createPresentation();
  doc.slides[0].elements = elements;
  ed.replaceDoc(doc);
  ed.readOnly = false;
  ed.dialog = null;
  ed.toasts = [];
  ed.select(elements.slice(0, 1).map((e) => e.id));
}
const request = () => ed.dialog?.data?.request as ContentRequest | undefined;
const shown = () => ed.elements.filter((e) => e.type === 'content') as ContentElement[];
const said = () => ed.toasts.at(-1)?.text;
beforeEach(() => {
  vi.stubGlobal('document', { activeElement: {}, body: null, querySelector: () => null });
  configureContents({ signal: new AbortController().signal, services: {}, content: { pick: vi.fn(async () => ({ reference: 'a-1', name: 'Costs', live: true })), open: vi.fn(async () => true) } } as any);
  host = contents.host;
  read = vi.fn(async () => answer());
  Object.assign(host, { providers: async () => [sheets], read });
});

it('keeps an element in a file that earlier releases refuse', () => {
  open(fixed(), live());
  const file = serialize(ed.doc);
  expect(JSON.parse(file).version).toBe(2);
  expect(deserialize(file).slides[0].elements).toEqual(ed.doc.slides[0].elements);
  open(createTextBox(0, 0, 10, 10, '"type":"content"'));
  expect(JSON.parse(serialize(ed.doc)).version).toBe(1);
  expect(() => deserialize(file.replace('"version":2', '"version":3'))).toThrow('newer version');
});

it('shows nothing of an element that breaks a rule, and keeps it', () => {
  const wrong: object[] = [{ provider: '../x' }, { reference: 'https://example.test/' }, { source: '' }, { major: 2 }, { interface: 'other' }, { alt: ' ' }, { takenAt: 'today' }, { title: null },
    { table: null }, { table: { columns: 1, rows: [[{ text: 5 }]] } }, { picture: { assetId: 'a', scale: 1 } }, { live: true }, { live: 'yes' }, { w: '5' }];
  for (const change of wrong) {
    const element = { ...fixed(), ...change } as any;
    const doc = createPresentation();
    doc.slides[0].elements = [element];
    const opened = deserialize(JSON.stringify({ format: FILE_MAGIC, version: 2, presentation: doc }));
    expect([opened.slides[0].elements[0], isUnknown(opened.slides[0].elements[0])], JSON.stringify(change)).toEqual([element, true]);
    expect(JSON.parse(serialize(opened)).version).toBe(2);
  }
  const later = { ...fixed(), shadow: { blur: 1 } } as any;
  open(later);
  expect([isContent(later), deserialize(serialize(ed.doc)).slides[0].elements[0]]).toEqual([true, later]);
});

it('inserts a fixed copy after the member has read who can see it', async () => {
  open();
  await insertFrom(sheets);
  expect(shown()).toEqual([]);
  const form = render(ContentForm, { props: { request: request()!, who: 'who', onclose() {} } }).body;
  expect(form).toMatch(/id="who"[^>]*aria-live="polite"[\s\S]*Everybody who can read this presentation sees this content and its name, also without access to the source\./);
  expect(form).toMatch(/aria-describedby="who"[^>]*>Insert</);
  request()!.submit({ live: false, alt: 'Mine' });
  expect(shown()).toMatchObject([{ ...origin, live: false, alt: 'Mine', title: 'Costs, A1:B2', table: table(), picture: null }]);
  expect(ed.selection).toEqual([shown()[0].id]);
  ed.undo();
  expect(shown()).toEqual([]);
});

it('stores a picture as a file of the presentation', async () => {
  open();
  read.mockResolvedValue(chart);
  await insertFrom(sheets);
  request()!.submit({ live: false, alt: 'Bars' });
  const [element] = shown();
  expect([element.w, element.h, element.picture!.scale]).toEqual([400, 216, 2]);
  expect(ed.doc.assets[element.picture!.assetId]).toMatchObject({ mime: 'image/png', data: 'data:image/png;base64,' + PNG, w: 800, h: 400 });
  expect(Object.keys(pruneAssets(ed.doc).assets)).toContain(element.picture!.assetId);
  const clip = JSON.parse(A.clipboardPayload()!);
  open();
  expect(A.paste(JSON.stringify(clip))).toBe(true);
  expect(ed.doc.assets[shown()[0].picture!.assetId].data).toBe('data:image/png;base64,' + PNG);
});

it('stores no value of the source in a live element', async () => {
  open();
  await insertFrom(sheets);
  request()!.submit({ live: true, alt: 'Our costs' });
  const { id, x, y, w, h, ...stored } = shown()[0];
  expect(stored).toEqual({ ...origin, rotation: 0, opacity: 1, live: true, alt: 'Our costs', title: null, takenAt: null, outdated: false, table: null, picture: null });
});

it('inserts nothing without a choice, an answer or room', async () => {
  open();
  host.pick = async () => null;
  await insertFrom(sheets);
  expect([request(), ed.toasts.length]).toEqual([undefined, 0]);
  host.pick = async () => { throw new Error('x'); };
  await insertFrom(sheets);
  expect([request(), said()]).toEqual([undefined, 'Sheets could not be opened. Try again.']);
  host.pick = async () => ({ reference: 'a-1', name: '', live: false });
  read.mockRejectedValueOnce(new Error('x'));
  await insertFrom(sheets);
  expect([request(), said()]).toEqual([undefined, 'Nothing was inserted. It could not be loaded.']);
  read.mockResolvedValueOnce({ ...answer(), table: { columns: 1, rows: Array.from({ length: 200 }, () => [{ text: 'x' }]) } } as Content);
  await insertFrom(sheets);
  expect([request(), said()]).toEqual([undefined, expect.stringContaining('too large to be read on a slide')]);
});

it('stops at 50 elements that a member adds, but not at what comes back', async () => {
  const many = (count: number, name: string) => Array.from({ length: count }, (_, i) => fixed(name + i));
  open(...many(50, 'a'));
  await insertFrom(sheets);
  request()!.submit({ live: false, alt: 'Costs' });
  A.duplicateSelection();
  A.duplicateSlides();
  const copied = A.clipboardPayload()!;
  A.paste(copied);
  expect([shown().length, ed.doc.slides.length, ed.toasts.length > 0]).toEqual([50, 1, true]);
  // Several members who add at the same time can go over the limit. A deletion there can be taken back.
  open(...many(70, 'a'));
  ed.exec('Delete', C.deleteElements(ed.ref, many(70, 'a').map((e) => e.id)));
  ed.undo();
  expect(shown()).toHaveLength(70);
  // Such a draft or version opens whole.
  expect(deserialize(serialize(ed.doc)).slides[0].elements).toHaveLength(70);
});

it('refreshes a copy as one change, and only after the member has agreed', async () => {
  open(fixed());
  read.mockResolvedValue(answer('6'));
  await refreshContent(shown()[0]);
  expect(shown()[0].table).toEqual(table('5'));
  expect([request()!.mode, request()!.alt]).toEqual(['refresh', 'Costs in May']);
  ed.exec('Move', C.moveElements(ed.ref, ['fixed'], 5, 0));
  request()!.submit({ live: false, alt: 'Costs in May' });
  expect(shown()[0]).toMatchObject({ x: 15, takenAt: '2026-12-31T10:00:00.000Z', table: table('6') });
  ed.undo();
  expect(shown()[0]).toMatchObject({ x: 15, table: table('5') });
  // Another member locks it while the dialog is open.
  ed.dialog = null;
  await refreshContent(shown()[0]);
  ed.exec('Lock', C.updateElements(ed.ref, ['fixed'], (e) => { e.locked = true; }));
  request()!.submit({ live: false, alt: 'x' });
  expect([shown()[0].table, said()]).toEqual([table('5'), 'Nothing was changed, because the content is locked now.']);
  ed.undo();
  ed.dialog = null;
  await refreshContent(shown()[0]);
  ed.exec('Delete', C.deleteElements(ed.ref, ['fixed']));
  request()!.submit({ live: false, alt: 'x' });
  expect([shown(), said()]).toEqual([[], 'Nothing was changed, because the content is no longer there.']);
});

it('makes live content fixed only as a new choice', async () => {
  open(live());
  await refreshContent(shown()[0]);
  expect([request(), shown()]).toEqual([undefined, [live()]]);
  await refreshContent(shown()[0], true);
  expect([request()!.mode, shown()]).toEqual(['fix', [live()]]);
  request()!.submit({ live: false, alt: 'Our costs' });
  expect(shown()[0]).toMatchObject({ live: false, title: 'Costs, A1:B2', table: table() });
});

it('gives readers only what changes nothing', () => {
  open(live());
  ed.readOnly = true;
  expect(contentItems(live()).filter((item) => !item.disabled).map((item) => item.label)).toEqual(['Refresh', 'Open in Sheets']);
  expect(contentItems(fixed()).filter((item) => !item.disabled).map((item) => item.label)).toEqual(['Open in Sheets']);
});

it('opens the source only when everything is saved', async () => {
  open(fixed());
  host.open = vi.fn(async () => true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  ed.saveState = 'error';
  await openSource(fixed());
  expect(host.open).not.toHaveBeenCalled();
  ed.saveState = 'saved';
});

it('draws texts of a provider as text, with header cells and a name', async () => {
  open();
  const draw = (el: ContentElement) => render(ContentBox, { props: { el, theme: ed.doc.theme, assets: ed.doc.assets, density: 1, flip: '' } }).body;
  const html = draw(fixed());
  expect(html).toContain('role="group" aria-label="Table from Sheets: Costs, A1:B2" aria-busy="false"');
  expect(html).toMatch(/<th scope="col" colspan="2"[^>]*>Costs &lt;b(>|&gt;)/);
  expect(html).toMatch(/<th scope="row"/);
  expect(html).toMatch(/<span>Sheets, as of [^<]*2026[^<]*: Costs, A1:B2<\/span>/);
  // The warning comes first, because a small object has no room for more.
  const small = draw({ ...fixed(), w: 60, h: 36 });
  expect(small.indexOf('Not all rows fit here.')).toBeGreaterThan(0);
  expect(small.indexOf('Not all rows fit here.')).toBeLessThan(small.indexOf('Sheets, as of'));
  expect(html).not.toContain('Not all rows');
  expect(html).not.toContain('<b>');
  read.mockResolvedValue(answer('Secret'));
  expect(draw(live())).toMatch(/aria-busy="true"[\s\S]*Live content from Sheets\. Loading…/);
  await vi.waitFor(() => expect(draw(live())).toContain('Secret'));
  read.mockRejectedValue(new Error('x'));
  await contents.refresh(live());
  expect(draw(live())).toContain('It could not be loaded.');
  expect(draw(live())).not.toMatch(/Secret|A1:B2/);
  Object.assign(host, { providers: async () => [] });
  await contents.find();
  expect(draw(fixed())).toContain('The source is not available.');
});

it('gives files of other programs an ordinary table or picture without the source', async () => {
  open(fixed(), live(), { ...live('chart'), reference: 'c-1' });
  read.mockImplementation((async (_: string, reference: string) => (reference === 'c-1' ? chart : answer('Live value'))) as any);
  expect(await liveContentReady('file')).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  const plain = plainPresentation(ed.doc);
  expect(plain.slides[0].elements.map((e) => [e.id, e.type])).toEqual([['fixed', 'table'], ['live', 'table'], ['chart', 'image']]);
  for (const [write, part] of [[exportPptx, 'ppt/slides/slide1.xml'], [exportOdp, 'content.xml']] as const) {
    const { data, issues } = await write(plain);
    const zip = await JSZip.loadAsync(data);
    const xml = await zip.file(part)!.async('string');
    expect(xml).toContain('Costs &lt;b');
    expect(xml).toContain('Live value');
    expect(xml).not.toMatch(/a-1|c-1|org\.example/);
    expect(Object.keys(zip.files).some((name) => name.endsWith('.png'))).toBe(true);
    expect(issues.some((issue) => issue.feature === 'Unknown objects')).toBe(false);
  }
  // Also when an export does not go through the editor, no element gets lost.
  const direct = await exportPptx(ed.doc);
  expect(await (await JSZip.loadAsync(direct.data)).file('ppt/slides/slide1.xml')!.async('string')).toContain('Our costs');
});

it('waits a limited time for live content, and the member can cancel or go on without it', async () => {
  vi.useFakeTimers();
  try {
    let arrive = (_: Content) => {};
    const begin = async (time: number) => {
      open(live(), { ...live('slow'), reference: 'slow' });
      contents.clear();
      read.mockImplementation((async (_: string, reference: string) => (reference === 'slow' ? new Promise<Content>((resolve) => { arrive = resolve; }) : answer())) as any);
      const result = { value: undefined as boolean | undefined };
      void liveContentReady('print').then((value) => { result.value = value; });
      await vi.advanceTimersByTimeAsync(time);
      return result;
    };
    // Short waits show nothing.
    let result = await begin(300);
    expect([result.value, ed.dialog]).toEqual([undefined, null]);
    arrive(answer());
    await vi.advanceTimersByTimeAsync(200);
    expect(result.value).toBe(true);
    // The member opens another dialog before this one is shown.
    result = await begin(300);
    ed.dialog = { kind: 'help' } as any;
    await vi.advanceTimersByTimeAsync(200);
    arrive(answer());
    expect([result.value, ed.dialog!.kind]).toEqual([false, 'help']);
    ed.dialog = null;
    // The member closes the dialog.
    result = await begin(1000);
    expect(ed.dialog).toMatchObject({ kind: 'contentWait', data: { what: 'print', all: 2, rest: 1, late: false } });
    ed.dialog = null;
    // The next print begins at once, and the first one stays canceled.
    const next = liveContentReady('print');
    await vi.advanceTimersByTimeAsync(200);
    expect(result.value).toBe(false);
    arrive(answer());
    await vi.advanceTimersByTimeAsync(200);
    expect(await next).toBe(true);
    // It arrives while the dialog is open.
    result = await begin(1000);
    arrive(answer());
    await vi.advanceTimersByTimeAsync(200);
    expect([result.value, ed.dialog]).toEqual([true, null]);
    // After the longest time nothing goes on by itself, also when everything has arrived.
    result = await begin(21_000);
    expect(ed.dialog!.data.late).toBe(true);
    arrive(answer());
    await vi.advanceTimersByTimeAsync(5000);
    expect([result.value, ed.dialog!.data.rest]).toEqual([undefined, 0]);
    ed.dialog = null;
    await vi.advanceTimersByTimeAsync(200);
    expect(result.value).toBe(false);
    // Without the rest, the place says so until the print is done, also when the answer comes in between.
    result = await begin(1000);
    ed.dialog!.data.goOn = true;
    await vi.advanceTimersByTimeAsync(200);
    expect([result.value, ed.dialog]).toEqual([true, null]);
    arrive(answer('Late'));
    await vi.advanceTimersByTimeAsync(200);
    expect(JSON.stringify(plainPresentation(ed.doc).slides[0])).toMatch(/It could not be loaded/);
    contents.leave();
    expect(JSON.stringify(plainPresentation(ed.doc).slides[0])).toContain('Late');
    // Another presentation is open now.
    result = await begin(1000);
    open();
    await vi.advanceTimersByTimeAsync(200);
    expect(result.value).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('finds a size at which a table can be read', () => {
  const spans = { columns: 3, rows: [[{ text: 'a', rowspan: 2 }, { text: 'b', colspan: 2 }], [{ text: 'c' }, { text: 'd' }]] };
  expect(placedCells(spans).map(({ cell, row, column }) => cell.text + row + column)).toEqual(['a00', 'b01', 'c11', 'd12']);
  const small = fitTable(table(), 300, 100), large = fitTable(table(), 600, 200);
  expect(large.font).toBeGreaterThan(small.font);
  expect([small, large].map((fit) => [fit.whole, Math.round(fit.columns.reduce((a, b) => a + b, 0))])).toEqual([[true, 300], [true, 600]]);
  expect(fitTable({ columns: 1, rows: Array.from({ length: 100 }, () => [{ text: 'x' }]) }, 300, 100)).toMatchObject({ font: 6, whole: false });
  const slide = { w: 960, h: 540 };
  expect(newSize({ table: table() }, slide, '')!.w).toBeLessThan(200);
  // The line with the source and the time has its place in a new element.
  expect(newSize({ table: table() }, slide, 'x'.repeat(50))!.w).toBe(300);
  expect(newSize({ table: table() }, slide, 'x'.repeat(300))!.w).toBe(420);
});
