/** Actions on content of other applications (PRD 0101). */
import { tick } from 'svelte';
import { contentInterface, contentMajor, type Content, type ContentProvider } from '../../../sdk-typescript/src/content';
import { isContent as isAnswer, problemText } from '../../../sdk-typescript/src/content-sources';
import * as C from '../model/commands';
import { contentOrigin, fixedCopy, isContent, newSize } from '../model/content';
import type { ContentElement } from '../model/types';
import { uid } from '../model/util';
import { contents } from '../render/contents.svelte';
import { fitsSlide, saveNow } from './actions';
import { roomForContents } from './liveContent';
import { ed, type MenuItem } from './store.svelte';

/** What the dialog asks before content goes into the presentation. */
export interface ContentRequest {
  mode: 'insert' | 'refresh' | 'fix' | 'edit';
  source: string;
  /** Missing when only the description changes. */
  content?: Content;
  /** Whether the member can choose live content. */
  live: boolean;
  alt: string;
  submit(answer: { live: boolean; alt: string }): void;
}

/** Returns to the slide when a menu item, the picker or a dialog that had the focus is gone. */
function refocus() {
  void tick().then(() => {
    if (!document.activeElement || document.activeElement === document.body) document.querySelector<HTMLElement>('[data-testid="canvas"]')?.focus({ preventScroll: true });
  });
}

const ask = (request: ContentRequest) => { ed.dialog = { kind: 'content', data: { request } }; };

export async function insertFrom(provider: ContentProvider) {
  const { host } = contents;
  const { ref } = ed;
  const { id } = ed.doc;
  if (!host || ed.readOnly || ref.kind !== 'slide') return;
  ed.endEdit();
  const stop = (text?: string) => {
    if (text) ed.toast(text, 'error');
    refocus();
  };
  let choice: Awaited<ReturnType<typeof host.pick>>;
  try {
    choice = await host.pick(provider.pluginId);
  } catch {
    return stop(`${provider.name} could not be opened. Try again.`);
  }
  if (!choice) return stop();
  const { reference } = choice;
  const content = await contents.read({ provider: provider.pluginId, reference });
  if (ed.doc.id !== id) return;
  if (!isAnswer(content)) return stop('Nothing was inserted. ' + problemText(content));
  const { fields, asset } = fixedCopy(content, uid('asset'));
  const size = newSize(asset ? { asset, scale: fields.picture!.scale } : { table: fields.table! }, ed.doc.size, contentOrigin({ live: choice.live, source: provider.name }, content));
  if (!size) return stop('Nothing was inserted. This table is too large to be read on a slide. Choose fewer cells.');
  ask({
    mode: 'insert', source: provider.name, content, live: choice.live, alt: content.alt,
    submit({ live, alt }) {
      const element: ContentElement = {
        id: uid('el'), type: 'content', x: (ed.doc.size.w - size.w) / 2, y: (ed.doc.size.h - size.h) / 2, ...size, rotation: 0, opacity: 1,
        interface: contentInterface, major: contentMajor, provider: provider.pluginId, source: provider.name, reference, alt,
        ...(live ? { live, title: null, takenAt: null, outdated: false, table: null, picture: null } : fields),
      };
      if (!roomForContents([element])) return;
      if (!fitsSlide(ref.id, element)) return ed.toast('Nothing was inserted. This content is too large for one slide.', 'error');
      if (!ed.exec('Insert content', (d) => {
        if (asset && !live) C.addAsset(asset)(d);
        C.addElements(ref, [element])(d);
      })) return;
      if (ed.ref.id === ref.id) ed.select([element.id]);
    },
  });
}

