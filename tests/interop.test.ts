/**
 * Round-trip tests: model -> PPTX/ODP -> model, plus structural checks on the
 * written packages (well-formed XML, every relationship target present,
 * every part declared in [Content_Types].xml / manifest).
 */
import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { exportPptx } from '../src/io/pptx/export';
import { importPptx } from '../src/io/pptx/import';
import { exportOdp } from '../src/io/odp/export';
import { importOdp } from '../src/io/odp/import';
import { createImage, createPresentation } from '../src/model/defaults';
import { arrangementDeck, businessDeck, chartsDeck, imageDeck, mastersDeck } from '../src/samples';
import { plainText } from '../src/model/text';
import type { Presentation, ShapeElement, SlideElement } from '../src/model/types';
import { DOMParser } from '@xmldom/xmldom';

const texts = (els: SlideElement[]) =>
  els.flatMap((e) => (e.type === 'shape' ? [plainText(e.text)] : e.type === 'table' ? e.rows.flatMap((r) => r.cells.map((c) => plainText(c.text))) : [])).filter(Boolean);

function wellFormed(xml: string, name: string) {
  const errors: string[] = [];
  new DOMParser({ onError: (level: string, msg: string) => { if (level !== 'warning') errors.push(`${name}: ${msg}`); } } as any).parseFromString(xml, 'application/xml');
  expect(errors).toEqual([]);
}

async function checkPptxPackage(data: Uint8Array) {
  const zip = await JSZip.loadAsync(data);
  const ct = await zip.file('[Content_Types].xml')!.async('string');
  for (const name of Object.keys(zip.files)) {
    if (zip.files[name].dir) continue;
    if (name.endsWith('.xml') || name.endsWith('.rels')) wellFormed(await zip.file(name)!.async('string'), name);
    if (name.endsWith('.xml') && !name.startsWith('[')) expect(ct.includes(`PartName="/${name}"`) || ct.includes('Extension="xml"'), name).toBe(true);
    if (name.endsWith('.rels')) {
      const rels = await zip.file(name)!.async('string');
      const base = name.replace('_rels/', '').replace(/\.rels$/, '');
      const dir = base.split('/').slice(0, -1);
      for (const m of rels.matchAll(/Target="([^"]+)"(?! TargetMode)/g)) {
        if (/TargetMode="External"/.test(rels.slice(m.index!, m.index! + m[0].length + 30))) continue;
        const parts = [...dir];
        for (const seg of m[1].split('/')) seg === '..' ? parts.pop() : parts.push(seg);
        const target = m[1].startsWith('/') ? m[1].slice(1) : parts.join('/');
        if (/^https?:|^mailto:/.test(m[1])) continue;
        expect(zip.file(target), `${name} -> ${target}`).not.toBeNull();
      }
    }
  }
  // Ids in sldIdLst must be unique and >= 256
  const pres = await zip.file('ppt/presentation.xml')!.async('string');
  const ids = [...pres.matchAll(/<p:sldId id="(\d+)"/g)].map((m) => Number(m[1]));
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids.every((i) => i >= 256)).toBe(true);
  // shape ids unique per slide
  for (const name of Object.keys(zip.files).filter((n) => /slides\/slide\d+\.xml$/.test(n))) {
    const xml = await zip.file(name)!.async('string');
    const sids = [...xml.matchAll(/<p:cNvPr id="(\d+)"/g)].map((m) => m[1]);
    expect(new Set(sids).size, name).toBe(sids.length);
  }
}

