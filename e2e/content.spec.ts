import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { inflateSync } from 'node:zlib';
import JSZip from 'jszip';
import { test, expect, openApp, ed, menu } from './fixtures';

/** SHELL_CSP of components/gateway/src/browser.rs in the platform. */
const POLICY = "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

/** An empty slide, and two providers that the editor does not know. The second one is hostile. */
async function open(page: Page) {
  await page.context().route('https://fp.test/index.html*', (route) =>
    route.fulfill({ body: readFileSync(join(process.cwd(), 'dist/index.html')), contentType: 'text/html', headers: { 'content-security-policy': POLICY } }));
  await openApp(page);
  await ed(page, (e) => e.exec('test', (d: any) => { d.slides.find((s: any) => s.id === e.currentSlideId).elements = []; }));
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 200;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#ff0000';
    context.fillRect(0, 0, 400, 200);
    const about = (name: string) => ({ name, alt: 'About ' + name, takenAt: '2026-12-30T10:00:00.000Z', outdated: false });
    const state = (window as any).provider = { access: true, slow: undefined as Promise<void> | undefined, value: '5', choice: 'small', opened: [] as string[] };
    const answers: Record<string, () => object> = {
      small: () => ({ ...about('Budget'), kind: 'table', table: { columns: 2, rows: [[{ text: 'Item', header: 'column' }, { text: 'Price', header: 'column', align: 'right' }], [{ text: 'Rent' }, { text: state.value, align: 'right' }]] } }),
      picture: () => ({ ...about('Chart'), kind: 'picture', picture: { png: canvas.toDataURL('image/png').split(',')[1], width: 400, height: 200, scale: 2 } }),
      hostile: () => ({ ...about('<img src=x onerror=alert(1)>'), kind: 'table', table: { columns: 1, rows: [[{ text: '<script>alert(1)</script><a href="https://example.org">x</a>' }]] } }),
    };
    const provider = (pluginId: string, name: string) => ({ pluginId, name, version: '1.0.0', interface: 'fp.content.provider', major: 1 });
    // The Shell's mount context, with the answers of the providers in place of their services.
    const context_ = {
      signal: new AbortController().signal,
      services: { providers: async () => [], request: async () => ({}) },
      content: {
        pick: async (id: string) => ({ reference: id.endsWith('records') ? 'hostile' : state.choice, name: 'x', live: true }),
        open: async (_: string, reference: string) => { state.opened.push(reference); return true; },
      },
    };
    const contents = (window as any).__fpContents;
    contents.configureContents(context_);
    Object.assign(contents.contents.host, {
      providers: async () => [provider('org.example.figures', 'Figures'), provider('org.example.records', 'Records')],
      read: async (_: string, reference: string) => {
        await state.slow;
        if (!state.access) throw new Error('no');
        return answers[reference]();
      },
    });
    // The first call can join the search that began without the providers.
    await contents.contents.find();
    await contents.contents.find();
  });
}

const choose = (page: Page, choice: string) => page.evaluate((choice) => { (window as any).provider.choice = choice; }, choice);
const elements = (page: Page) => ed(page, (e) => e.elements.filter((x: any) => x.type === 'content'));
const content = (page: Page) => page.getByTestId('slide-host').locator('.fp-content');
async function insert(page: Page, choice = 'small', from = 'Figures') {
  await choose(page, choice);
  await menu(page, 'insert', '#insert-from', from);
  await expect(page.getByRole('dialog', { name: 'Insert from ' + from })).toBeVisible();
}
const apply = (page: Page) => page.getByTestId('content-apply').click();

