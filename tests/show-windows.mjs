// Presenter and audience windows of the native bundle, with the workspace and the service simulated (platform PRD 0061).
// Each case runs even when an earlier one fails, so that one run shows every defect.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {crc32, deflateSync, inflateSync} from 'node:zlib';
import {chromium, firefox} from 'playwright-core';

const limit = 5000; // the platform's revocation limit, PRD 0002
const origin = 'https://fixture.test';
const plugin = 'org.fuzzypeanut.presentations';
// The Shell's own policy, from the platform.
const policy = /SHELL_CSP: &str =\s*"([^"]+)"/.exec(await readFile('/gateway/browser.rs', 'utf8'))[1];
const browser = process.env.FP_TEST_BROWSER === 'firefox' ? await firefox.launch()
  : await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM, args:['--no-sandbox']});
const refusal = status => ({refused:status});

/** The service's presentation. It lives outside the pages, as the real one does. */
class Service {
  revision = 1;
  parts = new Map();
  writes = [];
  status = 0;
  set(changes) {
    this.revision++;
    for (const [key, value] of Object.entries(changes)) this.parts.set(key, [...this.parts.get(key) ?? [], [this.revision, value]]);
  }
  value(key, at = this.revision) { return this.parts.get(key)?.filter(([revision]) => revision <= at).at(-1)?.[1]; }
  answer(path, method, body) {
    if (path === '/settings/effective') return {values:{}};
    if (path.startsWith('/settings/')) return {revision:0, values:{}};
    if (this.silent) return new Promise(() => {});
    if (this.held) return this.held.then(() => this.answer(path, method, body));
    if (this.status) return refusal(this.status);
    const query = new URLSearchParams(path.split('?')[1]);
    const input = body && JSON.parse(body);
    if (method === 'POST' && !query.has('sync')) {
      this.writes.push(input);
      if (input.operation === 'create') {
        this.id = input.id;
        for (const {key, body:value} of input.parts) this.parts.set(key, [[1, value]]);
      } else this.set(Object.fromEntries(input.parts.map(part => [part.key, part.body ?? {...this.value(part.key),
        elements:this.value(part.key).elements.map(element => part.objects.find(object => object.id === element.id)?.value ?? element)}])));
      return {id:this.id, revision:this.revision};
    }
    if (query.has('part')) return this.value(query.get('part'), Number(query.get('at')));
    if (query.has('sync')) {
      const at = Number(query.get('at') ?? this.revision);
      return {revision:this.revision, role:'owner', peers:[], reset:false,
        parts:[...this.parts].filter(([, values]) => values.some(([revision]) => revision > at)).map(([key]) => key)};
    }
    if (query.has('draftKey')) return {key:'A'.repeat(43)};
    if (query.has('id')) return {id:this.id, revision:this.revision, title:'Example', role:'owner', starred:false, updatedAt:'2026-01-01T00:00:00Z'};
    return {items:[], next:null};
  }
}

// The simulated workspace mounts the application for the address of the window, as the Shell does. `enter` is a member's
// navigation inside the workspace, which does not load the page again. Other applications are empty pages.
const shell = `
  import {mount} from '/main.js';
  // Before the Shell reloads the page it stops the application's requests and then closes it.
  let stop;
  const stopped = new Promise((_, reject) => { stop = () => reject(new DOMException('Application closed', 'AbortError')); });
  stopped.catch(() => {});
  window.leave = async () => { stop(); await window.instance.unmount(); };
  const open = async () => {
  const [, , organization, application, ...rest] = location.pathname.split('/');
  window.instance = application === '${plugin}' && await mount(document.querySelector('main'), {
    organization, location:'/' + rest.join('/') + location.search, user:{actorId:'one'},
    // The Shell changes the address and mounts the application again in the same page. Most cases stay where they are.
    navigate(path) {
      if (window.follows) void window.enter(['', 'apps', organization, application].join('/') + path);
      return !!window.follows;
    },
    async request(path, options) {
      const answer = await Promise.race([window.service(path, options?.method ?? 'GET', options?.body ?? null), stopped]);
      if (answer?.refused) throw Object.assign(new Error('refused'), {status:answer.refused});
      return answer;
    },
  });
  };
  window.enter = async path => {
    await window.instance?.unmount?.();
    history.pushState(null, '', path);
    await open();
  };
  await open();
`;

async function member(service) {
  const context = await browser.newContext({viewport:{width:1280, height:800}, reducedMotion:'reduce'});
  await context.route(origin + '/**', route => {
    const url = route.request().url();
    if (url.endsWith('/main.js')) return route.fulfill({path:'/dist/main.js', contentType:'text/javascript'});
    if (url.endsWith('/shell.js')) return route.fulfill({contentType:'text/javascript', body:shell});
    return route.fulfill({contentType:'text/html', body:'<main></main><script type="module" src="/shell.js"></script>',
      headers:{'content-security-policy':policy}});
  });
  await context.exposeFunction('service', (path, method, body) => service.answer(path, method, body));
  // Records every synchronization message that this window sends or receives.
  await context.addInitScript(() => {
    window.messages = [];
    window.channels = [];
    window.BroadcastChannel = class extends BroadcastChannel {
      constructor(name) {
        super(name);
        window.channels.push(this);
        this.addEventListener('message', event => window.messages.push({name, data:event.data}));
      }
      postMessage(data) { window.messages.push({name:this.name, data, sent:true}); super.postMessage(data); }
    };
  });
  return context;
}
/** An OpenDocument presentation with one slide. Without an argument, its picture is not in the file. */
function lossyFile(styles = '', objects = '<draw:frame svg:x="1cm" svg:y="1cm" svg:width="5cm" svg:height="5cm"><draw:image xlink:href="Pictures/missing.png"/></draw:frame>') {
  const name = Buffer.from('content.xml');
  const urn = 'urn:oasis:names:tc:opendocument:xmlns:';
  const data = Buffer.from(`<office:document-content xmlns:office="${urn}office:1.0" xmlns:draw="${urn}drawing:1.0" xmlns:style="${urn}style:1.0" xmlns:text="${urn}text:1.0"
    xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0" xmlns:svg="${urn}svg-compatible:1.0" xmlns:xlink="http://www.w3.org/1999/xlink">
    <office:automatic-styles>${styles}</office:automatic-styles><office:body><office:presentation><draw:page draw:name="One">
    ${objects}
    </draw:page></office:presentation></office:body></office:document-content>`);
  // One stored entry: the fields that the local header and the directory share, then the directory and its end.
  const shared = Buffer.alloc(26);
  shared.writeUInt16LE(20, 0);
  shared.writeUInt32LE(crc32(data), 10);
  shared.writeUInt32LE(data.length, 14);
  shared.writeUInt32LE(data.length, 18);
  shared.writeUInt16LE(name.length, 22);
  const local = Buffer.concat([Buffer.from('PK\x03\x04'), shared, name, data]);
  const directory = Buffer.concat([Buffer.from('PK\x01\x02\x14\0'), shared, Buffer.alloc(14), name]);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06');
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(local.length, 16);
  return {name:'report.odp', mimeType:'application/vnd.oasis.opendocument.presentation', buffer:Buffer.concat([local, directory, end])};
}
/** Red on the left, green at the top right, transparent at the bottom right. */
function picture(width, height, last = 0) {
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    rows.set(x < width / 2 ? [230, 20, 40, 255] : y < height / 2 ? [10, 200, 60, 255] : [0, 0, 0, last], y * (width * 4 + 1) + 1 + x * 4);
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), ends = Buffer.alloc(8);
    ends.writeUInt32BE(data.length, 0);
    ends.writeUInt32BE(crc32(body), 4);
    return Buffer.concat([ends.subarray(0, 4), body, ends.subarray(4)]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6], 8);
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
/** The colors and the transparency of a picture in a PDF, whose rows hold the difference to the row above. */
function pdfPicture(text) {
  const [color, alpha] = [...text.matchAll(/\/Subtype \/Image\n([^]*?)>>\nstream\n/g)].map(({0:all, 1:head, index}) => {
    const start = index + all.length, [length, width, channels] = ['Length', 'Width', 'Colors'].map(key => Number(new RegExp('/' + key + ' (\\d+)').exec(head)?.[1]));
    return {head, data:Buffer.from(text.slice(start, start + length), 'latin1'), width, channels};
  }).filter(({head}) => /\/FlateDecode/.test(head)).map(({data, width, channels}) => {
    const rows = inflateSync(data), size = width * channels + 1, out = [];
    for (let at = 0; at < rows.length; at += size) {
      assert.equal(rows[at], 2);
      out.push(rows.subarray(at + 1, at + size).map((value, i) => value + (out.at(-1)?.[i] ?? 0)));
    }
    return (x, y) => [...out[y].subarray(x * channels, (x + 1) * channels)];
  });
  return (x, y) => [...color(x, y), ...alpha(x, y)];
}
/** The percentage of red and of green in what the browser shows of an element, measured on a page without the policy. */
async function shown(locator) {
  const image = (await locator.first().screenshot()).toString('base64');
  const page = await (await browser.newContext()).newPage();
  try {
    return await page.evaluate(async image => {
      const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(image), c => c.charCodeAt(0))], {type:'image/png'}));
      const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
      context.drawImage(bitmap, 0, 0);
      const {data} = context.getImageData(0, 0, bitmap.width, bitmap.height);
      let red = 0, green = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 200 && data[i + 1] < 60) red++;
        if (data[i] < 50 && data[i + 1] > 170) green++;
      }
      return {red:Math.round(red * 400 / data.length), green:Math.round(green * 400 / data.length)};
    }, image);
  } finally { await page.context().close(); }
}
const address = id => `${origin}/apps/example/${plugin}/presentation/${id}`;
const shape = (id, text) => ({id, x:100, y:100, w:300, h:80, rotation:0, opacity:1, type:'shape', shape:'rect', fill:'#1a73e8',
  stroke:{color:null, width:1, dash:'solid'}, text:{paragraphs:[{runs:[{text}]}], vAlign:'top', insets:[8, 10, 8, 10], autofit:'none',
    wrap:true, defaults:{size:18, color:'#ffffff', font:'theme:body'}}});
