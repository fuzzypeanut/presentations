import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';

// Exercise the real native bundle in independent contexts, with settings transport simulated.
const legacy = ["fp-ui-prefs", "{\"appTheme\":\"dark\"}"], choice = "dark";
const key = 'org.fuzzypeanut.presentations.theme';
const snapshot = {revision:0, values:{}}, writes = [];
const browser = await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM, args:['--no-sandbox']});
async function open() {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.route('https://fixture.test/**', route => route.request().url().endsWith('main.js')
    ? route.fulfill({path:'/dist/main.js',contentType:'text/javascript'})
    : route.fulfill({contentType:'text/html',body:'<main></main>'}));
  await page.exposeFunction('settings', (path, body) => {
    if (path === '/settings/effective') {
      return {values:Object.fromEntries(Object.entries(snapshot.values).map(([k,value]) => [k,{value,source:'personal'}]))};
    }
    assert.equal(path, '/settings/personal');
    if (body) {
      const update = JSON.parse(body);
      assert.equal(update.revision, snapshot.revision);
      writes.push(update.values);
      Object.assign(snapshot.values, update.values);
      snapshot.revision++;
    }
    return snapshot;
  });
  await page.goto('https://fixture.test/');
  return page;
}
async function mount(page, offline = false, actorId = 'one', editor = false) {
  await page.evaluate(async ({offline,actorId,editor}) => {
    await window.instance?.unmount();
    const {mount} = await import('/main.js');
    window.instance = await mount(document.querySelector('main'), {
      organization:'example', location:editor ? '/presentation/' + window.deck.id : '/', user:{actorId}, navigate:()=>false,
      async request(path, options) {
        if (!path.startsWith('/settings/')) {
          const body = options?.body && JSON.parse(options.body);
          if (body?.operation === 'create') { window.deck = body; return {id:body.id, revision:1}; }
          const query = new URLSearchParams(path.split('?')[1]);
          if (query.has('part')) return window.deck.parts.find(part => part.key === query.get('part')).body;
          if (query.has('sync')) return {revision:1, role:'owner', peers:[], parts:[], reset:false};
          if (path.startsWith('/draft-key/')) return {key:'A'.repeat(43)};
          if (query.get('id')) return {id:window.deck.id, revision:1, title:'Example', role:'owner', starred:false,
            updatedAt:'2026-01-01T00:00:00Z'};
          return {items:[],next:null};
        }
        if (offline) throw new Error('offline');
        return window.settings(path,options?.body);
      },
    });
  }, {offline,actorId,editor});
}
// The deck itself is only needed to open the editor. Settings are what is checked.
async function openEditor(page, offline = false) {
  if (!await page.evaluate(() => !!window.deck)) {
    await mount(page);
    await page.getByRole('button', {name:/^(New|Blank) presentation$/}).first().click();
    await page.waitForFunction(() => !!window.deck);
  }
  await mount(page, offline, 'one', true);
  await page.locator('[data-testid=app][data-ready=true]').waitFor();
}
async function command(page, ...labels) {
  await page.getByTestId('menu-view').click();
  for (const label of labels) await page.getByRole('menuitem', {name:label}).last().click();
}
const read = page => page.locator(".fp-presentations").getAttribute("data-theme", {timeout:5000});
try {
  const first = await open();
  await first.evaluate(([key,value]) => localStorage.setItem(key,value), legacy);
  await mount(first);
  assert.deepEqual(writes, [{[key]: choice}]);
  assert.equal(await first.evaluate(k => localStorage.getItem(k), legacy[0]), null);
  const second = await open();
  await second.evaluate(([key,value]) => localStorage.setItem(key,value), ["fp-ui-prefs", "{\"appTheme\":\"light\"}"]);
  await mount(second);
  assert.equal(snapshot.revision, 1);
  assert.equal(await read(second), "dark");
  assert.equal(await second.evaluate(k => localStorage.getItem(k), legacy[0]), null);
  await mount(second, true);
  assert.equal(await read(second), "dark");
  const warning = second.getByText(/Settings could not be loaded/);
  assert.equal(await warning.isVisible(),true);
  // The editor fills the window, so the warning must come before it.
  assert.equal(await warning.evaluate(node => !!(node.compareDocumentPosition(document.querySelector('.fp-presentations'))
    & Node.DOCUMENT_POSITION_FOLLOWING)), true);
  await mount(second, true, 'two');
  assert.notEqual(await read(second), "dark");
  // A browser choice that is not imported yet is the last known value.
  await second.evaluate(([key,value]) => localStorage.setItem(key,value), legacy);
  await mount(second, true, 'three');
  assert.equal(await read(second), "dark");
  assert.notEqual(await second.evaluate(k => localStorage.getItem(k), legacy[0]), null);
  await second.evaluate(k => localStorage.removeItem(k), legacy[0]);
  await mount(second, true, 'two');
  // Without a choice, the editor follows the workspace theme.
  await second.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  assert.equal(await read(second), "dark");
  // In the real editor, a change saves only itself and appears in the other browser.
  await openEditor(first);
  await command(first, 'Show grid');
  await first.locator('.fp-presentations .grid').waitFor();
  await command(first, 'App theme', 'Light');
  assert.equal(await read(first), "light");
  await first.waitForFunction(() => window.settings('/settings/personal').then(saved => saved.revision === 3));
  assert.deepEqual(writes.slice(1), [{['org.fuzzypeanut.presentations.grid']: true}, {[key]: 'light'}]);
  await openEditor(second);
  await second.locator('.fp-presentations .grid').waitFor();
  assert.equal(await read(second), "light");
  // "Match workspace" returns to the workspace theme.
  await command(second, 'App theme', 'Match workspace');
  assert.equal(await read(second), "dark");
  await second.waitForFunction(() => window.settings('/settings/personal').then(saved => saved.revision === 4));
  assert.equal(snapshot.values[key], 'system');
  await openEditor(second, true);
  await second.locator('.fp-presentations .grid').waitFor();
  const box = await second.getByText(/Settings could not be loaded/).boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height <= second.viewportSize().height, 'warning is outside the window');
  if (process.env.SCREENSHOT) await second.screenshot({path:process.env.SCREENSHOT});
  console.log('PASS migration once, cross-browser preferences, offline warning and cache isolation, workspace theme, editor changes');
} finally { await browser.close(); }
