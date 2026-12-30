import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import * as C from '../src/model/commands';
import { History, execute } from '../src/model/history';
import { createImage, createLine, createPresentation, createShape, createTable, createTextBox } from '../src/model/defaults';
import { deserialize, FILE_MAGIC, incomplete, normalize, pruneAssets, serialize } from '../src/model/serialize';
import { applyRunStyle } from '../src/model/text';
import { buildSteps, hiddenAfter } from '../src/model/animation';
import { exportPptx } from '../src/io/pptx/export';
import { exportOdp } from '../src/io/odp/export';
import type { Presentation } from '../src/model/types';

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2xsAAAAASUVORK5CYII=';

/** An object of a later release. It has no size, refers to another object and holds an address and markup. */
const clip = {
  id: 'clip', type: 'video', x: 40, y: 50, groupId: 'pair', placeholder: 'body', source: { assetId: 'movie', cues: [{ at: 1, target: 'box' }] },
  poster: 'https://example.test/poster.png', caption: '<img src=x onerror=alert(1)>',
};

/** A deck as a later release could write it: the same file version, with things that this release does not know. */
function later(): any {
  const doc: any = copy(createPresentation());
  const box: any = { ...createTextBox(10, 20, 300, 60, 'Hello world'), id: 'box', groupId: 'pair', shadow: { blur: 4 } };
  box.text.columns = 2;
  box.text.paragraphs[0].hanging = 3;
  box.text.paragraphs[0].runs[0].spacing = 1.5;
  const table: any = { ...createTable(10, 200, 2, 2), id: 'grid', banded: true };
  table.rows[0].header = true;
  table.rows[0].cells[0].span = 2;
  const arrow: any = { ...createLine(0, 0, 40, 50), id: 'arrow', connector: { kind: 'straight', start: { elementId: 'box', site: 0 }, end: { elementId: 'clip', site: 0 } } };
  doc.slides = [{
    ...doc.slides[0], id: 'one', elements: [box, clip, table, arrow], audio: { assetId: 'song' }, transition: { type: 'none', duration: 500, sound: 'click' },
    animations: [{ id: 'a1', elementId: 'clip', effect: 'fade', trigger: 'click', duration: 100, delay: 0, repeat: 2 }],
  }];
  doc.layouts[0].elements.push({ ...clip, id: 'layout-clip' });
  doc.layouts[0].footer = 'Later';
  doc.masters[0].elements.push({ ...clip, id: 'master-clip' });
  doc.assets = {
    movie: { id: 'movie', mime: 'video/webm', data: 'data:video/webm;codecs=vp9,opus;base64,AAAA', codec: 'later' },
    song: { id: 'song', mime: 'audio/ogg', data: 'data:audio/ogg;base64,AAAA' },
    picture: { id: 'picture', mime: 'image/png', data: PNG, w: 1, h: 1, licence: 'later' },
  };
  doc.slides[0].background = { color: '#ffffff', image: 'picture', blur: 2 };
  doc.sections = [{ name: 'Start', slideIds: ['one'] }];
  doc.size.unit = 'px';
  doc.guides.locked = true;
  doc.meta.author = 'Later';
  return doc;
}
const file = (doc: any, version = 1) => JSON.stringify({ format: FILE_MAGIC, version, presentation: doc });
const open = (doc: any = later()) => deserialize(file(doc));
const on = { kind: 'slide' as const, id: 'one' };
const stored = (doc: Presentation, id = 'clip') => doc.slides[0].elements.find((e) => e.id === id);