const fade = (id, elementId) => ({id, elementId, effect:'fade', trigger:'click', duration:200, delay:0});

/** One, Two (two animations), Skipped (hidden), Four and Five. */
async function presentation() {
  const service = new Service();
  const context = await member(service);
  const page = await context.newPage();
  await page.goto(`${origin}/apps/example/${plugin}/`);
  await page.getByRole('button', {name:/^(New|Blank) presentation$/}).first().click();
  while (!service.id) await page.waitForTimeout(50);
  await context.close();
  const meta = service.value('meta');
  const blank = {...service.value('slide:' + meta.slideIds[0]), notes:'', elements:[], animations:[]};
  const slides = [
    {...blank, id:'one', elements:[shape('text-one', 'Content one')], notes:'Notes one'},
    {...blank, id:'two', elements:[shape('text-two', 'Content two'), {...shape('step-a', 'Step A'), y:220}, {...shape('step-b', 'Step B'), y:340}],
      transition:{type:'fade', duration:200}, animations:[fade('a', 'step-a'), fade('b', 'step-b')]},
    {...blank, id:'skipped', hidden:true, elements:[shape('text-skipped', 'Skipped')]},
    {...blank, id:'four', elements:[shape('text-four', 'Content four')]},
    {...blank, id:'five', elements:[shape('text-five', 'Content five')]},
  ];
  service.set({meta:{...meta, slideIds:slides.map(slide => slide.id)}, ...Object.fromEntries(slides.map(slide => ['slide:' + slide.id, slide]))});
  service.writes = [];
  return service;
}
const state = page => page.evaluate(() => {
  const slide = document.querySelector('[data-testid=show-slide]');
  const blank = document.querySelector('.fp-presentations .blank');
  const seen = [...slide?.querySelectorAll('[data-eid]') ?? []].filter(item => item.checkVisibility({visibilityProperty:true, opacityProperty:true}));
  return {slide:slide?.dataset.slideId ?? null, elements:seen.map(item => item.dataset.eid).sort(),
    blank:blank ? blank.classList.contains('white') ? 'white' : 'black' : null,
    ended:!!document.querySelector('.fp-presentations .end')};
});
async function eventually(check, what, timeout = 3000) {
  const deadline = Date.now() + timeout;
  let failure;
  do {
    try { return await check(); } catch (error) { failure = error; }
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  throw new Error(what + ': ' + failure.message.split('\n').slice(0, 12).join(' '));
}
const at = (slide, elements, other = {}) => ({slide, elements, blank:null, ended:false, ...other});
const one = at('one', ['text-one']), two = at('two', ['text-two']), four = at('four', ['text-four']), five = at('five', ['text-five']);
const windows = (pages, expected, what) => eventually(async () => {
  for (const page of pages) assert.deepEqual(await state(page), expected, page === pages[0] ? 'presenter' : 'audience');
}, what);

async function present(page) {
  await page.locator('[data-testid=app][data-ready=true]').waitFor();
  await page.getByRole('button', {name:'More presentation options'}).click();
  await page.locator('.present-pop').getByText('Presenter view').click();
  await page.locator('.show.presenter').waitFor();
}
async function openAudience(presenter) {
  const opened = presenter.waitForEvent('popup');
  await presenter.getByTestId('open-audience').click();
  const audience = await opened;
  await audience.getByTestId('show-slide').waitFor();
  return audience;
}
async function show() {
  const service = await presentation();
  const context = await member(service);
  const presenter = await context.newPage();
  await presenter.goto(address(service.id));
  await present(presenter);
  const audience = await openAudience(presenter);
  const pair = [presenter, audience];
  await windows(pair, one, 'both windows open on the first slide');
  return {service, context, presenter, audience, pair, next:() => presenter.getByTestId('presenter-next').click(),
    previous:() => presenter.getByTestId('presenter-prev').click()};
}
const jump = (presenter, slide) => presenter.getByRole('button', {name:'Go to slide ' + slide, exact:true}).click();
const uninvited = async page => {
  await page.locator('[data-testid=app][data-ready=true]').waitFor();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.show').count(), 0, 'the presenter view opened by itself');
};
const closed = pages => Promise.all(pages.map(page => eventually(async () => {
  if (page.isClosed()) return;
  assert.ok(!(await page.locator('body').innerText()).includes('Content'));
  assert.equal(await page.locator('.fp-presentations [data-eid]').count(), 0);
}, 'protected content is gone', limit)));

/* ---------------------------------------------------- edits of text (S26) */

const red = {italic:true, color:'#c00000'};
const texts = {
  empty:[{align:'center', runs:[{size:20, text:''}]}],
  one:[{runs:[{text:'Hello'}]}],
  several:[{align:'center', runs:[{bold:true, text:'Bold'}, {text:' plain'}]}, {align:'right', runs:[{...red, text:'Second'}]}, {runs:[{size:8, text:''}]}, {runs:[{text:'Last'}]}],
  list:[{list:'bullet', runs:[{text:'First'}]}, {list:'number', level:1, runs:[{underline:true, text:'Item'}]}],
};
const softBreak = String.fromCharCode(11);
const textOf = paragraph => paragraph.runs.map(run => run.text).join('');
/** What an edit must store, worked out from single characters and without the code of the editor. */
function expected(paragraphs, from, to, lines, starting = false) {
  const characters = paragraphs.flatMap((paragraph, index) => [...index ? [{end:true}] : [], ...paragraph.runs.flatMap(({text, ...style}) => text ? [...text].map(text => ({text, style})) : [])]);
  const {runs:[{text:_, ...none}]} = paragraphs[characters.slice(0, from).filter(item => item.end).length];
  const near = item => item && !item.end ? item.style : undefined;
  const style = (starting ? near(characters[from]) ?? near(characters[from - 1]) : from === to ? near(characters[from - 1]) ?? near(characters[from]) : near(characters[from]) ?? near(characters[from - 1])) ?? none;
  const first = characters.slice(0, from).filter(item => item.end).length, last = characters.slice(0, to).filter(item => item.end).length;
  const added = lines.flatMap((line, index) => [...index ? [{end:true, added:true}] : [], ...[...line].map(text => ({text, style}))]);
  const properties = paragraphs.map(({runs, ...rest}) => ({rest, none:(({text, ...style}) => style)(runs[0])}));
  const kept = [...properties.slice(0, first), ...lines.map(() => ({rest:properties[first].rest, none:style})), ...properties.slice(last + 1)];
  const result = [[]];
  for (const item of [...characters.slice(0, from), ...added, ...characters.slice(to)]) item.end ? result.push([]) : result.at(-1).push(item);
  return result.map((line, index) => {
    const runs = [];
    for (const {text, style} of line) JSON.stringify(runs.at(-1)?.style) === JSON.stringify(style) ? runs.at(-1).text += text : runs.push({text, style});
    return {...kept[index].rest, runs:runs.length ? runs.map(({text, style}) => ({...style, text})) : [{...kept[index].none, text:''}]};
  });
}
const clips = {
  'one line':{markup:'pasted text', lines:['pasted text']},
  'several lines':{markup:'line one<br>line two<br><br>line four', lines:['line one', 'line two', '', 'line four']},
  'formatted text':{markup:'<b>bold</b> <i style="color:red">and red</i>', lines:['bold and red']},
};
/** At the start, middle and end of the text and of a paragraph, and over selections. */
function editsOf(paragraphs) {
  const lengths = paragraphs.map(paragraph => textOf(paragraph).length), size = lengths.reduce((sum, length) => sum + length + 1, -1);
  const places = new Set([0, 2, lengths[0] - 1, lengths[0], lengths[0] + 1, size - 4, size - 1, size]);
  if (paragraphs.length > 2) for (const place of [4, 5, 17, 18, 19]) places.add(place);
  const selections = [...places].filter(place => place >= 0 && place <= size).map(place => [place, place]);
  if (size) selections.push([0, size], [1, 3], [0, lengths[0]]);
  if (paragraphs.length > 1) selections.push([2, lengths[0] + 3], [lengths[0], lengths[0] + 1], [0, lengths[0] + 1]);
  return selections.flatMap(([from, to]) => {
    const edit = (what, lines, run, start = from, end = to) => ({name:what + ' at ' + from + (to > from ? '-' + to : ''), from, to, run, after:expected(paragraphs, start, end, lines)});
    // A selection of whole paragraphs, as a triple click makes it: other text replaces their text, and the next paragraph stays apart.
    const starts = lengths.map((_, index) => lengths.slice(0, index).reduce((sum, length) => sum + length + 1, 0));
    const last = from < to && starts.includes(from) && starts.includes(to) ? to - 1 : to;
    // The browser types this. At the start of a line, text looks like what follows.
    const then = ({after, ...rest}, at) => ({...rest, after:expected(after, at, at, ['n'], true)});
    const press = key => page => page.keyboard.press(key);
    const typed = [
      edit('typing', ['xy'], page => page.keyboard.type('xy'), from, last),
      then(edit('Enter', ['', ''], async page => { await page.keyboard.press('Enter'); await page.keyboard.type('n'); }, from, last), from + 1),
      then(edit('Shift+Enter', [softBreak], async page => { await page.keyboard.press('Shift+Enter'); await page.keyboard.type('n'); }, from, last), from + 1),
      edit('Backspace', [''], press('Backspace'), from < to ? from : Math.max(0, from - 1)),
      edit('Delete', [''], press('Delete'), from, from < to ? to : Math.min(size, to + 1)),
      ...Object.entries(clips).map(([clip, {lines}]) => ({...edit('pasting ' + clip, lines, press('Control+v'), from, last), clip})),
    ];
    if (from < to) {
      const removed = expected(paragraphs, from, to, ['']);
      const lines = paragraphs.map(textOf).join('\n').slice(from, to).split('\n');
      typed.push(edit('cutting', [''], press('Control+x')),
        {...edit('cutting and pasting', [''], async page => { await page.keyboard.press('Control+x'); await page.keyboard.press('Control+v'); }), after:expected(removed, from, from, lines), steps:2});
    }
    return typed;
  });
}
/** Makes each edit in an object of its own, takes it back and makes it again. Returns the edits that went wrong. */
async function edited(kind, name, before, cases) {
  const service = await presentation();
  const elements = cases.map(({}, index) => {
    const box = {...shape('box' + index, ''), x:10 + index % 5 * 190, y:5 + Math.floor(index / 5) * 88, w:180, h:84};
    const text = {...box.text, defaults:{...box.text.defaults, size:6}, insets:[2, 2, 2, 2], paragraphs:before};
    return kind === 'shape' ? {...box, text} : {id:box.id, type:'table', x:box.x, y:box.y, w:box.w, h:box.h, rotation:0, opacity:1, colWidths:[box.w],
      borderColor:'#000000', borderWidth:1, rows:[{h:box.h, cells:[{text, fill:null}]}]};
  });
  service.set({'slide:one':{...service.value('slide:one'), elements}});
  const context = await member(service);
  const page = await context.newPage();
  await page.goto(address(service.id));
  const stage = page.getByTestId('slide-host');
  await stage.locator('[data-eid=box0]').waitFor();
  const wrong = [];
  const shows = async () => page.locator('.fp-editing > *').evaluateAll(nodes => nodes.map(node => node.textContent));
  let copied;
  for (const [index, {name:edit, from, to, run, clip, after, steps = 1}] of cases.entries()) {
    const fail = what => wrong.push([kind, name, edit, what].join(', '));
    // Only a real copy fills the clipboard that Ctrl+V reads.
    if (clip && clip !== copied) {
      await page.evaluate(markup => {
        const source = document.createElement('div');
        source.id = 'source';
        source.contentEditable = 'true';
        source.innerHTML = markup;
        document.body.append(source);
        source.focus();
        getSelection().selectAllChildren(source);
      }, clips[clip].markup);
      await page.keyboard.press('Control+c');
      await page.evaluate(() => document.querySelector('#source').remove());
    }
    copied = clip;
    await stage.locator('[data-eid=box' + index + ']' + (kind === 'table' ? ' td' : '')).click();
    await page.keyboard.press('Enter');
    await page.locator('.fp-editing').waitFor({timeout:limit}).catch(() => { throw new Error([kind, name, edit, 'does not start', ...wrong].join(' | ')); });
    await page.keyboard.press('Control+Home');
    for (let step = 0; step < from; step++) await page.keyboard.press('ArrowRight');
    for (let step = from; step < to; step++) await page.keyboard.press('Shift+ArrowRight');
    const [original, seen] = [before, after].map(paragraphs => paragraphs.map(textOf).map(text => text.replaceAll(softBreak, '')));
    await run(page);
    if (await stage.locator('[data-eid]').count() !== cases.length) throw new Error([kind, name, edit, 'made another object', await stage.locator('[data-eid]').last().textContent(), ...wrong].join(' | '));
    if (JSON.stringify(await shows()) !== JSON.stringify(seen)) fail('shows ' + JSON.stringify(await shows()));
    for (let step = 0; step < steps; step++) await page.keyboard.press('Control+z');
    if (JSON.stringify(await shows()) !== JSON.stringify(original)) fail('undone ' + JSON.stringify(await shows()));
    for (let step = 0; step < steps; step++) await page.keyboard.press('Control+y');
    if (JSON.stringify(await shows()) !== JSON.stringify(seen)) fail('made again ' + JSON.stringify(await shows()));
    await page.keyboard.press('Escape');
  }
  await page.keyboard.press('Control+s');
  await eventually(async () => assert.equal(await page.getByTestId('save-state').textContent(), 'Saved'), 'saving', limit);
  const stored = service.value('slide:one').elements;
  cases.forEach(({name:edit, after}, index) => {
    const {paragraphs} = kind === 'shape' ? stored[index].text : stored[index].rows[0].cells[0].text;
    try { assert.deepEqual(paragraphs, after); } catch { wrong.push([kind, name, edit, 'stored ' + JSON.stringify(paragraphs), 'expected ' + JSON.stringify(after)].join(', ')); }
  });
  await context.close();
  return wrong;
}

const cases = {
  async 'S1 next, previous, jump, animation steps, a skipped slide and the end'() {
    const {presenter, pair, next, previous} = await show();
    await next(); await windows(pair, two, 'next');
    await next(); await windows(pair, at('two', ['step-a', 'text-two']), 'first animation step');
    await next(); await windows(pair, at('two', ['step-a', 'step-b', 'text-two']), 'second animation step');
    await previous(); await windows(pair, at('two', ['step-a', 'text-two']), 'a step back');
    await next(); await next(); await windows(pair, four, 'the skipped slide is passed');
    await previous(); await windows(pair, at('two', ['step-a', 'step-b', 'text-two']), 'previous');
    await jump(presenter, 5); await windows(pair, five, 'jump');
    await next(); await windows(pair, {...five, ended:true}, 'end');
    await previous(); await windows(pair, five, 'back from the end');
  },
  async 'S2 black and white screen from either window'() {
    const {presenter, audience, pair, next} = await show();
    await presenter.getByRole('button', {name:'Black screen'}).click(); await windows(pair, {...one, blank:'black'}, 'black');
    await presenter.getByRole('button', {name:'Unblank'}).click(); await windows(pair, one, 'unblank');
    await audience.keyboard.press('w'); await windows(pair, {...one, blank:'white'}, 'white from the audience window');
    await audience.keyboard.press('ArrowRight'); await windows(pair, one, 'a key in the audience window ends the white screen');
    await next(); await windows(pair, two, 'next');
  },
  async 'S3 the audience window controls the show with the presenter window'() {
    const {audience, pair} = await show();
    await audience.keyboard.press('ArrowRight'); await windows(pair, two, 'next');
    await audience.keyboard.press('ArrowLeft'); await windows(pair, one, 'previous');
    await audience.keyboard.press('5'); await audience.keyboard.press('Enter'); await windows(pair, five, 'slide number');
    await audience.keyboard.press('Home'); await windows(pair, one, 'first slide');
  },
  async 'S4 a reloaded or reopened audience window takes the current slide, step and black screen'() {
    const {presenter, audience, next} = await show();
    await next(); await next();
    await presenter.getByRole('button', {name:'Black screen'}).click();
    const expected = at('two', ['step-a', 'text-two'], {blank:'black'});
    await windows([presenter, audience], expected, 'before the reload');
    await audience.reload(); await windows([presenter, audience], expected, 'after the reload');
    await audience.close();
    const again = await openAudience(presenter);
    await windows([presenter, again], expected, 'after reopening');
    await presenter.getByRole('button', {name:'Unblank'}).click(); await jump(presenter, 4);
    await windows([presenter, again], four, 'after unblanking');
  },
  async 'S5 a reloaded presenter window continues its show with the open audience window'() {
    const {presenter, audience, pair, next} = await show();
    await next(); await next();
    await presenter.getByRole('button', {name:'Black screen'}).click();
    const expected = at('two', ['step-a', 'text-two'], {blank:'black'});
    await windows(pair, expected, 'before the reload');
    await presenter.reload();
    await presenter.locator('.show.presenter').waitFor();
    await windows(pair, expected, 'after the reload');
    await presenter.getByRole('button', {name:'Unblank'}).click();
    await next(); await windows(pair, at('two', ['step-a', 'step-b', 'text-two']), 'next');
    await presenter.getByTestId('show-exit').click();
    await eventually(async () => assert.ok(audience.isClosed()), 'the end closes the audience window');
    await presenter.reload();
    await presenter.locator('[data-testid=app][data-ready=true]').waitFor();
    await presenter.waitForTimeout(300);
    assert.equal(await presenter.locator('.show').count(), 0, 'an ended show started again');
  },
  async 'S6 the show continues in both windows while the service is away'() {
    const {service, presenter, pair, next} = await show();
    service.status = 503;
    await next(); await windows(pair, two, 'next without the service');
    await presenter.waitForTimeout(limit + 1500);
    await next(); await windows(pair, at('two', ['step-a', 'text-two']), 'a step without the service');
    await jump(presenter, 5); await windows(pair, five, 'jump without the service');
    service.status = 0;
    await presenter.waitForTimeout(2500);
    await jump(presenter, 4); await windows(pair, four, 'after the service returned');
  },
  async 'S7 an audience window opened while the service is away starts when it returns'() {
    const {service, presenter, audience, next} = await show();
    await next();
    service.status = 503;
    await audience.reload();
    await audience.waitForTimeout(1500);
    service.status = 0;
    await audience.getByTestId('show-slide').waitFor({timeout:limit});
    await windows([presenter, audience], two, 'after the service returned');
  },
  async 'S8 both windows drop the content within five seconds when access ends'() {
    for (const status of [401, 403, 404]) {
      const {service, pair, context} = await show();
      service.status = status;
      const start = Date.now();
      await closed(pair);
      console.log('MEASURE status ' + status + ': both windows without content after ' + (Date.now() - start) + ' ms');
      await context.close();
    }
  },
  async 'S9 a window that lost access cannot steer a show and nothing is written'() {
    const {service, context, presenter, audience, next} = await show();
    service.status = 403;
    await closed([presenter, audience]);
    service.status = 0;
    const second = await context.newPage();
    await second.goto(address(service.id));
    await present(second);
    if (!audience.isClosed()) await audience.keyboard.press('ArrowRight');
    await second.waitForTimeout(500);
    assert.deepEqual(await state(second), one);
    await next().catch(() => {});
    assert.deepEqual(await state(second), one);
    assert.deepEqual(service.writes, []);
  },
  async 'S10 a slide that a member adds or changes during the show reaches both windows'() {
    const {service, presenter, pair, next} = await show();
    const meta = service.value('meta');
    const added = {...service.value('slide:four'), id:'added', elements:[shape('text-added', 'Content added')]};
    const changed = {...service.value('slide:one'), elements:[shape('text-one', 'Content one changed')]};
    service.set({meta:{...meta, slideIds:['one', 'added', 'two', 'skipped', 'four', 'five']}, 'slide:added':added, 'slide:one':changed});
    for (const page of pair) await page.getByTestId('show-slide').getByText('Content one changed').waitFor({timeout:limit});
    await next(); await windows(pair, at('added', ['text-added']), 'the added slide');
    await jump(presenter, 6); await windows(pair, five, 'a later slide');
  },
  async 'S11 messages carry no content and stay in the show, the member and the presentation'() {
    const first = await show();
    // The same member shows the presentation a second time, and another member has it open in another browser.
    const second = await first.context.newPage();
    await second.goto(address(first.service.id));
    await present(second);
    const other = await member(first.service);
    const outsider = await other.newPage();
    const name = await first.presenter.evaluate(() => window.messages[0].name);
    await outsider.goto(first.audience.url());
    await outsider.getByTestId('show-slide').waitFor();
    await first.next(); await windows(first.pair, two, 'next');
    await second.waitForTimeout(300);
    assert.deepEqual(await state(second), one, 'the second show moved');
    assert.deepEqual(await state(outsider), one, 'another browser received the show');
    assert.deepEqual(await outsider.evaluate(() => window.messages.filter(message => !message.sent)), []);
    assert.ok((await second.evaluate(() => window.messages)).every(message => message.name !== name));
    for (const page of first.pair) {
      assert.ok(!/Content|Notes|Example/.test(JSON.stringify(await page.evaluate(() => window.messages))), 'content in a message');
    }
    // Messages for another presentation, and malformed ones, change nothing.
    await first.context.newPage().then(async page => {
      await page.goto(`${origin}/apps/example/${plugin}/`);
      await page.evaluate(([name, docId, other]) => {
        const channel = new BroadcastChannel(name);
        for (const data of [null, 7, 'end', {type:'nav', dir:1, docId:other}, {type:'end', docId:other}, {type:'state', docId:other, index:3, step:0, slideId:'five'},
          {type:'state', docId, index:99, step:0, ended:false, slideId:'unknown'}, {type:'state', docId, slideId:'one', index:0, step:'x', ended:false},
          {type:'state', docId, slideId:'one', index:0, step:-4, ended:false}, {type:'nav', docId, dir:'x'}, {type:'jump', docId, slideId:'unknown'},
          {type:'blank', docId, value:'<b>'}]) channel.postMessage(data);
      }, [name, first.service.id, randomUUID()]);
    });
    await first.presenter.waitForTimeout(300);
    await windows(first.pair, two, 'after foreign messages');
  },
  async 'S12 a show whose access ended does not start again when access returns'() {
    const {service, presenter, pair} = await show();
    service.status = 403;
    await closed(pair);
    service.status = 0;
    await presenter.reload();
    await uninvited(presenter);
    // Also when access ended while the page was being loaded again.
    await present(presenter);
    service.status = 404;
    await presenter.reload();
    await presenter.waitForTimeout(1500);
    service.status = 0;
    await presenter.reload();
    await uninvited(presenter);
  },
  async 'S13 a show that the member left without Exit does not start again'() {
    const {service, presenter} = await show();
    const enter = path => presenter.evaluate(path => window.enter(path), path);
    await enter('/apps/example/org.fuzzypeanut.mail/');
    await presenter.reload();
    await enter(address(service.id));
    await uninvited(presenter);
    await present(presenter);
    await enter('/apps/example/org.fuzzypeanut.mail/');
    await enter(address(service.id));
    await uninvited(presenter);
    await presenter.reload();
    await uninvited(presenter);
  },
  async 'S14 the show returns when every slide was hidden and one is shown again'() {
    const {service, presenter, pair} = await show();
    await jump(presenter, 5); await windows(pair, five, 'the last slide');
    const hide = (ids, hidden) => service.set(Object.fromEntries(ids.map(id => ['slide:' + id, {...service.value('slide:' + id), hidden}])));
    hide(['one', 'two', 'four', 'five'], true);
    await eventually(async () => { for (const page of pair) assert.equal((await state(page)).slide, null); }, 'no slide is left', limit);
    hide(['one'], false);
    await eventually(async () => { for (const page of pair) assert.deepEqual(await state(page), one); }, 'the slide that is shown again', limit);
  },
  async 'S15 the show continues when the page is reloaded again while the presentation is loading'() {
    const {service, presenter, pair, next} = await show();
    await next(); await windows(pair, two, 'before the reloads');
    service.silent = true;
    await presenter.reload();
    await presenter.waitForFunction(() => window.instance);
    await presenter.waitForTimeout(300);
    await presenter.evaluate(() => window.leave());
    service.silent = false;
    await presenter.reload();
    await presenter.locator('.show.presenter').waitFor();
    await windows(pair, two, 'after the second reload');
  },
  async 'S16 a stored presentation that cannot be read ends with a message and is not changed'() {
    const service = await presentation();
    service.set({'slide:two':null});
    const context = await member(service);
    for (const search of ['', '?mode=audience']) {
      const page = await context.newPage();
      await page.goto(address(service.id) + search);
      await page.getByRole('alert').getByText('This presentation could not be read. The stored presentation was not changed.').waitFor({timeout:limit});
      await page.waitForTimeout(1500);
      assert.equal(await page.locator('.fp-presentations [data-eid]').count(), 0);
    }
    assert.deepEqual(service.writes, []);
  },
  async 'S17 a presentation with an object that cannot be kept opens for viewing only'() {
    const service = await presentation();
    const page = await (await member(service)).newPage();
    const message = page.getByRole('alert').getByText('This presentation has objects that could not be read.');
    const editable = () => page.getByRole('textbox', {name:/title/i}).first().evaluate(field => !field.readOnly);
    await page.goto(address(service.id));
    await page.getByTestId('app').waitFor();
    assert.deepEqual([await message.count(), await editable()], [0, true]);
    // Another member's editor adds the object while this one is open.
    const slide = service.value('slide:two');
    const changed = {...slide, elements:[...slide.elements, {type:'video', x:0, y:0, w:10, h:10}]};
    service.set({'slide:two':changed});
    await message.waitFor({timeout:limit});
    assert.equal(await editable(), false);
    await page.reload();
    await message.waitFor({timeout:limit});
    assert.equal(await editable(), false);
    await page.waitForTimeout(1500);
    assert.deepEqual([service.value('slide:two'), service.writes], [changed, []]);
  },
  async 'S18 a local draft is offered for download while the presentation opens for viewing only'() {
    const service = await presentation();
    const context = await member(service);
    const page = await context.newPage();
    await page.goto(address(service.id));
    const title = page.getByLabel('Presentation title');
    await title.waitFor();
    service.status = 503;
    await title.fill('Unsaved title');
    await title.press('Enter');
    await page.waitForTimeout(500);
    await page.evaluate(() => window.leave());
    const slide = service.value('slide:two');
    service.set({'slide:two':{...slide, elements:[...slide.elements, {type:'video', x:0, y:0, w:10, h:10}]}});
    service.status = 0;
    await page.reload();
    await page.getByText('Unsaved changes were found in this browser.').waitFor({timeout:limit});
    assert.equal(await page.getByRole('button', {name:'Restore local draft'}).count(), 0);
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', {name:'Download local draft'}).click()]);
    assert.match(await readFile(await download.path(), 'utf8'), /Unsaved title/);
    assert.deepEqual(service.writes, []);
    await page.getByRole('button', {name:'Discard local draft'}).click();
    await page.getByText('Unsaved changes were found in this browser.').waitFor({state:'detached', timeout:limit});
  },
  async 'S19 a presentation that does not load says so and can be tried again at once'() {
    const service = await presentation();
    const context = await member(service);
    for (const search of ['', '?mode=audience']) {
      service.status = 503;
      const page = await context.newPage();
      await page.goto(address(service.id) + search);
      await page.getByRole('status').getByText('The presentation could not be loaded yet.').waitFor({timeout:limit});
      // Three attempts later the next one would start by itself only after eight seconds.
      await page.waitForTimeout(8000);
      // A click shows that an attempt runs. When it fails too, the page says so, and the button keeps the focus.
      const again = page.getByRole('button', {name:'Try again'});
      let release;
      service.held = new Promise(done => { release = done; });
      await again.click();
      await page.getByRole('status').getByText('Loading presentation…').waitFor({timeout:1000});
      assert.equal(await again.getAttribute('aria-disabled'), 'true');
      service.held = undefined;
      release();
      await page.getByRole('status').getByText('The presentation still could not be loaded.').waitFor({timeout:1000});
      assert.equal(await again.getAttribute('aria-disabled'), 'false');
      assert.equal(await again.evaluate(button => button.getRootNode().activeElement === button), true);
      service.status = 0;
      await again.click();
      await page.locator(search ? '[data-testid=show-slide]' : '[data-testid=app][data-ready=true]').waitFor({timeout:2000});
      assert.equal(await page.getByRole('button', {name:'Try again'}).count(), 0);
    }
  },
  async 'S20 an object of a later release is kept while the slide changes, and does not stop the show'() {
    const service = await presentation();
    const clip = {id:'clip', type:'video', caption:'<b>later</b>', poster:'https://fixture.test/poster.png'};
    const slide = service.value('slide:one');
    service.set({'slide:one':{...slide, audio:'later', elements:[clip, ...slide.elements]}});
    const context = await member(service);
    const page = await context.newPage();
    const outside = [];
    page.on('request', request => { if (request.url().includes('poster')) outside.push(request.url()); });
    await page.goto(address(service.id));
    await page.getByTestId('slide-host').getByRole('img', {name:/cannot show or change this object/}).waitFor({timeout:limit});
    // Another object on the slide needs the whole slide to be stored.
    await page.getByTestId('canvas').click({position:{x:5, y:5}});
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Control+d');
    await eventually(() => assert.equal(service.value('slide:one').elements.length, 2 * slide.elements.length + 1), 'the change is stored');
    assert.deepEqual([service.value('slide:one').elements[0], service.value('slide:one').audio], [clip, 'later']);
    await present(page);
    const audience = await openAudience(page);
    assert.equal(await audience.getByText(/cannot show or change/).count(), 0);
    assert.deepEqual(outside, []);
  },
  async 'S21 a presentation of a newer version is refused with a message and is not changed'() {
    const service = await presentation();
    service.set({meta:{...service.value('meta'), schema:2}});
    const page = await (await member(service)).newPage();
    await page.goto(address(service.id));
    await page.getByRole('alert').getByText('made with a newer version of Presentations').waitFor({timeout:limit});
    assert.deepEqual(service.writes, []);
  },
  async 'S22 an import shows its report in the new presentation, once'() {
    const service = await presentation();
    const first = service.id;
    const page = await (await member(service)).newPage();
    await page.addInitScript(() => { window.follows = true; });
    // The browser reports file choosers only after this has reached it. Without it, the first shortcut could be faster.
    page.on('filechooser', () => {});
    await page.goto(address(first));
    const report = page.getByRole('dialog', {name:'Imported report.odp'});
    const load = async () => {
      const before = service.id;
      await page.locator('[data-testid=app][data-ready=true]').waitFor();
      const chooser = page.waitForEvent('filechooser');
      await page.keyboard.press('Control+o');
      await (await chooser).setFiles(lossyFile());
      await page.waitForURL(url => url.pathname.includes('/presentation/') && !url.pathname.endsWith(before), {timeout:limit});
      await report.waitFor({timeout:limit});
    };
    await load();
    assert.equal(page.url(), address(service.id));
    assert.equal(await report.getAttribute('aria-modal'), 'true');
    await report.getByRole('row', {name:/Lost Linked image .*missing\.png.* Slide 1/}).waitFor({timeout:1000});
    // The keyboard starts on the button at the end, stays in the report and goes to the slide after it.
    const focused = () => page.evaluate(() => document.activeElement.closest('[role=dialog]') ? document.activeElement.textContent.trim() || document.activeElement.ariaLabel
      : document.activeElement.dataset.testid);
    await eventually(async () => assert.equal(await focused(), 'Close'), 'the report has the focus');
    for (const key of ['Tab', 'Tab', 'Shift+Tab', 'Shift+Tab']) {
      await page.keyboard.press(key);
      assert.equal(await focused(), 'Close', key);
    }
    await page.keyboard.press('Escape');
    await report.waitFor({state:'detached'});
    await eventually(async () => assert.equal(await focused(), 'canvas'), 'the slide has the focus');
    const again = async () => {
      await page.evaluate(path => window.enter(path), new URL(address(service.id)).pathname);
      await page.locator('[data-testid=app][data-ready=true]').waitFor();
      await page.waitForTimeout(300);
      assert.equal(await page.getByRole('dialog').count(), 0);
    };
    await again();
    // A member who leaves without closing the report does not get it in another presentation.
    await load();
    await again();
  },
  async 'S23 pictures are shown under the policy of the Shell, everywhere, and a damaged one has a placeholder'() {
    const service = await presentation();
    const asset = (id, bytes) => ({['asset:' + id]:{id, mime:'image/png', w:300, h:100, name:id, chunks:1},
      ['chunk:' + id + ':0']:'data:image/png;base64,' + bytes.toString('base64')});
    const image = (id, assetId, y, more) => ({id, assetId, type:'image', x:100, y, w:300, h:100, rotation:0, opacity:1, crop:{l:0, t:0, r:0, b:0},
      flipH:false, flipV:false, lockAspect:true, stroke:{color:null, width:1, dash:'solid'}, ...more});
    const file = picture(300, 100);
    service.set({...asset('good', file), ...asset('damaged', file.subarray(0, 40)),
      meta:{...service.value('meta'), assetIds:['good', 'damaged']},
      'slide:one':{...service.value('slide:one'), elements:[image('plain', 'good', 20), image('cropped', 'good', 140, {crop:{l:0.5, t:0, r:0, b:0.5}}),
        image('turned', 'good', 260, {flipH:true, opacity:0.99}), image('broken', 'damaged', 400)]},
      'slide:two':{...service.value('slide:two'), elements:[], animations:[], background:{color:'#ffffff', image:'good', fit:'stretch'}}});
    const context = await member(service);
    const page = await context.newPage();
    await page.addInitScript(() => {
      window.refused = [];
      document.addEventListener('securitypolicyviolation', event => { if (event.violatedDirective !== 'style-src-attr') window.refused.push(event.violatedDirective); });
    });
    const seen = (locator, red, green, what) => eventually(async () => {
      const found = await shown(locator);
      assert.ok(Math.abs(found.red - red) <= 8 && Math.abs(found.green - green) <= 8, JSON.stringify(found));
    }, what, 10000);
    await page.goto(address(service.id));
    const stage = page.getByTestId('slide-host');
    const element = id => stage.locator('[data-eid="' + id + '"]');
    await seen(element('plain'), 50, 25, 'a picture with a transparent part');
    await seen(element('cropped'), 0, 100, 'the cropped part');
    await seen(element('turned'), 50, 25, 'a mirrored picture');
    assert.equal(await stage.getByRole('img', {name:'good', exact:true}).count(), 3);
    await eventually(async () => assert.match(await element('broken').getByRole('img', {name:'damaged'}).evaluate(node => getComputedStyle(node).backgroundImage), /gradient/), 'the placeholder');
    await seen(page.getByTestId('thumb').nth(1).locator('.fp-slide'), 50, 25, 'a background in the slide list');
    // Another picture, from a file and from the clipboard. A simulated paste has no files in Firefox.
    await page.getByRole('option', {name:'Slide 5', exact:true}).click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('menu-insert').click();
    await page.getByRole('menuitem', {name:'Image'}).hover();
    await page.getByRole('menuitem', {name:'Upload from computer'}).click();
    await (await chooser).setFiles({name:'new.png', mimeType:'image/png', buffer:picture(240, 80)});
    const added = stage.locator('[data-type=image]');
    await seen(added, 50, 25, 'an inserted picture');
    const pastes = browser.browserType() === chromium;
    if (pastes) await page.getByTestId('canvas').evaluate((canvas, bytes) => {
      const data = new DataTransfer();
      data.items.add(new File([Uint8Array.from(atob(bytes), c => c.charCodeAt(0))], 'pasted.png', {type:'image/png'}));
      canvas.focus();
      canvas.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
    }, picture(150, 50).toString('base64'));
    await eventually(async () => assert.equal(await added.count(), pastes ? 2 : 1), 'a pasted picture');
    await eventually(() => {
      const sizes = service.value('slide:five').elements.filter(element => element.type === 'image').map(({w, h}) => Math.round(w / h * 100));
      assert.deepEqual(sizes, pastes ? [300, 300] : [300]);
    }, 'the stored pictures keep their proportions', limit);
    await page.getByTestId('crop').click();
    await page.locator('.crop-ghost canvas[data-ready]:not(.fp-img-missing)').waitFor({timeout:limit});
    await page.keyboard.press('Escape');
    for (const [format, count] of [['pdf', /\/Subtype \/Image/g], ['pptx', /ppt\/media\/[\w.]+/g], ['odp', /Pictures\/[\w.]+/g]]) {
      const download = page.waitForEvent('download');
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-download').hover();
      await page.getByTestId('download-' + format).click();
      const text = await readFile(await (await download).path(), 'latin1');
      if (format === 'pdf') {
        const color = pdfPicture(text);
        assert.deepEqual([color(10, 90), color(290, 10), color(290, 90)], [[230, 20, 40, 255], [10, 200, 60, 255], [0, 0, 0, 0]]);
      }
      assert.ok((text.match(count) ?? []).length >= (pastes ? 3 : 2), format + ' has ' + (text.match(count) ?? []).length + ' pictures');
      // Some exports show a report.
      await page.waitForTimeout(500);
      if (await page.getByRole('dialog').count()) await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({state:'detached'});
    }
    await page.getByRole('option', {name:'Slide 1', exact:true}).click();
    await present(page);
    const audience = await openAudience(page);
    for (const view of [page, audience]) await seen(view.locator('[data-testid=show-slide] [data-eid=plain]'), 50, 25, 'a picture in the show');
    await seen(page.getByTestId('presenter-next-preview').locator('.fp-slide'), 50, 25, 'the next slide');
    await page.getByTestId('presenter-next').click();
    await seen(audience.getByTestId('show-slide'), 50, 25, 'a background in the show');
    assert.deepEqual(await page.evaluate(() => window.refused), []);
  },
  async 'S24 text has its formatting under the policy of the Shell, everywhere, and is stored with the right size'() {
    const service = await presentation();
    const look = {size:30, bold:true, color:'#c00000'};
    const paragraphs = [{align:'center', runs:[{...look, text:'Centred'}]}, {align:'right', runs:[{size:12, text:'Right'}]}];
    const box = shape('formatted', '');
    const cell = () => ({text:{...box.text, paragraphs:[{runs:[{...look, size:40, text:'Cell'}]}]}, fill:null});
    service.set({'slide:one':{...service.value('slide:one'), elements:[{...box, text:{...box.text, paragraphs}},
      {...shape('fitted', ''), y:210, h:100, text:{...box.text, autofit:'shrink', paragraphs:[{runs:[{size:40, text:'Fit'}]}, {runs:[{size:40, text:'this'}]}]}},
      {id:'table', type:'table', x:100, y:320, w:300, h:60, rotation:0, opacity:1, colWidths:[300], borderColor:'#000000', borderWidth:1,
        rows:[{h:60, cells:[cell()]}]}]}});
    const context = await member(service);
    const page = await context.newPage();
    await page.addInitScript(() => { window.print = () => { window.printing = true; }; });
    await page.goto(address(service.id));
    const formatted = (view, what) => eventually(async () => assert.deepEqual(await view.locator('[data-eid=formatted] p').evaluateAll(nodes => nodes.map(node => {
      const text = getComputedStyle(node.querySelector('span'));
      return [getComputedStyle(node).textAlign, text.fontSize, text.fontWeight, text.color];
    })), [['center', '40px', '700', 'rgb(192, 0, 0)'], ['right', '16px', '400', 'rgb(255, 255, 255)']]), what);
    const stage = page.getByTestId('slide-host');
    await formatted(stage, 'the slide');
    await formatted(page.getByTestId('thumb').first(), 'the slide list');
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('fp-print', {detail:{notes:false}})));
    await page.waitForFunction(() => window.printing);
    await formatted(page.locator('.print-page').first(), 'the printed page');
    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
    await page.locator('.print-root').waitFor({state:'detached'});
    // Sizes come from measured text.
    const element = id => service.value('slide:one').elements.find(element => element.id === id);
    const edit = async (id, text) => {
      await stage.locator('[data-eid=' + id + ']' + (id === 'table' ? ' td' : '')).dblclick();
      await page.locator('.fp-editing').waitFor();
      await page.keyboard.press('Control+End');
      await page.keyboard.type(text);
      await page.keyboard.press('Escape');
    };
    await edit('table', '!');
    await eventually(() => { assert.equal(element('table').rows[0].cells[0].text.paragraphs[0].runs[0].text, 'Cell!'); assert.ok(element('table').rows[0].h > 60, 'row ' + element('table').rows[0].h); }, 'the height of a row', limit);
    await edit('fitted', '!');
    await eventually(() => assert.ok(element('fitted').text.fitScale > 0.25 && element('fitted').text.fitScale < 0.7, 'scale ' + element('fitted').text.fitScale), 'the scale of the text', limit);
    // An edited text keeps its look and its place when a new paragraph starts.
    await stage.locator('[data-eid=formatted]').dblclick();
    await page.locator('.fp-editing').waitFor();
    await page.keyboard.press('Control+Home');
    await page.keyboard.press('Enter');
    await formatted({locator:() => page.locator('.fp-editing p').filter({hasText:/./})}, 'the text after a new paragraph');
    await page.keyboard.press('Escape');
    await present(page);
    const audience = await openAudience(page);
    await page.evaluate(() => {});
    for (const view of [page, audience]) await eventually(async () => assert.equal(await view.locator('[data-testid=show-slide] [data-eid=formatted] p').last().evaluate(node => getComputedStyle(node).textAlign), 'right'), 'the show');
  },
  async 'S25 text that replaces all text has its formatting and is one paragraph'() {
    const look = {size:30, bold:true, color:'#c00000'}, replaced = [{align:'center', runs:[{...look, text:'new'}]}];
    const paragraphs = [{align:'center', runs:[{...look, text:'First'}]}, {runs:[{size:12, text:'second'}]}];
    const all = page => page.keyboard.press('Control+a');
    const ways = {
      'typing':async page => { await all(page); await page.keyboard.type('new'); },
      'Backspace and typing':async page => { await all(page); await page.keyboard.press('Backspace'); await page.keyboard.press('Backspace'); await page.keyboard.type('new'); },
      'Delete and typing':async page => { await all(page); await page.keyboard.press('Delete'); await page.keyboard.type('new'); },
      'composed text':async page => { await all(page); await page.keyboard.insertText('new'); },
      'typing on the selected object':async page => {
        await page.keyboard.press('Escape');
        await page.locator('.fp-editing').waitFor({state:'detached'});
        await page.keyboard.type('new');
      },
      'typing after a selection with the mouse':async page => {
        const {x, y, width, height} = await page.locator('.fp-editing').boundingBox();
        await page.mouse.move(x + 1, y + 2);
        await page.mouse.down();
        await page.mouse.move(x + width / 2, y + height / 2, {steps:4});
        await page.mouse.move(x + width - 2, y + height - 2, {steps:4});
        await page.mouse.up();
        await page.keyboard.type('new');
      },
    };
    for (const kind of ['shape', 'table']) for (const [way, run] of Object.entries(ways)) {
      const service = await presentation();
      const box = shape('edited', '');
      const text = {...box.text, paragraphs};
      service.set({'slide:one':{...service.value('slide:one'), elements:[kind === 'shape' ? {...box, text}
        : {id:'edited', type:'table', x:100, y:100, w:300, h:80, rotation:0, opacity:1, colWidths:[300], borderColor:'#000000', borderWidth:1, rows:[{h:80, cells:[{text, fill:null}]}]}]}});
      const context = await member(service);
      const page = await context.newPage();
      await page.goto(address(service.id));
      await page.getByTestId('slide-host').locator('[data-eid=edited]' + (kind === 'table' ? ' td' : '')).dblclick();
      await page.locator('.fp-editing').waitFor();
      // Not a third click of the double click.
      await page.waitForTimeout(600);
      await run(page);
      const stored = () => { const [element] = service.value('slide:one').elements; return (kind === 'shape' ? element.text : element.rows[0].cells[0].text).paragraphs; };
      await eventually(() => assert.deepEqual(stored(), replaced), kind + ', ' + way, limit);
      await page.keyboard.press('Control+z');
      await eventually(() => assert.deepEqual(stored(), paragraphs), kind + ', ' + way + ', undone', limit);
      await context.close();
    }
  },
  async 'S26 every edit of text stores what is expected, in objects and table cells'() {
    const wrong = [];
    for (const kind of ['shape', 'table']) for (const [name, before] of Object.entries(texts)) {
      const cases = editsOf(before);
      for (let from = 0; from < cases.length; from += 30) wrong.push(...await edited(kind, name, before, cases.slice(from, from + 30)));
    }
    if (wrong.length) throw new Error(wrong.length + ' edits | ' + wrong.join(' | '));
  },
  async 'S28 looking at an object stores nothing, and a table row keeps its height'() {
    const service = await presentation();
    const {text} = shape('tall', 'Hello');
    const row = (h, content) => ({h, cells:[{text:{...text, paragraphs:[{runs:[{text:content}]}]}, fill:null}]});
    const table = {id:'table', type:'table', x:100, y:100, w:300, h:190, rotation:0, opacity:1, colWidths:[300], borderColor:'#000000', borderWidth:1, rows:[row(110, 'Tall'), row(80, 'Set')]};
    const fitted = {...shape('fitted', ''), x:500, h:90, text:{...text, autofit:'resize'}};
    const shrunk = {...shape('shrunk', ''), x:500, y:300, text:{...text, autofit:'shrink', fitScale:0.5}};
    const elements = [table, fitted, shrunk];
    service.set({'slide:one':{...service.value('slide:one'), elements}});
    const context = await member(service);
    const page = await context.newPage();
    await page.goto(address(service.id));
    const stage = page.getByTestId('slide-host');
    for (const id of ['table', 'fitted', 'shrunk']) {
      const place = stage.locator('[data-eid=' + id + ']' + (id === 'table' ? ' td' : '')).first();
      await place.click();
      await page.waitForTimeout(600);
      await place.dblclick();
      await page.locator('.fp-editing').waitFor();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
    }
    await page.waitForTimeout(3000);
    assert.deepEqual(service.writes, []);
    assert.deepEqual(service.value('slide:one').elements, elements);
    // Text that fits leaves the heights, and longer text makes only its own row higher.
    const heights = () => service.value('slide:one').elements[0].rows.map(({h}) => h);
    const words = () => service.value('slide:one').elements[0].rows[0].cells[0].text.paragraphs;
    await stage.locator('[data-eid=table] td').first().dblclick();
    await page.locator('.fp-editing').waitFor();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('!');
    await eventually(() => assert.equal(words()[0].runs[0].text, 'Tall!'), 'the text', limit);
    assert.deepEqual(heights(), [110, 80]);
    for (let line = 0; line < 6; line++) await page.keyboard.press('Enter');
    await eventually(() => { assert.equal(words().length, 7); assert.ok(heights()[0] > 130, 'row ' + heights()); assert.equal(heights()[1], 80); }, 'the higher row', limit);
  },
  async 'S29 the toolbar follows the caret and the selection'() {
    const service = await presentation();
    const box = shape('text', '');
    const paragraphs = [{runs:[{text:'First '}, {bold:true, text:'bold'}]}, {align:'right', runs:[{text:'Second'}]}, {list:'bullet', runs:[{text:'point'}]}];
    service.set({'slide:one':{...service.value('slide:one'), elements:[{...box, h:120, text:{...box.text, paragraphs}}]}});
    const context = await member(service);
    const page = await context.newPage();
    await page.goto(address(service.id));
    const [bold, bullets] = ['bold', 'bullets'].map(id => page.getByTestId(id));
    const shows = (button, on, what) => eventually(async () => assert.equal(await button.evaluate(node => node.classList.contains('on')), on), what);
    const stored = expected => eventually(() => assert.deepEqual(service.value('slide:one').elements[0].text.paragraphs, expected), 'the text', limit);
    const words = page.getByTestId('slide-host').locator('[data-eid=text] p');
    // The toolbar of a selected object may move the slide between two clicks.
    await words.last().locator('span').click();
    await page.waitForTimeout(600);
    await words.last().locator('span').dblclick();
    await page.locator('.fp-editing').waitFor();
    await shows(bullets, true, 'a point');
    await page.keyboard.press('Control+Home');
    await shows(bullets, false, 'the first line');
    await bullets.click();
    const listed = [{...paragraphs[0], list:'bullet'}, ...paragraphs.slice(1)];
    await stored(listed);
    await page.keyboard.press('Control+End');
    await shows(bold, false, 'plain text');
    await page.keyboard.press('Control+Home');
    for (let step = 0; step < 6; step++) await page.keyboard.press('ArrowRight');
    for (let step = 0; step < 4; step++) await page.keyboard.press('Shift+ArrowRight');
    await shows(bold, true, 'the bold word');
    await bold.click();
    await stored([{list:'bullet', runs:[{text:'First bold'}]}, ...paragraphs.slice(1)]);
    // The mouse as well.
    await page.locator('.fp-editing p').nth(1).locator('span').click();
    await shows(bullets, false, 'the second line');
  },
  async 'S30 the prompts of a new presentation are centered inside their boxes'() {
    const service = new Service();
    const context = await member(service);
    const page = await context.newPage();
    await page.goto(`${origin}/apps/example/${plugin}/`);
    await page.getByRole('button', {name:/^(New|Blank) presentation$/}).first().click();
    await eventually(() => assert.ok(service.id), 'the presentation', limit);
    await page.goto(address(service.id));
    const prompts = page.getByTestId('slide-host').locator('.fp-prompt');
    await eventually(async () => assert.equal(await prompts.count(), 2), 'the prompts', limit);
    const places = await prompts.evaluateAll(nodes => nodes.map(node => {
      const text = node.getBoundingClientRect(), box = node.closest('[data-eid]').getBoundingClientRect();
      return {wide:text.width > 50, inside:text.left >= box.left && text.right <= box.right && text.top >= box.top && text.bottom <= box.bottom,
        centered:Math.abs(text.left + text.right - box.left - box.right) < 4};
    }));
    assert.deepEqual(places, Array(2).fill({wide:true, inside:true, centered:true}));
  },
  async 'S31 the page answers during an export of large pictures'() {
    const service = await presentation();
    // Opaque, so that the PDF gets photographs, and one with a transparent part.
    const ids = ['a', 'b', 'c', 'd', 'clear'], files = [picture(2800, 2000, 255), picture(2800, 2000)];
    const parts = Object.fromEntries(ids.flatMap(id => [['asset:' + id, {id, mime:'image/png', w:2800, h:2000, name:id, chunks:1}],
      ['chunk:' + id + ':0', 'data:image/png;base64,' + files[id === 'clear' ? 1 : 0].toString('base64') ]]));
    service.set({...parts, meta:{...service.value('meta'), assetIds:ids}, 'slide:one':{...service.value('slide:one'), elements:ids.map((id, index) =>
      ({id:'image-' + id, assetId:id, type:'image', x:100 * index, y:20, w:280, h:200, rotation:0, opacity:1, crop:{l:0, t:0, r:0, b:0}, flipH:false, flipV:false,
        lockAspect:true, stroke:{color:null, width:1, dash:'solid'}}))}});
    const page = await (await member(service)).newPage();
    await page.goto(address(service.id));
    await eventually(async () => assert.equal(await page.getByTestId('slide-host').locator('canvas[data-ready]').count(), ids.length), 'the pictures', 30000);
    await page.evaluate(() => {
      let last = performance.now();
      window.longest = 0;
      setInterval(() => { window.longest = Math.max(window.longest, performance.now() - last); last = performance.now(); }, 10);
    });
    for (const format of ['pdf', 'pptx', 'odp']) {
      const download = page.waitForEvent('download', {timeout:60000});
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-download').hover();
      await page.evaluate(() => { window.longest = 0; });
      await page.getByTestId('download-' + format).click();
      await (await download).path();
      const longest = await page.evaluate(() => window.longest);
      console.log('     ' + format + ': the page stood still for ' + Math.round(longest) + ' ms at most');
      // The Shell reloads a page that stands still for two seconds. Many members have slower computers than this one.
      assert.ok(longest < 700, format + ': ' + Math.round(longest) + ' ms');
      await page.waitForTimeout(500);
      if (await page.getByRole('dialog').count()) await page.keyboard.press('Escape');
    }
  },
  async 'S32 the text of a LibreOffice presentation is visible after the import'() {
    const service = await presentation();
    const before = service.id;
    const page = await (await member(service)).newPage();
    await page.addInitScript(() => { window.follows = true; });
    page.on('filechooser', () => {});
    await page.goto(address(before));
    await page.locator('[data-testid=app][data-ready=true]').waitFor();
    // LibreOffice writes "0%" for text whose colour is automatic. Only draw:opacity is the opacity of a shape.
    const text = '<style:text-properties style:use-window-font-color="true" loext:opacity="0%"/>';
    const box = (style, y) => `<draw:frame ${style} svg:x="1cm" svg:y="${y}cm" svg:width="9cm" svg:height="2cm"><draw:text-box><text:p>Text ${y}</text:p></draw:text-box></draw:frame>`;
    const chooser = page.waitForEvent('filechooser');
    await page.keyboard.press('Control+o');
    await (await chooser).setFiles(lossyFile(`<style:default-style style:family="graphic">${text}</style:default-style>
      <style:style style:name="own" style:family="graphic">${text}</style:style>
      <style:style style:name="half" style:family="graphic"><style:graphic-properties draw:opacity="50%"/>${text}</style:style>`,
    box('', 1) + box('draw:style-name="own"', 4) + box('draw:style-name="half"', 7)));
    await page.waitForURL(url => url.pathname.includes('/presentation/') && !url.pathname.endsWith(before), {timeout:limit});
    for (const [y, expected] of [[1, 1], [4, 1], [7, 0.5]]) {
      const shown = page.getByTestId('slide-host').getByText('Text ' + y, {exact:true}).first();
      await shown.waitFor({timeout:limit});
      assert.equal(await shown.evaluate(node => { let opacity = 1; for (; node; node = node.parentElement) opacity *= getComputedStyle(node).opacity; return opacity; }), expected, 'Text ' + y);
    }
  },
  async 'S27 a new text box and a caret take text and formatting'() {
    const service = await presentation();
    service.set({'slide:one':{...service.value('slide:one'), elements:[]}});
    const context = await member(service);
    const page = await context.newPage();
    await page.goto(address(service.id));
    const boxes = () => service.value('slide:one').elements.map(({text}) => text.paragraphs);
    const add = async y => {
      await page.getByTestId('tool-text').click();
      const {x, y:top} = await page.getByTestId('slide-host').boundingBox();
      await page.mouse.click(x + 60, top + y);
      await page.locator('.fp-editing').waitFor();
    };
    await add(40);
    await page.keyboard.type('Hello');
    await page.keyboard.press('Escape');
    await add(120);
    await page.keyboard.press('Control+b');
    await page.keyboard.type('Bold');
    // Other applications get the text with its formatting.
    await page.evaluate(() => addEventListener('copy', event => { window.copied = ['text/plain', 'text/html'].map(type => event.clipboardData.getData(type)); }));
    await page.keyboard.press('Shift+ArrowLeft');
    await page.keyboard.press('Shift+ArrowLeft');
    await page.keyboard.press('Control+c');
    const [plain, markup] = await page.evaluate(() => window.copied);
    assert.equal(plain, 'ld');
    assert.match(markup, /font-weight:700[^>]*>ld</);
    await page.keyboard.press('Escape');
    await add(200);
    await page.keyboard.type('Item');
    await page.keyboard.press('Home');
    await page.getByTestId('bullets').click();
    await page.keyboard.press('Escape');
    await eventually(() => assert.deepEqual(boxes(), [[{runs:[{text:'Hello'}]}], [{runs:[{bold:true, text:'Bold'}]}], [{list:'bullet', runs:[{text:'Item'}]}]]), 'the text boxes', limit);
  },
};
let failed = 0;
const chosen = process.argv.slice(2);
try {
  for (const [name, run] of Object.entries(cases)) {
    if (chosen.length && !chosen.includes(name.split(' ')[0])) continue;
    try { await run(); console.log('PASS ' + name); } catch (error) { failed++; console.log('FAIL ' + name + ': ' + error.message.split('\n').slice(0, 14).join(' | ')); }
    await Promise.all(browser.contexts().map(context => context.close()));
  }
} finally { await browser.close(); }
process.exitCode = failed ? 1 : 0;
