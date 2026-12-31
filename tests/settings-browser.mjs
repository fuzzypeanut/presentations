import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium, firefox} from 'playwright-core';

// Exercise the real native bundle in independent contexts, with settings transport simulated.
const legacy = ["fp-ui-prefs", "{\"appTheme\":\"dark\"}"], choice = "dark";
const key = 'org.fuzzypeanut.presentations.theme';
const snapshot = {revision:0, values:{}}, writes = [];
// The Shell's own policy, from the platform.
const policy = /SHELL_CSP: &str =\s*"([^"]+)"/.exec(await readFile('/gateway/browser.rs', 'utf8'))[1];
const browser = process.env.FP_TEST_BROWSER === 'firefox' ? await firefox.launch()
  : await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM, args:['--no-sandbox']});
async function open() {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.route('https://fixture.test/**', route => route.request().url().endsWith('main.js')
    ? route.fulfill({path:'/dist/main.js',contentType:'text/javascript'})
    : route.fulfill({contentType:'text/html',body:'<main></main>',headers:{'content-security-policy':policy}}));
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
        if (window.denied && !path.startsWith('/settings/')) throw Object.assign(new Error('denied'), {status:403});
        if (window.down) throw Object.assign(new Error('unavailable'), {status:503});
        if (!path.startsWith('/settings/')) {
          const body = options?.body && JSON.parse(options.body);
          if (body?.operation === 'restore') await new Promise(done => { window.finishRestore = done; });
          if (body?.operation === 'create') { window.deck = body; return {id:body.id, revision:1}; }
          const query = new URLSearchParams(path.split('?')[1]);
          if (query.has('part')) return window.deck.parts.find(part => part.key === query.get('part')).body;
          if (query.has('sync')) return {revision:window.remote ?? 1, role:window.role ?? 'owner', peers:[], parts:[], reset:false};
          if (query.has('draftKey')) return {key:'A'.repeat(43)};
          if (query.has('history')) {
            const entry = revision => ({revision, changedAt:'2026-01-01T00:00:00Z', operation:revision === 1 ? 'create' : 'save'});
            if (window.long && !query.has('at')) return {items:[9, 8].map(entry), before:8, paused:true};
            return {items:[entry(1)], before:null, paused:false};
          }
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
// The Shell unmounts the editor before it reloads the page. The newest edit must be in the draft when that is done,
// however slow the browser is.
const slowDrafts = page => page.evaluate(() => {
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  crypto.subtle.encrypt = async (...args) => {
    await new Promise(resolve => setTimeout(resolve, 300));
    return encrypt(...args);
  };
});
const closeEditor = page => page.evaluate(async () => {
  await window.instance.unmount();
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('fp.presentations.encrypted-drafts', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const all = db.transaction('drafts').objectStore('drafts').getAll();
  await new Promise(resolve => { all.onsuccess = resolve; });
  db.close();
  return all.result.length;
});
async function draftOnClose(page) {
  await page.evaluate(() => { window.down = true; });
  await slowDrafts(page);
  const title = page.getByLabel('Presentation title');
  await title.fill('Unsaved title');
  await title.press('Enter');
  assert.equal(await closeEditor(page), 1, 'the editor closed before its draft was written');
  await page.evaluate(() => { window.down = false; });
  await openEditor(page);
  // The restored copy cannot be saved yet, so the old draft must stay beside the draft of the new copy.
  await page.evaluate(() => { window.down = true; });
  await page.getByRole('button', {name:'Restore local draft'}).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Presentation title"]').value === 'Unsaved title');
  assert.equal(await closeEditor(page), 2, 'the draft was discarded before its content was saved');
  // A refused synchronization closes the presentation. It must not take the unsaved edit from this browser too.
  await page.evaluate(() => { window.down = false; });
  await openEditor(page);
  await page.evaluate(() => { window.down = true; });
  await slowDrafts(page);
  await title.fill('Refused title');
  await title.press('Enter');
  await page.evaluate(() => { window.denied = true; });
  await page.getByText('Access to this presentation has ended.').waitFor();
  assert.equal(await closeEditor(page), 3, 'a refused synchronization deleted the draft');
  await page.evaluate(() => { window.down = window.denied = false; });
  // Another member saves while the draft is offered. It can then only be downloaded, and the offer must say so.
  await openEditor(page);
  await page.getByRole('button', {name:'Restore local draft'}).waitFor();
  await page.evaluate(() => { window.remote = 2; });
  await page.getByRole('button', {name:'Download local draft'}).waitFor({timeout:5000});
  await page.evaluate(() => { window.remote = undefined; });
  // A restored presentation must accept the next edit, also when no member changes it first.
  await openEditor(page);
  await page.getByRole('button', {name:'Restore local draft'}).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Presentation title"]').value === 'Refused title');
  const state = page.getByTestId('save-state');
  await state.getByText('Saved', {exact:true}).waitFor();
  await title.fill('Edited after the restore');
  await title.press('Enter');
  await state.getByText('Unsaved changes', {exact:true}).waitFor({timeout:5000});
  console.log('PASS an edit made just before the editor closes is in the local draft, a restored draft stays until it is saved, and the restored presentation can be edited');
}
// An edit made while an earlier revision is being restored is not part of it. It stays in its draft and is offered.
async function editDuringRestore(page) {
  await closeEditor(page);
  await page.evaluate(async () => {
    const db = await new Promise(done => { indexedDB.open('fp.presentations.encrypted-drafts', 1).onsuccess = event => done(event.target.result); });
    const tx = db.transaction('drafts', 'readwrite');
    tx.objectStore('drafts').clear();
    await new Promise(done => { tx.oncomplete = done; });
    db.close();
    window.instance = undefined;
  });
  await openEditor(page);
  await page.getByRole('button', {name:'Revision history'}).click();
  await page.getByRole('button', {name:'Restore revision 1'}).click();
  await page.getByRole('button', {name:'Confirm restore'}).click();
  await page.waitForFunction(() => !!window.finishRestore);
  await page.evaluate(() => { window.down = true; });
  const title = page.getByLabel('Presentation title');
  await title.fill('During the restore');
  await title.press('Enter');
  await page.waitForTimeout(500);
  await page.evaluate(() => { window.down = false; window.finishRestore(); });
  await page.getByRole('button', {name:/^(Restore|Download) local draft$/}).first().waitFor({timeout:8000});
  await openEditor(page);
  await page.getByRole('button', {name:'Restore local draft'}).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Presentation title"]').value === 'During the restore');
  console.log('PASS an edit made during the restore of an earlier revision stays in its draft');
}
// The Shell's policy refuses style elements. The print dialog must get the size of the slides all the same, without the
// frame of the workspace around them, and nothing may stay behind for other applications.
async function printing() {
  const page = await open();
  await openEditor(page);
  await page.getByRole('button', {name:'New slide', exact:true}).first().click();
  await page.evaluate(() => {
    const [header, nav] = ['header', 'nav'].map(name => document.body.insertBefore(document.createElement(name), document.querySelector('main')));
    header.textContent = nav.textContent = 'Workspace';
    document.querySelector('main').style.padding = '40px';
    window.refused = [];
    document.addEventListener('securitypolicyviolation', event => {
      // setTextHtml sets the refused style attributes of slide text again in a way that the policy allows.
      if (event.violatedDirective !== 'style-src-attr') window.refused.push(event.violatedDirective);
    });
    window.print = () => { window.ready = true; };
  });
  const sheets = () => page.evaluate(() => document.adoptedStyleSheets.length + document.querySelectorAll('style').length);
  const before = await sheets();
  const start = notes => page.evaluate(notes => { window.ready = false; window.dispatchEvent(new CustomEvent('fp-print', {detail:{notes}})); }, notes);
  for (const [notes, width, height] of [[false, 720, 405], [true, 612, 792]]) {
    await start(notes);
    await page.waitForFunction(() => window.ready);
    await page.emulateMedia({media:'print'});
    assert.equal(await page.getByText('Workspace').first().isVisible(), false);
    if (!notes) assert.deepEqual(await page.locator('.print-page').evaluateAll(nodes => nodes.map(node => {
      const {x, y, width, height} = node.getBoundingClientRect();
      return [x, y, width, height].map(Math.round);
    })), [[0, 0, 960, 540], [0, 540, 960, 540]]);
    await page.emulateMedia({media:null});
    // Playwright prints only in Chromium.
    if (browser.browserType() === chromium) {
      const pdf = (await page.pdf({preferCSSPageSize:true})).toString('latin1');
      const pages = [...pdf.matchAll(/\/MediaBox\s*\[([^\]]+)\]/g)].map(match => match[1].trim().split(/\s+/).map(value => Math.round(Number(value))));
      assert.deepEqual(pages, Array(2).fill([0, 0, width, height]));
    } else await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
    // The print view is gone when printing ends.
    await page.locator('.print-root').waitFor({state:'detached'});
    assert.equal(await sheets(), before);
    assert.equal(await page.getByText('Workspace').first().isVisible(), true);
  }
  // The same when the editor closes while it prints.
  await start(false);
  await page.waitForFunction(() => window.ready);
  assert.equal(await sheets(), before + 1);
  await page.evaluate(() => window.instance.unmount());
  assert.equal(await sheets(), 0);
  assert.deepEqual(await page.evaluate(() => window.refused), []);
  console.log('PASS slides and notes are printed at their size under the policy of the Shell, and nothing stays behind');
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
  const fonts = () => first.evaluate(() => Promise.all(['400 16px Roboto', 'italic 400 16px Roboto', '700 16px Lato',
    '700 16px "Source Code Pro"'].map(async font => (await document.fonts.load(font)).map(face => face.status).join())));
  assert.deepEqual(await fonts(), Array(4).fill('loaded'), 'the bundled fonts did not load under the Shell policy');
  await first.evaluate(() => window.instance.unmount());
  assert.equal(await first.evaluate(() => document.fonts.size), 0);
  await mount(first);
  console.log('PASS the bundled fonts load under the content security policy of the Shell and leave with the application');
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
  // The Shell writes 'system' when the workspace follows the computer. The editor and the library then follow it too.
  const colours = () => second.locator('.fp-presentations').evaluate(node => {
    const {color, backgroundColor, colorScheme} = getComputedStyle(node.querySelector('[data-testid=app]') ?? node);
    return {theme:node.dataset.theme, color, backgroundColor, colorScheme};
  });
  const chosen = {};
  for (const theme of ['light', 'dark']) {
    await second.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    chosen[theme] = await colours();
    assert.equal(chosen[theme].theme, theme);
  }
  assert.notEqual(chosen.light.color, chosen.dark.color);
  assert.notEqual(chosen.light.backgroundColor, chosen.dark.backgroundColor);
  await second.evaluate(() => { document.documentElement.dataset.theme = 'system'; });
  for (const theme of ['dark', 'light', 'dark']) {
    await second.emulateMedia({colorScheme:theme});
    // The browser reports the change with its next frame.
    await second.locator('.fp-presentations[data-theme=' + theme + ']').waitFor({state:'attached', timeout:5000}).catch(() => {});
    assert.deepEqual(await colours(), chosen[theme], 'the editor does not follow the computer');
  }
  await mount(second);
  assert.equal(await read(second), 'dark');
  await second.evaluate(() => { delete document.documentElement.dataset.theme; });
  assert.equal(await read(second), 'dark');
  await second.emulateMedia({colorScheme:null});
  await second.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await openEditor(second);
  console.log('PASS the editor and the library follow the computer when the workspace does');
  // Members who may not edit do not get the revision history, also when the role changes while the panel is open.
  const history = second.getByRole('button', {name:'Revision history'});
  await history.click();
  const revisions = second.getByRole('region', {name:'Revision history'});
  await revisions.getByText(/^create · /).waitFor();
  assert.equal(await revisions.getByText(/not always kept/).count(), 0);
  assert.equal(await revisions.getByRole('button', {name:'Show older revisions'}).count(), 0);
  // The history is long, and large changes find no more space. The panel loads its first page again every two seconds.
  await second.evaluate(() => { window.long = true; });
  await revisions.getByRole('status').getByText(/revision before a large change is not always kept/).waitFor();
  await revisions.getByRole('button', {name:'Show older revisions'}).click();
  await revisions.getByRole('button', {name:'Restore revision 1'}).waitFor();
  await second.waitForTimeout(2500);
  assert.deepEqual(await revisions.getByRole('button', {name:/^Restore revision/}).allTextContents(), [9, 8, 1].map(id => 'Restore revision ' + id));
  assert.equal(await revisions.getByRole('button', {name:'Show older revisions'}).count(), 0);
  assert.equal(await revisions.getByRole('status').count(), 1);
  await second.evaluate(() => { window.long = false; });
  console.log('PASS the revision history shows older pages, and says when it has no space before large changes');
  await second.evaluate(() => { window.role = 'viewer'; });
  await second.getByRole('region', {name:'Revision history'}).waitFor({state:'detached'});
  assert.equal(await history.count(), 0);
  await second.evaluate(() => { window.role = 'editor'; });
  await history.waitFor();
  await second.evaluate(() => { window.role = undefined; });
  console.log('PASS only the owner and editors get the revision history');
  await printing();
  await draftOnClose(second);
  await editDuringRestore(second);
  await openEditor(second, true);
  await second.locator('.fp-presentations .grid').waitFor();
  const box = await second.getByText(/Settings could not be loaded/).boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height <= second.viewportSize().height, 'warning is outside the window');
  if (process.env.SCREENSHOT) await second.screenshot({path:process.env.SCREENSHOT});
  console.log('PASS migration once, cross-browser preferences, offline warning and cache isolation, workspace theme, editor changes');
} finally { await browser.close(); }