describe('content of a later release', () => {
  it('survives a native file unchanged', () => {
    const doc = later();
    expect(open(doc)).toEqual(doc);
    expect(JSON.parse(serialize(open(doc))).presentation).toEqual(doc);
  });

  it('survives changes of its slide, and undo and redo', () => {
    let doc = open();
    const before = copy(doc);
    const history = new History();
    const steps: C.Recipe[] = [
      C.addElements(on, [{ ...createShape('rect', 0, 0, 10, 10), id: 'new' }]), C.deleteElements(on, ['new', 'grid']), C.setNotes('one', 'Changed'),
      C.setSlideProps(['one'], { hidden: true }), C.reorder(on, ['box'], 'front'), C.moveElements(on, ['box'], 5, 5), C.setSlideSize(1280, 720),
      C.styleText(on, ['box'], { bold: true }), C.applyLayout(['one'], doc.layouts[2].id), C.setGuides([1], [2]),
      C.setBackground(on, null),
    ];
    for (const step of steps) {
      const result = execute(doc, step);
      history.record('Change', result);
      doc = result.doc;
    }
    expect(stored(doc)).toEqual(clip);
    expect(doc.slides[0]).toMatchObject({ audio: { assetId: 'song' }, animations: before.slides[0].animations });
    const box: any = stored(doc, 'box');
    expect([box.shadow, box.text.columns, box.text.paragraphs[0].hanging, box.text.paragraphs[0].runs[0]])
      .toMatchObject([{ blur: 4 }, 2, 3, { spacing: 1.5, bold: true }]);
    expect([(doc as any).sections, (doc.size as any).unit, (doc.guides as any).locked]).toEqual([later().sections, 'px', true]);
    while (history.canUndo()) doc = history.undo(doc)!.doc;
    expect(doc).toEqual(before);
    while (history.canRedo()) doc = history.redo(doc)!.doc;
    expect(stored(doc)).toEqual(clip);
  });

  it('keeps unknown fields of the text whose style changes only in part', () => {
    const body: any = (stored(open(), 'box') as any).text;
    const runs: any[] = applyRunStyle(body, { start: { p: 0, o: 0 }, end: { p: 0, o: 5 } }, { italic: true }).paragraphs[0].runs;
    expect(runs.map((run) => [run.text, run.italic, run.spacing])).toEqual([['Hello', true, 1.5], [' world', undefined, 1.5]]);
  });

  it('is copied with its slide, with the objects that it refers to', () => {
    const doc = open();
    for (const recipe of [C.duplicateSlides(['one'], ['copy']), C.insertSlides(copy(doc.slides), 1, ['copy'])]) {
      const next = execute(doc, recipe).doc;
      expect(next.slides[1]).toEqual({ ...next.slides[0], id: 'copy' });
      expect(next.slides[1].elements[1]).toEqual(clip);
    }
  });

  it('is not selected, moved, grouped or used for a new slide', () => {
    const doc = open();
    expect(C.expandGroups(doc.slides[0].elements, ['box', 'clip'])).toEqual(['box']);
    const next = execute(doc, C.addSlide(doc.layouts[0].id, null, 'two')).doc;
    expect(next.slides[1].elements.some((e) => (e.type as string) === 'video')).toBe(false);
    // The line stays where it is attached to an object whose place is not known.
    const moved = execute(doc, C.moveElements(on, ['box'], 10, 0)).doc;
    expect(stored(moved, 'arrow')).toMatchObject({ connector: { end: { elementId: 'clip' } }, x: expect.any(Number), w: expect.any(Number) });
    expect(Number.isFinite(stored(moved, 'arrow')!.w)).toBe(true);
  });

  it('keeps files that only unknown content uses, and drops those that nothing uses', () => {
    const doc = later();
    doc.assets.unused = { ...doc.assets.picture, id: 'unused' };
    expect(Object.keys(pruneAssets(open(doc)).assets).sort()).toEqual(['movie', 'picture', 'song']);
  });

  it('does not hide or stop an object with an effect that is not known', () => {
    const slide: any = { elements: [{ id: 'box' }], animations: [{ id: 'a', elementId: 'box', effect: 'morph', trigger: 'click', duration: 1, delay: 0 }] };
    expect(buildSteps(slide).steps).toHaveLength(1);
    expect([hiddenAfter(slide, 0).size, hiddenAfter(slide, 1).size]).toEqual([0, 0]);
  });

  it('is left out of PPTX and ODP, which the report says', async () => {
    const doc = open();
    const slide = expect.objectContaining({ severity: 'loss', feature: 'Unknown objects', slide: 1 });
    for (const [write, part] of [[exportPptx, 'ppt/slides/slide1.xml'], [exportOdp, 'content.xml']] as const) {
      const { data, issues } = await write(doc);
      expect(issues).toContainEqual(slide);
      expect(issues.filter((issue) => issue.feature === 'Unknown objects')).toHaveLength(2);
      const zip = await JSZip.loadAsync(data);
      const xml = await zip.file(part)!.async('string');
      expect(xml).toContain('Hello world');
      expect(xml).not.toMatch(/undefined|NaN|poster|onerror/);
      expect(Object.keys(zip.files).some((name) => /mp4|ogg/.test(name))).toBe(false);
    }
    const known = await exportPptx(createPresentation());
    expect(known.issues.some((issue) => issue.feature === 'Unknown objects')).toBe(false);
  });
});