function compareDocs(a: Presentation, b: Presentation, opts: { charts: boolean }) {
  expect(b.slides.length).toBe(a.slides.length);
  expect(b.size.w).toBeCloseTo(a.size.w, 0);
  expect(b.size.h).toBeCloseTo(a.size.h, 0);
  a.slides.forEach((s, i) => {
    const t = b.slides[i];
    expect(t.hidden, `slide ${i + 1} hidden`).toBe(s.hidden);
    expect(t.notes.trim(), `slide ${i + 1} notes`).toBe(s.notes.trim());
    const nonEmpty = (els: SlideElement[]) => els.filter((e) => !(e.placeholder && e.type === 'shape' && !plainText(e.text)));
    const srcEls = nonEmpty(s.elements).filter((e) => opts.charts || e.type !== 'chart');
    const dstEls = nonEmpty(t.elements);
    if (opts.charts) expect(texts(dstEls).sort(), `slide ${i + 1} text`).toEqual(texts(srcEls).sort());
    else for (const t of texts(srcEls)) expect(texts(dstEls), `slide ${i + 1} text`).toContain(t);
    expect(t.transition.type === 'none', `slide ${i + 1} transition`).toBe(s.transition.type === 'none');
    for (const e of srcEls) {
      if (e.type === 'chart' && !opts.charts) continue;
      const found = dstEls.find((x) => x.type === e.type && Math.abs(x.x - e.x) < 1 && Math.abs(x.y - e.y) < 1);
      expect(found, `slide ${i + 1}: ${e.type} at ${e.x},${e.y}`).toBeTruthy();
      const m = found!;
      expect(m!.w).toBeCloseTo(e.w, 0);
      expect(m!.h).toBeCloseTo(e.h, 0);
      expect(m!.rotation).toBeCloseTo(e.rotation, 1);
      if (e.type === 'shape' && m!.type === 'shape') {
        expect(m.shape).toBe(e.shape);
        const r0 = e.text.paragraphs.flatMap((p) => p.runs).find((r) => r.text);
        const r1 = (m as ShapeElement).text.paragraphs.flatMap((p) => p.runs).find((r) => r.text);
        if (r0 && r1) {
          expect(!!r1.bold).toBe(!!(r0.bold ?? e.text.defaults.bold));
          expect(r1.size ?? m.text.defaults.size).toBeCloseTo(r0.size ?? e.text.defaults.size ?? 18, 0);
        }
        expect(e.text.paragraphs.map((p) => p.list ?? null)).toEqual(m.text.paragraphs.map((p) => p.list ?? null));
      }
      if (e.type === 'image' && m!.type === 'image') {
        expect(m.crop.l).toBeCloseTo(e.crop.l, 2);
        expect(m.crop.b).toBeCloseTo(e.crop.b, 2);
      }
      if (e.type === 'line' && m!.type === 'line') {
        expect(m.endArrow).toBe(e.endArrow);
        expect(!!m.connector).toBe(!!e.connector);
        if (e.connector?.start) expect(m.connector?.start?.site).toBe(e.connector.start.site);
      }
      if (e.type === 'chart' && m!.type === 'chart') {
        expect(m.chartType).toBe(e.chartType);
        expect(m.categories).toEqual(e.categories);
        expect(m.series.map((x) => x.values)).toEqual(e.series.map((x) => x.values));
        expect(m.series.map((x) => x.name)).toEqual(e.series.map((x) => x.name));
      }
      if (e.type === 'table' && m!.type === 'table') {
        expect(m.rows.length).toBe(e.rows.length);
        expect(m.colWidths.length).toBe(e.colWidths.length);
      }
    }
    // group membership survives
    const groupsIn = new Set(srcEls.filter((e) => e.groupId).map((e) => e.groupId)).size;
    const groupsOut = new Set(dstEls.filter((e) => e.groupId).map((e) => e.groupId)).size;
    if (opts.charts) expect(groupsOut, `slide ${i + 1} groups`).toBe(groupsIn);
  });
}

const decks = { business: businessDeck, charts: chartsDeck, images: imageDeck, arrangement: arrangementDeck, masters: mastersDeck };

