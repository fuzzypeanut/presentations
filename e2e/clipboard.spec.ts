import { test, expect, openApp, ed, menu } from './fixtures';
import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** SHELL_CSP of components/gateway/src/browser.rs in the platform: it leaves the style attributes of parsed markup empty. */
const POLICY = "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function openEmpty(page: Page) {
  await page.context().route('https://fp.test/index.html*', (route) =>
    route.fulfill({ body: readFileSync(join(process.cwd(), 'dist/index.html')), contentType: 'text/html', headers: { 'content-security-policy': POLICY } }));
  await openApp(page);
  await ed(page, (e) => e.exec('test', (d: any) => { d.slides.find((s: any) => s.id === e.currentSlideId).elements = []; }));
}

async function paste(page: Page, html: string, text = '', picture = false) {
  await page.getByTestId('canvas').focus();
  await page.evaluate(({ html, text, picture }) => {
    const data = new DataTransfer();
    if (html) data.setData('text/html', html);
    if (text) data.setData('text/plain', text);
    if (picture) data.items.add(new File([Uint8Array.from(atob(picture), (c) => c.charCodeAt(0))], 'cells.png', { type: 'image/png' }));
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
    // Firefox gives an event that a script makes no data.
    Object.defineProperty(event, 'clipboardData', { value: data });
    document.activeElement!.dispatchEvent(event);
  }, { html, text, picture: picture ? PIXEL : '' });
}

/** Type, and for a table each cell as [text, first run without its text, alignment, fill]. */
const elements = (page: Page) => ed(page, (e) => e.elements.map((el: any) => ({
  type: el.type, x: el.x, y: el.y, w: el.w, h: el.h, colWidths: el.colWidths,
  rows: el.rows?.map((r: any) => r.cells.map((c: any) => {
    const { text, ...style } = c.text.paragraphs[0].runs[0];
    return { text: c.text.paragraphs.map((p: any) => p.runs.map((x: any) => x.text).join('')).join('\n'), style, align: c.text.paragraphs[0].align, vAlign: c.text.vAlign, fill: c.fill };
  })),
  text: el.text?.paragraphs.map((p: any) => p.runs.map((x: any) => x.text).join('')).join('\n'),
}))) as Promise<any[]>;