describe('known objects with settings of a later release', () => {
  it('are exported with defaults, which the report says', async () => {
    const doc = later();
    doc.assets.drawing = { id: 'drawing', mime: 'image/svg+xml', data: 'data:image/svg+xml;base64,PHN2Zy8+' };
    const shape: any = { ...createShape('rect', 0, 0, 10, 10), id: 'cloud', shape: 'cloud', placeholder: 'media' };
    shape.stroke = { color: '#000000', width: 1, dash: 'wave' };
    shape.text.vAlign = 'baseline';
    shape.text.paragraphs[0].align = 'start';
    const line: any = { ...createLine(0, 0, 9, 9), id: 'line', startArrow: 'star', endArrow: 'triangle' };
    doc.slides[0].elements = [shape, line, { ...createImage('drawing', 0, 0, 10, 10), id: 'vector' }];
    doc.slides[0].background = { color: '#ffffff', image: 'drawing' };
    doc.slides[0].transition.type = 'morph';
    const read = open(doc);
    const before = copy(read);
    for (const [write, part] of [[exportPptx, 'ppt/slides/slide1.xml'], [exportOdp, 'content.xml']] as const) {
      const { data, issues } = await write(read);
      expect(issues).toContainEqual(expect.objectContaining({ severity: 'loss', feature: 'Unknown formatting', slide: 1,
        detail: expect.stringContaining('transition, placeholder, shape, vertical alignment, text alignment, line dash, arrow.') }));
      expect(issues).toContainEqual(expect.objectContaining({ severity: 'loss', feature: 'Image format', slide: 1, detail: expect.stringContaining('2 picture(s)') }));
      const xml = await (await JSZip.loadAsync(data)).file(part)!.async('string');
      expect(xml).not.toMatch(/undefined|cloud|wave|morph/);
    }
    expect(read).toEqual(before);
    const { issues } = await exportPptx(createPresentation());
    expect(issues.some((issue) => /Unknown|Image/.test(issue.feature))).toBe(false);
  });
});