/** Changes the element after the member has answered. Others can edit in the meantime. */
function change(mode: 'refresh' | 'fix' | 'edit', e: ContentElement, content?: Content) {
  const { ref } = ed;
  ask({
    mode, source: e.source, content, live: false, alt: e.alt,
    submit({ alt }) {
      const present = ed.ref.id === ref.id && ed.elements.find((other) => other.id === e.id);
      if (!present || !isContent(present) || present.reference !== e.reference) return ed.toast('Nothing was changed, because the content is no longer there.', 'error');
      if (ed.readOnly || present.locked) return ed.toast('Nothing was changed, because the content is locked now.', 'error');
      const copy = content && fixedCopy(content, uid('asset'));
      if (copy && !fitsSlide(ref.id, { ...present, ...copy.fields }, present)) return ed.toast('Nothing was changed. This content is too large for one slide.', 'error');
      const changed = ed.exec(mode === 'refresh' ? 'Refresh content' : mode === 'fix' ? 'Store a fixed copy' : 'Change description', (d) => {
        if (copy?.asset) C.addAsset(copy.asset)(d);
        C.updateElements(ref, [e.id], (element) => { Object.assign(element, copy?.fields, { alt }); })(d);
      });
      if (changed && mode !== 'edit') ed.toast(mode === 'refresh' ? 'Content refreshed.' : 'A fixed copy was stored.');
    },
  });
}

export function editContent(e: ContentElement) {
  if (!ed.readOnly && !e.locked) change('edit', e);
}

/** Reads the content again. A fixed copy changes only after the member has seen who can read it. */
export async function refreshContent(e: ContentElement, fix = false) {
  const { id } = ed.doc;
  refocus();
  if (e.live && !fix) {
    const reading = await contents.refresh(e);
    return ed.toast(isAnswer(reading) ? 'Content refreshed.' : problemText(reading), isAnswer(reading) ? 'info' : 'error');
  }
  if (ed.readOnly) return;
  const content = await contents.read(e);
  if (ed.doc.id !== id) return;
  if (!isAnswer(content)) return ed.toast('The content was not refreshed. ' + problemText(content), 'error');
  // The member can have gone on to another object or slide.
  if (ed.selected.length === 1 && ed.selected[0].id === e.id) change(fix ? 'fix' : 'refresh', e, content);
}

export async function openSource(e: ContentElement) {
  const { host } = contents;
  if (!host) return;
  if (!(await saveNow()) || ed.saveState === 'error') return ed.toast('The source was not opened, because the changes could not be saved.', 'error');
  try {
    if (!(await host.open(e.provider, e.reference))) ed.toast('The source is not available.', 'error');
  } catch {
    // Saving took so long that the browser no longer counts the click.
    ed.toast('Everything is saved. Open the source again.');
  }
}

export function selectedContent(): ContentElement | undefined {
  const [one, other] = ed.selected;
  return one && !other && isContent(one) ? one : undefined;
}

/** Readers can refresh live content and open the source too. */
export function contentItems(e: ContentElement): MenuItem[] {
  const gone = contents.available(e) === false;
  const fixed = ed.readOnly || !!e.locked;
  return [
    { label: 'Refresh', action: () => void refreshContent(e), disabled: gone || (!e.live && fixed), testId: 'content-refresh' },
    ...(e.live ? [{ label: 'Store a fixed copy', action: () => void refreshContent(e, true), disabled: gone || fixed, testId: 'content-fix' }] : []),
    { label: 'Description', action: () => editContent(e), disabled: fixed, testId: 'content-edit' },
    { label: 'Open in ' + e.source, action: () => void openSource(e), disabled: gone, testId: 'content-open' },
  ];
}

/** For the menu Insert. Nothing in the application that runs alone. */
export function providerItems(): MenuItem[] {
  if (!contents.host) return [];
  const { offered } = contents;
  if (!offered) void contents.find(); // The first time can have failed.
  const submenu: MenuItem[] = !offered ? [{ label: 'Loading…', disabled: true }]
    : offered.length ? offered.map((provider) => ({ label: provider.name, action: () => void insertFrom(provider), disabled: ed.readOnly || ed.mode === 'master' }))
      : [{ label: 'No application offers content', disabled: true }];
  return [{ label: 'From another application', submenu, testId: 'insert-from' }];
}