test.describe('pasted tables', () => {
  test.beforeEach(async ({ app }) => openEmpty(app));

  test('cells from Spreadsheets become a table with their formatting, in one step', async ({ app }) => {
    await paste(app, '<meta charset="utf-8"><table style="border-collapse:collapse"><colgroup><col width="100"><col width="200"></colgroup>' +
      '<tr><td colspan="2" style="font-weight:bold;color:#ffffff;background-color:#1a73e8;text-align:center">Budget</td></tr>' +
      '<tr><td style="font-style:italic;text-decoration:underline line-through;font-size:14pt">Rent &amp; &lt;more&gt;<br>second line</td><td style="text-align:right;vertical-align:bottom">1,200.00</td></tr></table>',
      'Budget\t\n"Rent & <more>\nsecond line"\t1,200.00');
    const [table, ...rest] = await elements(app);
    expect(rest).toEqual([]);
    expect(table.type).toBe('table');
    expect(table.colWidths[1] / table.colWidths[0]).toBeCloseTo(2, 3);
    expect(table.w).toBeCloseTo(420, 0);
    expect(table.rows[0][0]).toEqual({ text: 'Budget', style: { bold: true, color: '#ffffff' }, align: 'center', vAlign: 'middle', fill: '#1a73e8' });
    expect(table.rows[0][1]).toMatchObject({ text: '', fill: '#1a73e8' });
    expect(table.rows[1][0]).toMatchObject({ text: 'Rent & <more>\nsecond line', style: { italic: true, underline: true, strike: true, size: 14 }, fill: null });
    expect(table.rows[1][1]).toMatchObject({ text: '1,200.00', align: 'right', vAlign: 'bottom', style: {} });
    await expect(app.getByText('Merged cells were split into separate cells.')).toBeVisible();
    await expect(app.locator('[data-testid="slide-host"] [data-type="table"]')).toContainText('1,200.00');
    // The rendered table is as high as the model says: every row fits its text.
    const shown = await app.locator('[data-testid="slide-host"] [data-type="table"] table').evaluate((t: HTMLElement) => t.offsetHeight);
    expect(Math.abs(shown - table.h)).toBeLessThan(3);
    await app.keyboard.press('Control+z');
    expect(await elements(app)).toEqual([]);
  });

  test('a table from Documents keeps header cells, paragraphs and text formatting', async ({ app }) => {
    await paste(app, '<table data-pm-slice="1 1 []"><tbody><tr><th><p>Name</p></th><th><p style="text-align:right">Sum</p></th></tr>' +
      '<tr><td style="background-color:rgb(255, 242, 204);"><p>one <strong>two</strong></p><p><span style="font-size:18pt"><span style="color:rgb(204, 0, 0)">three</span></span></p></td><td><ul><li><p>item</p></li></ul></td></tr></tbody></table>', 'Name');
    const table = (await elements(app))[0];
    expect(table.rows[0][0]).toMatchObject({ text: 'Name', style: { bold: true } });
    expect(table.rows[0][1]).toMatchObject({ text: 'Sum', align: 'right' });
    expect(table.rows[1][0]).toMatchObject({ text: 'one two\nthree', fill: '#fff2cc', style: { color: '#000000' } });
    const detail = await ed(app, (e) => e.elements[0].rows[1].cells.map((c: any) => c.text.paragraphs));
    expect(detail[0][0].runs[1]).toMatchObject({ text: 'two', bold: true });
    expect(detail[0][1].runs[0]).toMatchObject({ text: 'three', size: 18, color: '#cc0000' });
    expect(detail[1][0]).toMatchObject({ list: 'bullet' });
  });

  test('cells from Excel become a table, not the picture that Excel adds', async ({ app }) => {
    await paste(app, '<html xmlns:o="urn:schemas-microsoft-com:office:office"><head><meta name=Generator content="Microsoft Excel 15"><style>\n<!--table\n\t{mso-displayed-decimal-separator:"\\.";}\n' +
      'td\n\t{padding-top:1px;color:black;font-size:11.0pt;font-weight:400;font-family:Calibri, sans-serif;text-align:general;vertical-align:bottom;}\n' +
      '.xl65\n\t{font-weight:700;background:#FFFF00;mso-pattern:black none;text-align:center;}\n-->\n</style></head><body><!--StartFragment-->' +
      "<table border=0 cellpadding=0 width=128 style='border-collapse:collapse;width:96pt'><col width=64 span=2 style='width:48pt'>" +
      "<tr height=20><td height=20 class=xl65 width=64 style='width:48pt'>Item\r\n  one</td><td class=xl65 width=64>Price</td></tr><tr><td>Tea</td><td align=right>2.5</td></tr>" +
      "<![if supportMisalignedColumns]><tr height=0 style='display:none'><td width=64></td><td width=64></td></tr><![endif]></table><!--EndFragment--></body></html>", 'Item one\tPrice\r\nTea\t2.5', true);
    const found = await elements(app);
    expect(found.map((e) => e.type)).toEqual(['table']);
    const { rows, w } = found[0];
    expect(rows).toHaveLength(2);
    expect(w).toBeCloseTo(128, 0);
    expect(rows[0][0]).toEqual({ text: 'Item one', style: { bold: true, size: 11, font: 'Calibri', color: '#000000' }, align: 'center', vAlign: 'bottom', fill: '#ffff00' });
    expect(rows[1][0]).toEqual({ text: 'Tea', style: { size: 11, font: 'Calibri' }, vAlign: 'bottom', fill: null });
    expect(rows[1][1]).toMatchObject({ text: '2.5', align: 'right' });
  });

  test('cells from LibreOffice and a table from Word', async ({ app }) => {
    await paste(app, '<table cellspacing="0" border="0"><colgroup width="85"></colgroup><colgroup width="85"></colgroup><tr><td height="17" align="left" bgcolor="#FFE994"><b><i><font face="Liberation Serif" size="4" color="#C9211E">Red</font></i></b></td><td align="right" sdval="3" sdnum="1033;">3</td></tr></table>', 'Red\t3', true);
    await paste(app, "<html><head><style><!--p.MsoNormal{margin:0;font-size:12.0pt;font-family:\"Times New Roman\",serif;}--></style></head><body><table class=MsoTableGrid><tr><td width=300 valign=top style='width:225pt;background:#D9E2F3'><p class=MsoNormal align=center style='text-align:center'><b>Head<o:p></o:p></b></p></td><td width=300 valign=top><p class=MsoNormal><o:p>&nbsp;</o:p></p></td></tr></table></body></html>", 'Head\t');
    const [calc, word] = await elements(app);
    expect(calc.rows[0][0]).toMatchObject({ text: 'Red', style: { bold: true, italic: true, font: 'Liberation Serif', size: 13.5, color: '#c9211e' }, align: 'left', fill: '#ffe994' });
    expect(calc.rows[0][1]).toMatchObject({ text: '3', align: 'right' });
    expect(word.rows[0][0]).toMatchObject({ text: 'Head', style: { bold: true, size: 12, font: 'Times New Roman' }, align: 'center', vAlign: 'top', fill: '#d9e2f3' });
    expect(word.rows[0][1].text.trim()).toBe('');
  });

  test('nothing in a hostile table runs, loads or stays', async ({ app }) => {
    const requests: string[] = [];
    app.on('request', (r) => requests.push(r.url()));
    await paste(app, '<style>@import url(https://evil.test/a.css);td{background:url(https://evil.test/b.png)} .x{color:expression(alert(1))}</style><base href="https://evil.test/">' +
      '<table background="https://evil.test/c.png"><tr><td onclick="window.hit=1" style="background-image:url(https://evil.test/d.png);font-family:&quot;x;} body{display:none&quot;;color:var(--accent);width:1e9px">' +
      '<img src="https://evil.test/e.png" onerror="window.hit=1"><script>window.hit=1</scr' + 'ipt><a href="javascript:window.hit=1">link</a><svg onload="window.hit=1"><text>drawn</text></svg><iframe src="https://evil.test/f"></iframe></td>' +
      '<td rowspan="999999999" colspan="-5">b</td><td rowspan="0">c</td></tr><tr><td>d</td></tr></table>', 'link\tb');
    const [table] = await elements(app);
    expect(table.rows.map((r: any) => r.map((c: any) => c.text))).toEqual([['link', 'b', 'c'], ['d', '', '']]);
    expect(await app.evaluate(() => (window as any).hit)).toBeUndefined();
    const stored = await ed(app, (e) => JSON.stringify(e.elements));
    expect(stored).not.toMatch(/evil|javascript|onerror|var\(|expression/);
    expect(requests.filter((u) => u.includes('evil'))).toEqual([]);
    await expect(app.getByTestId('canvas')).toBeVisible();
  });

  test('what is no plain table, or too large, stays complete as text', async ({ app }) => {
    await paste(app, '<p>Before</p><table><tr><td>a</td><td>b</td></tr></table>', 'Before\na\tb');
    await paste(app, '<table><tr><td><b>one cell</b></td></tr></table>', 'one cell');
    await paste(app, '<table><tr><td>outer<table><tr><td>inner</td></tr></table></td><td>x</td></tr></table>', 'outer inner x');
    const row = (cells: number) => '<tr>' + '<td>v</td>'.repeat(cells) + '</tr>';
    await paste(app, '<table>' + row(2).repeat(201) + '</table>', 'many rows');
    await paste(app, '<table>' + row(51) + '</table>', 'many columns');
    await paste(app, '<table><tr><td colspan="1000000">v</td></tr><tr><td>w</td></tr></table>', 'wide');
    await paste(app, '<table>' + ('<tr>' + `<td>${'v'.repeat(400)}</td>`.repeat(50) + '</tr>').repeat(180) + '</table>', 'much text');
    expect((await elements(app)).map((e) => [e.type, e.text])).toEqual([
      ['shape', 'Before\na\tb'], ['shape', 'one cell'], ['shape', 'outer inner x'], ['shape', 'many rows'], ['shape', 'many columns'], ['shape', 'wide'], ['shape', 'much text']]);
    await expect(app.getByText('This table is too large for one slide. It is pasted as text.')).toBeVisible();
    await expect(app.getByText('at most 200 rows and 50 columns. It is pasted as text.').first()).toBeVisible();
  });

  test('what LibreOffice puts on the clipboard', async ({ app }) => {
    // Taken from the clipboard of LibreOffice 26.8.
    const sample = (name: string) => readFileSync(join(process.cwd(), 'e2e/samples', name), 'utf8');
    await paste(app, sample('libreoffice-calc.html'), 'Budget 2027\t\nRent\t1200\nFood\t300', true);
    await paste(app, sample('libreoffice-writer.html'), 'Name\tSum');
    const [calc, writer, ...rest] = await elements(app);
    expect(rest).toEqual([]);
    expect([calc.type, writer.type]).toEqual(['table', 'table']);
    expect(calc.colWidths[0]).toBe(calc.colWidths[1]);
    expect(calc.w).toBeCloseTo(238, 0);
    expect(calc.rows[0][0]).toMatchObject({ text: 'Budget 2027', style: { bold: true, color: '#ffffff' }, align: 'center', fill: '#1a73e8' });
    expect(calc.rows[2][0]).toMatchObject({ text: 'Food', style: { italic: true, underline: true, strike: true }, align: 'left' });
    expect(calc.rows[2][1]).toMatchObject({ text: '300', style: { size: 13.5 }, align: 'right', fill: '#b7e1cd' });
    expect(writer.rows.map((r: any) => r.map((c: any) => [c.text, c.align, c.vAlign, c.fill]))).toEqual([
      [['Name', 'center', 'top', '#ffeeaa'], ['Sum', 'right', 'top', '#ffeeaa']], [['Tea', undefined, 'top', null], ['2.50', 'right', 'top', null]],
      [['Milk', undefined, 'top', null], ['1.20', 'right', 'top', null]]]);
  });

  test('the cells of the largest table are measured together', async ({ app, browserName }) => {
    const row = '<tr>' + '<td style="font-weight:bold">value</td>'.repeat(50) + '</tr>';
    // Only Chromium counts its layouts.
    const client = browserName === 'chromium' ? await app.context().newCDPSession(app) : null;
    await client?.send('Performance.enable');
    const layouts = async () => !client ? 0 : (await client.send('Performance.getMetrics')).metrics.find((m) => m.name === 'LayoutCount')!.value;
    const [before, start] = [await layouts(), Date.now()];
    await paste(app, '<table>' + row.repeat(200) + '</table>', 'x');
    const [table] = await elements(app);
    const count = (await layouts()) - before;
    console.log('200 x 50 cells: ' + (Date.now() - start) + ' ms' + (client ? ', ' + count + ' layouts' : ''));
    expect([table.rows.length, table.rows[0].length]).toEqual([200, 50]);
    // A layout for each cell took 22 s. The count does not depend on the load of the machine, as a time does.
    expect(count).toBeLessThan(200);
  });

  test('a table that is higher than the slide starts at its top, and the member is told', async ({ app }) => {
    await paste(app, '<table>' + '<tr><td>a</td><td>b</td></tr>'.repeat(40) + '</table>', 'x');
    const [table] = await elements(app);
    expect(table.rows).toHaveLength(40);
    expect(table.y).toBe(20);
    await expect(app.getByText('The table is higher than the slide.')).toBeVisible();
  });

  test('a pasted table can be edited and survives PPTX', async ({ app }) => {
    await paste(app, '<table><tr><td>a</td><td style="background-color:#ff0000">b</td></tr></table>', 'a\tb');
    const box = (await app.locator('[data-testid="slide-host"] [data-type="table"] td').first().boundingBox())!;
    await app.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
    await app.keyboard.press('Control+a');
    await app.keyboard.type('changed');
    await app.keyboard.press('Escape');
    expect((await elements(app))[0].rows[0][0].text).toBe('changed');
    const download = app.waitForEvent('download');
    await menu(app, 'file', 'Download', 'PowerPoint');
    expect((await download).suggestedFilename()).toMatch(/\.pptx$/);
  });
});