describe('files that this release cannot read safely', () => {
  it('refuses a newer version', () => {
    expect(() => deserialize(file(later(), 3))).toThrow('newer version');
    expect(() => deserialize(file({ ...later(), schema: 2 }))).toThrow('newer version');
    expect(() => deserialize(JSON.stringify({ ...JSON.parse(file(later())), encryption: {} }))).toThrow('newer version');
  });

  it('refuses objects that could not be kept', () => {
    const add = (...elements: unknown[]) => () => { const doc = later(); doc.slides[0].elements.push(...elements); return open(doc); };
    for (const element of [null, { type: 'video' }, { id: 'x' }, { id: 7, type: 'video' }, { id: 'x', type: {} }, { ...clip, id: 'box' }, { ...clip, id: 'a b' }, { ...clip, id: 'x'.repeat(101) },
      { ...createShape('rect', 0, 0, 1, 1), id: 'a.b' }, { ...createShape('rect', 0, 0, 1, 1), id: 'grid' }]) {
      expect(add(element), JSON.stringify(element)).toThrow('could not be read');
    }
  });

  it('refuses embedded files that could not be kept, and ids that the service refuses', () => {
    const asset = (value: any, id = 'movie') => () => { const doc = later(); doc.assets[id] = value; return open(doc); };
    const video = (data: any) => ({ id: 'movie', mime: 'video/webm', data });
    for (const data of ['data:video/webm;codecs="vp9, opus";x;base64,AAA=', 'data:video/webm;base64,', 'data:;base64,AA==']) {
      expect(asset(video(data))().assets.movie, data).toEqual(video(data));
    }
    const large = 'data:video/webm;base64,' + 'A'.repeat(24 * 1024 * 1024);
    expect(asset(video(large.slice(0, -24)))().assets.movie.data).toHaveLength(24 * 1024 * 1024 - 1);
    for (const data of [undefined, '', 7, 'data:video/webm,x', 'data:video/webm;base64,AAA', 'data:video/webm;base64,AB==', 'data:image/png;base64,?', 'blob:x', large]) {
      expect(asset(video(data)), String(data).slice(0, 40)).toThrow('could not be read');
    }
    for (const value of [null, { id: 'movie', data: 'data:video/webm;base64,AAAA' }, { ...video('data:video/webm;base64,AAAA'), mime: 'image/png' }]) {
      expect(asset(value)).toThrow('could not be read');
    }
    expect(asset(video('data:video/webm;base64,AAAA'), 'a b')).toThrow('could not be read');
    for (const list of ['slides', 'layouts', 'masters']) {
      const doc = later();
      doc[list].push({ ...doc[list][0] });
      expect(() => open(doc), list).toThrow('could not be read');
      doc[list].at(-1).id = 'a b';
      expect(() => open(doc), list).toThrow('could not be read');
    }
    // A stored presentation opens for viewing only.
    expect([incomplete(normalize(later())), incomplete(normalize({ ...later(), assets: { movie: video('') } }))]).toEqual([false, true]);
  });

  it('limits the depth and the number of unknown content', () => {
    const nested = (depth: number) => { let value: any = 1; while (depth--) value = [value]; return value; };
    const doc = later();
    doc.slides[0].elements[1] = { ...clip, tree: nested(95) };
    expect(stored(open(doc))).toEqual(doc.slides[0].elements[1]);
    // Presentation, slides, slide, elements and object are five of the 100 levels.
    doc.slides[0].elements[1].tree = nested(96);
    expect(() => open(doc)).toThrow('nested too deeply');
    for (const place of [(d: any) => (d.slides[0].elements[1] = { ...clip, tree: nested(200) }), (d: any) => (d.sections = nested(50_000))]) {
      const deep = later();
      place(deep);
      const json = deep.sections.length === 1 && Array.isArray(deep.sections[0])
        ? file({ ...deep, sections: 0 }).replace('"sections":0', '"sections":' + '['.repeat(50_000) + ']'.repeat(50_000)) : file(deep);
      expect(() => deserialize(json)).toThrow('nested too deeply');
    }
    const many = later();
    many.slides[0].elements = Array.from({ length: 1001 }, (_, i) => ({ id: 'v' + i, type: 'video' }));
    expect(() => open(many)).toThrow('too many');
    expect(() => deserialize(file(later()).replace('"banded"', '"__proto__"'))).toThrow('could not be read');
  });

  it('does not keep an asset that would be fetched, and never treats another embedded file as an image', async () => {
    const doc = later();
    doc.assets.remote = { id: 'remote', mime: 'video/mp4', data: 'https://example.test/movie.mp4' };
    doc.slides[0].elements.push({ ...createImage('movie', 0, 0, 10, 10), id: 'fake' });
    const read = open(doc);
    expect(read.assets.remote).toBeUndefined();
    const zip = await JSZip.loadAsync((await exportOdp(read)).data);
    expect(Object.keys(zip.files).some((name) => /mp4/.test(name) || /img2/.test(name))).toBe(false);
  });
});
