import { readFileSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { test, expect, openApp, ed, menu } from './fixtures';

const clip = {
  id: 'clip', type: 'video', x: 300, y: 200, w: 320, h: 180, poster: 'https://example.test/poster.png',
  caption: '<img src="https://example.test/x.png" onerror="window.ran = true">', source: { assetId: 'movie' },
};
const name = 'This version of Presentations cannot show or change this object. It is kept as it is.';
const placeholder = (app: Page) => app.getByTestId('slide-host').getByRole('img', { name });
const stored = (app: Page) => ed(app, (e) => e.doc.slides.map((s: any) => s.elements.filter((x: any) => x.type === 'video')));

async function openFile(app: Page, content: object) {
  const path = test.info().outputPath('later.fpslides.json');
  writeFileSync(path, JSON.stringify(content));
  const chooser = app.waitForEvent('filechooser');
  await menu(app, 'file', '#menu-open-file');
  await (await chooser).setFiles(path);
}

async function download(app: Page, id: string) {
  const event = app.waitForEvent('download');
  await menu(app, 'file', '#menu-download', `#download-${id}`);
  const path = test.info().outputPath('saved.' + id);
  await (await event).saveAs(path);
  return path;
}

/** Opens the business deck with an object of a later release on its first slide. */
async function openLater(app: Page) {
  const outside: string[] = [];
  app.on('request', (request) => { if (request.url().includes('example.test')) outside.push(request.url()); });
  await openApp(app, 'business');
  const presentation = JSON.parse(await app.evaluate(() => (globalThis as any).__fpActions.toJson())).presentation;
  presentation.slides[0].elements.push(clip);
  presentation.slides[0].audio = { loop: true };
  presentation.slides[0].animations = [{ id: 'later', elementId: 'clip', effect: 'morph', trigger: 'click', duration: 100, delay: 0 }];
  presentation.assets.movie = { id: 'movie', mime: 'video/webm', data: 'data:video/webm;codecs=vp9,opus;base64,AAAA' };
  const content = { format: 'fuzzypeanut-presentation', version: 1, presentation };
  await openFile(app, content);
  await expect(placeholder(app)).toBeVisible();
  return { content, untouched: async () => expect([outside, await app.evaluate(() => (window as any).ran)]).toEqual([[], undefined]) };
}

test.describe('content of a later release', () => {
  test('is shown as a placeholder and survives editing, undo, duplicating, saving, versions and a file', async ({ app }) => {
    const { content, untouched } = await openLater(app);
    await expect(placeholder(app)).toHaveText(name);
    // It cannot be selected, so a click, Select all and Delete leave it alone.
    const box = (await placeholder(app).boundingBox())!;
    await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    expect(await ed(app, (e) => e.selection.includes('clip'))).toBe(false);
    await app.keyboard.press('Control+a');
    expect(await ed(app, (e) => e.selection.length)).toBeGreaterThan(0);
    await app.keyboard.press('Delete');
    expect(await ed(app, (e) => e.doc.slides[0].elements.map((x: any) => x.id))).toEqual(['clip']);
    await app.keyboard.press('Control+z');
    expect(await ed(app, (e) => e.doc.slides[0].elements.length)).toBe(content.presentation.slides[0].elements.length);

    await app.evaluate(() => (globalThis as any).__fpActions.saveVersion('Before'));
    await app.evaluate(() => (globalThis as any).__fpActions.duplicateSlides());
    expect((await stored(app)).slice(0, 2)).toEqual([[clip], [clip]]);
    await expect(app.getByTestId('save-state')).toContainText(/Saved/i, { timeout: 10_000 });
    await app.goto('/index.html');
    await app.locator('[data-testid="app"][data-ready="true"]').waitFor();
    expect((await stored(app)).slice(0, 2)).toEqual([[clip], [clip]]);

    await app.evaluate(async () => {
      const [version] = await new Promise<any[]>((resolve) => {
        const open = indexedDB.open('fp-presentations');
        open.onsuccess = () => { const all = open.result.transaction('revisions').objectStore('revisions').getAll(); all.onsuccess = () => resolve(all.result); };
      });
      await (globalThis as any).__fpActions.restoreVersion(version.id);
    });
    const saved = JSON.parse(readFileSync(await download(app, 'json'), 'utf8'));
    expect({ ...saved, presentation: { ...saved.presentation, meta: 0 } }).toEqual({ ...content, presentation: { ...content.presentation, meta: 0 } });
    await untouched();
  });

  test('stays with a text that is edited', async ({ app }) => {
    const { content } = await openLater(app);
    const presentation = structuredClone(content.presentation);
    const at = presentation.slides[0].elements.findIndex((e: any) => e.type === 'shape' && e.text.paragraphs[0].runs[0].text);
    const { id, text } = presentation.slides[0].elements[at];
    text.columns = 2;
    text.paragraphs[0].hanging = 3;
    text.paragraphs[0].runs[0].spacing = 1.5;
    await openFile(app, { ...content, presentation: { ...presentation, id: 'edited' } });
    await expect.poll(() => ed(app, (e) => e.doc.id)).toBe('edited');
    await app.getByTestId('slide-host').locator(`[data-eid="${id}"]`).dblclick();
    await app.keyboard.press('Home');
    await app.keyboard.type('New ');
    const read = () => app.evaluate((i) => (globalThis as any).__fpEditor.doc.slides[0].elements[i].text, at);
    await expect.poll(async () => (await read()).paragraphs[0].runs[0].text).toContain('New ');
    const edited = await read();
    expect([edited.columns, edited.paragraphs[0].hanging, edited.paragraphs[0].runs[0].spacing]).toEqual([2, 3, 1.5]);
    expect((await stored(app))[0]).toEqual([clip]);
  });

  test('a picture with a file of another kind is not shown, also while it is cropped', async ({ app }) => {
    const { content, untouched } = await openLater(app);
    const presentation = structuredClone(content.presentation);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.test/x.png"/></svg>';
    presentation.assets.drawing = { id: 'drawing', mime: 'image/svg+xml', data: 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64') };
    presentation.slides[0].elements.push({ id: 'vector', type: 'image', x: 0, y: 0, w: 200, h: 100, assetId: 'drawing' });
    await openFile(app, { ...content, presentation: { ...presentation, id: 'vector' } });
    await expect.poll(() => ed(app, (e) => e.doc.id)).toBe('vector');
    await app.evaluate(() => { const e = (globalThis as any).__fpEditor; e.select(['vector']); e.cropping = 'vector'; });
    await expect(app.locator('.crop-ghost img.fp-img-missing:not([src])')).toHaveCount(1);
    await expect(app.getByTestId('slide-host').locator('[data-eid=vector] img.fp-img-missing:not([src])')).toHaveCount(1);
    await untouched();
  });

  test('is left out of the slideshow and the presenter view, which go on', async ({ app }) => {
    const { untouched } = await openLater(app);
    await app.evaluate(() => (globalThis as any).__fpActions.present('presenter', true));
    await expect(app.locator('.show.presenter')).toBeVisible();
    await expect(app.getByTestId('show-slide')).toBeVisible();
    await expect(app.locator('.show').getByText(name)).toHaveCount(0);
    const first = await app.getByTestId('show-slide').getAttribute('data-slide-id');
    // One step for the animation with an unknown effect, one for the next slide.
    await app.keyboard.press('ArrowRight');
    await app.keyboard.press('ArrowRight');
    await expect(app.getByTestId('show-slide')).not.toHaveAttribute('data-slide-id', first!);
    await untouched();
  });

  test('is reported as left out of PPTX, ODP and PDF', async ({ app }) => {
    const { untouched } = await openLater(app);
    for (const format of ['pptx', 'odp', 'pdf']) {
      await download(app, format);
      await expect(app.getByTestId('fidelity-report')).toContainText('Unknown objects');
      await app.locator('[role="dialog"]').getByRole('button', { name: 'Close' }).last().click();
    }
    await untouched();
  });

  test('refuses a file of a newer version and keeps the open presentation', async ({ app }) => {
    const { content } = await openLater(app);
    const before = await ed(app, (e) => e.doc.id);
    await openFile(app, { ...content, version: 2, presentation: { ...content.presentation, id: 'newer' } });
    await expect(app.getByText('made with a newer version of Presentations')).toBeVisible();
    expect(await ed(app, (e) => e.doc.id)).toBe(before);
  });
});