test.describe('content of other applications', () => {
  test('the dialog says who sees it, and a fixed copy has header cells and a name', async ({ app }) => {
    await open(app);
    await insert(app);
    const dialog = app.getByRole('dialog');
    await expect(dialog).toHaveAccessibleDescription(/Everybody who can read this presentation sees this content/);
    await expect(dialog.getByRole('radio', { name: 'Fixed copy' })).toBeChecked();
    await dialog.getByRole('textbox').fill('');
    await apply(app);
    await expect(dialog.getByRole('textbox')).toBeFocused();
    await expect(dialog.getByRole('alert')).toHaveText('Enter a description.');
    await dialog.getByRole('textbox').fill('The budget');
    await apply(app);
    await expect(dialog).toHaveCount(0);
    const group = app.getByTestId('slide-host').getByRole('group', { name: 'Table from Figures: Budget' });
    await expect(group.getByRole('columnheader')).toHaveText(['Item', 'Price']);
    // Everything of the table is within its place.
    const [table, body] = await Promise.all([group.getByRole('table').boundingBox(), group.locator('.fp-content-body').boundingBox()]);
    expect(table!.height).toBeLessThanOrEqual(body!.height + 1);
    await expect(app.getByTestId('canvas')).toBeFocused();
    await app.keyboard.press('Control+z');
    expect(await elements(app)).toEqual([]);
  });

  test('Escape inserts nothing and the focus returns to the slide', async ({ app }) => {
    await open(app);
    await insert(app);
    await app.keyboard.press('Escape');
    await expect(app.getByRole('dialog')).toHaveCount(0);
    expect(await elements(app)).toEqual([]);
    await expect(app.getByTestId('canvas')).toBeFocused();
  });

  test('live content shows nothing without access and becomes fixed only as a new choice', async ({ app }) => {
    await open(app);
    await insert(app);
    await app.getByRole('radio', { name: 'Live content' }).check();
    await expect(app.getByRole('textbox', { name: /^Description/ })).toHaveValue('');
    await app.getByRole('textbox', { name: /^Description/ }).fill('Our budget');
    await apply(app);
    await expect(content(app).getByRole('cell', { name: 'Rent' })).toBeVisible();
    expect(JSON.stringify(await elements(app))).not.toMatch(/Budget"|Rent/);
    await app.evaluate(() => { (window as any).provider.access = false; });
    await menu(app, 'format', '#menu-content', '#content-refresh');
    await expect(content(app)).toHaveText(/^\s*Live content from Figures\./);
    await expect(content(app).getByRole('cell')).toHaveCount(0);
    await app.evaluate(() => { (window as any).provider.access = true; });
    await menu(app, 'format', '#menu-content', '#content-fix');
    await expect(app.getByRole('dialog', { name: 'Store a fixed copy' })).toBeVisible();
    await apply(app);
    expect(await elements(app)).toMatchObject([{ live: false, title: 'Budget' }]);
  });

  test('a picture has its description, and markup of a provider is only text', async ({ app }) => {
    await open(app);
    await insert(app, 'picture');
    await apply(app);
    // The application in the workspace draws it on a canvas: tests/settings-browser.mjs.
    await expect(content(app).getByRole('img')).toHaveAccessibleName('About Chart');
    await insert(app, '', 'Records');
    await apply(app);
    await expect(content(app).getByRole('cell')).toHaveText('<script>alert(1)</script><a href="https://example.org">x</a>');
    await expect(content(app).getByRole('table').locator('script, a, img')).toHaveCount(0);
  });

  test('copy and paste keep the element, and other programs get a table', async ({ app }) => {
    await open(app);
    await insert(app);
    await apply(app);
    await expect(content(app)).toHaveCount(1);
    // Firefox gives events that a script makes no clipboard, so this reads what the real event has at its end.
    await app.evaluate(() => window.addEventListener('copy', (event) => { (window as any).copied = event.clipboardData!.getData('text/html'); }));
    await app.keyboard.press('Control+c');
    expect(await app.evaluate(() => (window as any).copied)).toBe('<table><tr><th>Item</th><th style="text-align:right">Price</th></tr><tr><td>Rent</td><td style="text-align:right">5</td></tr></table>');
    await app.keyboard.press('Control+v');
    await expect(content(app)).toHaveCount(2);
    const [first, second] = await elements(app);
    expect(second).toEqual({ ...first, id: second.id, x: second.x, y: second.y });
  });

  test('the slideshow shows it, and PPTX and ODP get an ordinary table without the source', async ({ app }) => {
    await open(app);
    await insert(app);
    await apply(app);
    await expect(app.getByRole('dialog')).toHaveCount(0);
    await insert(app, 'picture');
    await apply(app);
    await expect(content(app)).toHaveCount(2);
    for (const format of ['pptx', 'odp', 'pdf']) {
      const event = app.waitForEvent('download');
      await menu(app, 'file', '#menu-download', '#download-' + format);
      const path = test.info().outputPath('saved.' + format);
      await (await event).saveAs(path);
      const report = app.locator('[role="dialog"]').getByRole('button', { name: 'Close' }).last();
      if (await report.isVisible().catch(() => false)) await report.click();
      if (format === 'pdf') {
        const bytes = readFileSync(path), pdf = bytes.toString('latin1');
        expect(pdf).toMatch(/\/Subtype \/Image\s+\/Width 400\s+\/Height 200/);
        let drawn = '';
        for (let at = bytes.indexOf('stream\n'); at >= 0; at = bytes.indexOf('stream\n', at + 1)) {
          try { drawn += inflateSync(bytes.subarray(at + 7)).toString('latin1'); } catch { /* The end of a stream, or a picture. */ }
        }
        expect(drawn).toContain('(Rent)');
        expect(pdf + drawn).not.toContain('org.example');
        continue;
      }
      const zip = await JSZip.loadAsync(readFileSync(path));
      const text = (await Promise.all(Object.values(zip.files).filter((file) => file.name.endsWith('.xml')).map((file) => file.async('string')))).join('');
      expect(text).toContain('Rent');
      expect(text).not.toContain('org.example');
      expect(Object.keys(zip.files).some((name) => /\.png$/.test(name))).toBe(true);
    }
    await app.evaluate(() => (globalThis as any).__fpActions.present('show', false));
    await expect(app.getByTestId('show-slide').getByRole('cell', { name: 'Rent' })).toBeVisible();
  });

  test('a print waits for live content, says so, and can go on without it', async ({ app }) => {
    await open(app);
    await insert(app);
    await app.getByRole('radio', { name: 'Live content' }).check();
    await app.getByRole('textbox', { name: /^Description/ }).fill('Our budget');
    await apply(app);
    await app.evaluate(() => {
      const w = window as any;
      w.printed = [];
      w.print = () => { w.printed.push(document.querySelector('.print-root')!.textContent); dispatchEvent(new Event('afterprint')); };
      w.provider.slow = new Promise<void>((resolve) => { w.provider.answer = resolve; });
      w.__fpContents.contents.clear();
    });
    app.on('dialog', (dialog) => void dialog.accept());
    const dialog = app.getByRole('dialog', { name: 'Loading live content' });
    const print = async () => {
      await app.getByRole('button', { name: 'Print', exact: true }).click();
      await expect(dialog).toHaveAccessibleDescription(/when all live content is loaded/);
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    };
    const printed = () => app.evaluate(() => (window as any).printed);
    await print();
    await app.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(await printed()).toEqual([]);
    await print();
    await dialog.getByRole('button', { name: 'Go on without the rest' }).click();
    await expect.poll(printed).toEqual([expect.stringContaining('It could not be loaded.')]);
    await print();
    await app.evaluate(() => (window as any).provider.answer());
    await expect.poll(printed).toEqual([expect.anything(), expect.stringContaining('Rent')]);
    await expect(dialog).toHaveCount(0);
  });

  test('the source opens from the panel', async ({ app }) => {
    await open(app);
    await insert(app);
    await apply(app);
    await app.getByTestId('toggle-panel').click();
    await app.getByRole('button', { name: 'Open in Figures' }).click();
    await expect.poll(() => app.evaluate(() => (window as any).provider.opened)).toEqual(['small']);
  });
});