describe('PPTX round trip', () => {
  for (const [name, make] of Object.entries(decks)) {
    it(`${name} deck survives export → import`, async () => {
      const doc = make();
      const { data, issues } = await exportPptx(doc);
      await checkPptxPackage(data);
      const back = await importPptx(data, `${name}.pptx`);
      compareDocs(doc, back.doc, { charts: true });
      expect(back.doc.theme.colors.accent1).toBe(doc.theme.colors.accent1);
      expect(back.doc.theme.fonts).toEqual(doc.theme.fonts);
      // layouts and master decorations survive
      expect(back.doc.layouts.map((l) => l.name)).toEqual(doc.layouts.map((l) => l.name));
      expect(back.doc.masters[0].elements.length).toBe(doc.masters[0].elements.length);
      if (doc.slides.some((s) => s.animations.length)) expect(issues.some((i) => i.feature === 'Animations')).toBe(true);
    });
  }

  it('keeps rich text runs, links and paragraph formatting', async () => {
    const doc = businessDeck();
    const { data } = await exportPptx(doc);
    const back = (await importPptx(data)).doc;
    const body = back.slides[1].elements.find((e) => e.type === 'shape' && plainText(e.text).includes('Revenue')) as ShapeElement;
    const runs = body.text.paragraphs[0].runs;
    expect(runs.map((r) => r.text).join('')).toBe('Revenue grew 18% year over year.');
    expect(runs.find((r) => r.text === '18%')?.bold).toBe(true);
    expect(body.text.paragraphs[3].level).toBe(1);
    const link = body.text.paragraphs[5].runs.find((r) => r.link);
    expect(link?.link).toBe('https://example.org/report');
    expect(body.text.autofit).toBe('shrink');
  });
});

describe('ODP round trip', () => {
  for (const [name, make] of Object.entries(decks)) {
    it(`${name} deck survives export → import`, async () => {
      const doc = make();
      const { data } = await exportOdp(doc);
      const zip = await JSZip.loadAsync(data);
      expect(Object.keys(zip.files)[0]).toBe('mimetype');
      for (const f of ['content.xml', 'styles.xml', 'meta.xml', 'META-INF/manifest.xml']) wellFormed(await zip.file(f)!.async('string'), f);
      const back = await importOdp(data, `${name}.odp`);
      compareDocs(doc, back.doc, { charts: true });
    });
  }
});

it('takes the opacity of an ODP shape from the shape, not from the text style that LibreOffice writes', async () => {
  const urn = 'urn:oasis:names:tc:opendocument:xmlns:';
  const namespaces = `xmlns:office="${urn}office:1.0" xmlns:style="${urn}style:1.0" xmlns:draw="${urn}drawing:1.0" xmlns:svg="${urn}svg-compatible:1.0"
    xmlns:fo="${urn}xsl-fo-compatible:1.0" xmlns:text="${urn}text:1.0" xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0"`;
  const box = (style: string) => `<draw:frame ${style} svg:x="1cm" svg:y="1cm" svg:width="5cm" svg:height="1cm"><draw:text-box><text:p>${style}</text:p></draw:text-box></draw:frame>`;
  const zip = new JSZip();
  // The styles as LibreOffice 26.8 writes them: "0%" stands for the automatic colour of the text.
  zip.file('styles.xml', `<office:document-styles ${namespaces}><office:styles>
    <style:default-style style:family="graphic"><style:text-properties style:use-window-font-color="true" loext:opacity="0%"/></style:default-style>
    <style:style style:name="standard" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#729fcf"/><style:text-properties
      style:use-window-font-color="true" loext:opacity="0%" fo:font-size="18pt"/></style:style></office:styles></office:document-styles>`);
  zip.file('content.xml', `<office:document-content ${namespaces}><office:automatic-styles>
    <style:style style:name="gr1" style:family="graphic" style:parent-style-name="standard"><style:graphic-properties loext:decorative="false"/></style:style>
    <style:style style:name="gr2" style:family="graphic" style:parent-style-name="standard"><style:graphic-properties draw:opacity="50%"/><style:text-properties
      fo:color="#00aa00" loext:opacity="100%"/></style:style></office:automatic-styles><office:body><office:presentation><draw:page draw:name="One">
    ${box('')}${box('draw:style-name="gr1"')}${box('draw:style-name="gr2"')}<draw:custom-shape draw:style-name="gr1" svg:width="5cm" svg:height="1cm"><text:p>shape</text:p></draw:custom-shape>
    <draw:custom-shape draw:style-name="gr2" svg:width="5cm" svg:height="1cm"><text:p>shape</text:p></draw:custom-shape>
    </draw:page></office:presentation></office:body></office:document-content>`);
  const { doc } = await importOdp(await zip.generateAsync({ type: 'uint8array' }));
  expect(doc.slides[0].elements.map((element) => element.opacity)).toEqual([1, 1, 0.5, 1, 0.5]);
});

it('keeps PPTX layouts attached to their own masters', async () => {
  const doc = mastersDeck();
  const second = structuredClone(doc.masters[0]);
  second.id = 'alternate-master';
  second.name = 'Technical master';
  second.background = { color: '#182436' };
  doc.masters.push(second);
  const layout = doc.layouts.at(-1)!;
  layout.masterId = second.id;
  const { data } = await exportPptx(doc);
  await checkPptxPackage(data);
  const { doc: restored } = await importPptx(data);
  const importedLayout = restored.layouts.find((item) => item.name === layout.name)!;
  expect(restored.masters.find((item) => item.id === importedLayout.masterId)).toMatchObject({
    name: 'Technical master', background: { color: '#182436' },
  });
});

it.each([['PPTX', exportPptx, importPptx, 'ppt/media/image1.png'], ['ODP', exportOdp, importOdp, 'Pictures/img1.png']] as const)(
  'leaves out image files without content of a %s file and reports them', async (_, write, read, path) => {
    const doc = createPresentation();
    const data = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2xsAAAAASUVORK5CYII=';
    for (const id of ['empty', 'whole']) doc.assets[id] = { id, mime: 'image/png', data, w: 1, h: 1 };
    doc.slides[0].background = { color: '#ffffff', image: 'empty' };
    doc.slides[0].elements = [createImage('empty', 0, 0, 10, 10), createImage('whole', 20, 0, 10, 10)];
    const zip = await JSZip.loadAsync((await write(doc)).data);
    expect((await zip.file(path)!.async('uint8array')).length).toBeGreaterThan(0);
    const whole = await read(await zip.generateAsync({ type: 'uint8array' }));
    expect([whole.doc.slides[0].elements.length, !!whole.doc.slides[0].background?.image, whole.issues.some((issue) => issue.feature === 'Empty image')])
      .toEqual([2, true, false]);

    zip.file(path, new Uint8Array());
    const { doc: imported, issues } = await read(await zip.generateAsync({ type: 'uint8array' }));
    expect(Object.values(imported.assets).map((asset) => asset.data)).toEqual([data]);
    expect(imported.slides[0].elements).toMatchObject([{ type: 'image', assetId: Object.keys(imported.assets)[0] }]);
    expect(imported.slides[0].background?.image).toBeUndefined();
    const reported = { severity: 'loss', feature: 'Empty image', detail: `${path.split('/').pop()} has no content and was left out.`, slide: 1, count: 2 };
    expect(issues.filter((issue) => issue.feature === 'Empty image')).toEqual([reported]);
  });

it.each([['PPTX', exportPptx, importPptx, 'ppt/media/image1.png'], ['ODP', exportOdp, importOdp, 'Pictures/img1.png']] as const)(
  'takes the type of a picture in a %s file from its first bytes, not from its name', async (_, write, read, path) => {
    const doc = createPresentation();
    doc.assets.a = { id: 'a', mime: 'image/png', data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2xsAAAAASUVORK5CYII=', w: 1, h: 1 };
    doc.slides[0].elements = [createImage('a', 0, 0, 10, 10), createImage('a', 20, 0, 10, 10)];
    const file = (await write(doc)).data;
    const load = async (content: string) => {
      const zip = await JSZip.loadAsync(file);
      zip.file(path, Uint8Array.from(content, (c) => c.charCodeAt(0)));
      return read(await zip.generateAsync({ type: 'uint8array' }));
    };
    const jpeg = '\xff\xd8\xff\xc0\0\x0b\x08\0\x05\0\x07\x01\x01\x11\0\xff\xd9';
    for (const [content, mime] of [[jpeg, 'image/jpeg'], ['GIF89a\x07\0\x05\0', 'image/gif'], ['RIFF\0\0\0\0WEBPVP8 ', 'image/webp'],
      ['BM\0\0', 'image/bmp'], ['\0\0\0\x1cftypavif', 'image/png'], ['\0\0\0\x1cftypavis', 'image/png'], ['\0\0\x01\0\x01\0', 'image/png'],
      ['<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>', 'image/svg+xml']]) {
      const { doc: imported, issues } = await load(content);
      const [asset] = Object.values(imported.assets);
      expect([asset.mime, asset.data]).toEqual([mime, `data:${mime};base64,${btoa(content)}`]);
      if (mime === 'image/jpeg') expect([asset.w, asset.h]).toEqual([7, 5]);
      // An SVG stays in the presentation, but is not shown.
      expect(issues.filter((issue) => issue.feature === 'Image format')).toEqual(mime !== 'image/svg+xml' ? []
        : [{ severity: 'loss', feature: 'Image format', detail: `${path.split('/').pop()} (${mime}) is kept, but cannot be shown.`, slide: 1, count: 2 }]);
    }
    for (const [content, type] of [['II*\0\x08\0', 'image/tiff'], ['\x01\0\0\0' + '\0'.repeat(36) + ' EMF', 'image/x-emf'], ['not a picture', 'unknown format']]) {
      const { doc: imported, issues } = await load(content);
      expect([imported.assets, imported.slides[0].elements]).toEqual([{}, []]);
      expect(issues).toContainEqual(expect.objectContaining({ severity: 'loss', feature: 'Image format', slide: 1,
        detail: `${path.split('/').pop()} (${type}) cannot be shown in a browser and was left out.` }));
    }
  });

it('embeds a chart workbook with labels as text and linked series values', async () => {
  const doc = chartsDeck();
  const chart = doc.slides.flatMap(slide => slide.elements).find(element => element.type === 'chart')!;
  chart.categories[0] = '=literal category';
  const outer = await JSZip.loadAsync((await exportPptx(doc)).data);
  const workbook = await JSZip.loadAsync(await outer.file('ppt/embeddings/chart1.xlsx')!.async('uint8array'));
  const sheet = await workbook.file('xl/worksheets/sheet1.xml')!.async('string');
  const part = await outer.file('ppt/charts/chart1.xml')!.async('string');
  expect(sheet).toContain('<c r="A2" t="inlineStr"><is><t xml:space="preserve">=literal category</t>');
  expect(sheet).not.toContain('<f>');
  expect(sheet).toContain(`<c r="B2"><v>${chart.series[0].values[0]}</v></c>`);
  expect(part).toContain('<c:externalData r:id="rId1"><c:autoUpdate val="0"/>');
});

it('preserves an on-click PPTX appearance but reports unsupported timing', async () => {
  const doc = businessDeck();
  const slide = doc.slides[0];
  const elementId = slide.elements[0].id;
  slide.animations = [
    { id: 'first', elementId, effect: 'appear', trigger: 'click', duration: 1, delay: 0 },
    { id: 'second', elementId, effect: 'spin', trigger: 'after', duration: 500, delay: 50 },
  ];
  const { data, issues } = await exportPptx(doc);
  expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({feature: 'Animations', severity: 'loss'})]));
  const { doc: restored } = await importPptx(data);
  expect(restored.slides[0].animations).toEqual([
    expect.objectContaining({ elementId: restored.slides[0].elements[0].id, effect: 'appear', trigger: 'click' }),
  ]);
});
