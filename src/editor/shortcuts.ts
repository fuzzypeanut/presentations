/** Global keyboard shortcuts and system clipboard integration. */
import { tick } from 'svelte';
import { ed } from './store.svelte';
import * as A from './actions';
import { contentHtml, isContent, tableText } from '../model/content';
import { isUnknown } from '../model/unknown';
import { editContent } from './contents';

const CLIP_TYPE = 'application/x-fp-slides';

function isFormField(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || !el.closest) return false;
  if (ed.textRoot && ed.textRoot.contains(el)) return false;
  return !!el.closest('input, textarea, select, [contenteditable="true"]');
}

function inTextEditor(t: EventTarget | null): boolean {
  return !!ed.textRoot && !!t && ed.textRoot.contains(t as Node);
}

function overlayOpen(): boolean {
  return !!(ed.presenting || ed.dialog || ed.menu || ed.preview);
}

function goRelativeSlide(delta: number) {
  const i = Math.max(0, Math.min(ed.doc.slides.length - 1, ed.slideIndex + delta));
  ed.goToSlide(ed.doc.slides[i].id);
}

/** Selects the next object. After the last one it keeps the selection, for the toolbar, and returns false. */
function cycleSelection(delta: number): boolean {
  const els = ed.elements.filter((e) => !isUnknown(e));
  const cur = ed.selection.length ? els.findIndex((e) => e.id === ed.selection[ed.selection.length - 1]) : delta > 0 ? -1 : els.length;
  const next = els[cur + delta];
  if (next) ed.select([next.id]);
  return !!next;
}

const canvas = () => document.querySelector<HTMLElement>('[data-testid="canvas"]');
/** Keys that edit the selected object belong to it only here. A focused button or list keeps its own (WCAG 2.1.1, 2.1.4). */
const onCanvas = (target: EventTarget | null) => target === document.body || !!canvas()?.contains(target as Node | null);
/** Keys that remove, move or deselect: on the canvas or in the slide list, and not while a menu or popover is open. */
const onSelection = (target: EventTarget | null) =>
  !document.querySelector('.menubar-pop, .present-pop, .popover-body') &&
  (onCanvas(target) || (ed.focusArea === 'slides' && !!document.querySelector('[data-testid="slide-list"] [role="listbox"]')?.contains(target as Node | null)));

/** Text formatting shortcuts shared by text editing and object selection. */
function textShortcut(e: KeyboardEvent): boolean {
  const mod = e.ctrlKey || e.metaKey;
  const run = (fn: () => void) => {
    e.preventDefault();
    fn();
    return true;
  };
  if (e.altKey && e.shiftKey && !mod && e.code === 'Digit5') return run(() => A.toggleStyle('strike'));
  if (!mod || e.altKey || e.shiftKey) return false;
  switch (e.key) {
    case '.':
      return run(() => A.formatText({ baseline: ed.textStyle.baseline === 'super' ? null : 'super' }));
    case ',':
      return run(() => A.formatText({ baseline: ed.textStyle.baseline === 'sub' ? null : 'sub' }));
    case ']':
      return run(() => A.indent(1));
    case '[':
      return run(() => A.indent(-1));
    case '\\':
      return run(() => A.clearFormatting());
  }
  return false;
}

export function handleKeydown(e: KeyboardEvent) {
  if (overlayOpen()) return;
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key;
  const lower = key.length === 1 ? key.toLowerCase() : key;
  const target = e.target;

  // Shortcuts that work everywhere in the editor (even in fields).
  if (mod && !e.shiftKey && lower === 's') {
    e.preventDefault();
    A.saveNow().then(() => A.saveVersion('Saved with Ctrl+S'));
    return;
  }
  if (mod && lower === 'p' && !e.shiftKey) {
    e.preventDefault();
    A.printDoc();
    return;
  }
  if (mod && key === 'Enter') {
    e.preventDefault();
    if (e.altKey) A.present('presenter');
    else A.present('show', e.shiftKey);
    return;
  }
  if (mod && !e.shiftKey && lower === 'o') {
    e.preventDefault();
    A.openFile();
    return;
  }
  if (key === 'F6' && !mod && !e.shiftKey && !e.altKey && (target === document.body || document.querySelector('.app-shell')?.contains(target as Node | null))) {
    // To the toolbar and back with the same selection, or to the same place in the text.
    e.preventDefault();
    if (onCanvas(target) || inTextEditor(target)) document.querySelector<HTMLElement>('.toolbar button:not(:disabled)')?.focus();
    else if (!ed.focusText()) canvas()?.focus({ preventScroll: true });
    return;
  }
  if (key === 'F5' && !mod) {
    e.preventDefault();
    A.present('show', !e.shiftKey);
    return;
  }
  if (mod && e.altKey && (key === '=' || key === '+' || key === '-')) {
    e.preventDefault();
    A.zoomBy(key === '-' ? 0.8 : 1.25);
    return;
  }
  if (mod && (key === '/' || key === '?')) {
    e.preventDefault();
    ed.dialog = { kind: 'shortcuts' };
    return;
  }
  if (isFormField(target)) return;

  const editingText = inTextEditor(target);

  if (mod && (lower === 'z' || lower === 'y')) {
    e.preventDefault();
    if (lower === 'y' || e.shiftKey) ed.redo();
    else ed.undo();
    return;
  }

  if ((editingText || ed.selection.length) && textShortcut(e)) return;

  if (editingText) {
    if (key === 'Escape') {
      e.preventDefault();
      const id = ed.editing?.id;
      ed.endEdit();
      if (id) ed.select([id]);
      (document.querySelector('[data-testid="canvas"]') as HTMLElement | null)?.focus({ preventScroll: true });
      return;
    }
    if (mod && !e.altKey) {
      const map: Record<string, () => void> = {
        b: () => A.toggleStyle('bold'),
        i: () => A.toggleStyle('italic'),
        u: () => A.toggleStyle('underline'),
        k: () => (ed.dialog = { kind: 'link' }),
      };
      if (!e.shiftKey && map[lower]) {
        e.preventDefault();
        map[lower]();
        return;
      }
      if (e.shiftKey) {
        const code = e.code;
        const shiftMap: Record<string, () => void> = {
          KeyL: () => A.formatParagraph({ align: 'left' }),
          KeyE: () => A.formatParagraph({ align: 'center' }),
          KeyR: () => A.formatParagraph({ align: 'right' }),
          KeyJ: () => A.formatParagraph({ align: 'justify' }),
          KeyX: () => A.toggleStyle('strike'),
          Digit7: () => A.toggleList('number'),
          Digit8: () => A.toggleList('bullet'),
          Period: () => A.formatText({ size: Math.min(400, Math.round((ed.textStyle.size ?? 18) * 1.1 + 1)) }),
          Comma: () => A.formatText({ size: Math.max(1, Math.round((ed.textStyle.size ?? 18) / 1.1 - 1)) }),
        };
        if (shiftMap[code]) {
          e.preventDefault();
          shiftMap[code]();
          return;
        }
      }
    }
    if (key === 'Tab') {
      const el = ed.editingElement;
      if (el?.type === 'table' && ed.editing?.cell) {
        e.preventDefault();
        const cols = el.colWidths.length;
        const [r, c] = ed.editing.cell;
        let idx = r * cols + c + (e.shiftKey ? -1 : 1);
        idx = Math.max(0, Math.min(el.rows.length * cols - 1, idx));
        ed.beginEdit(el.id, [Math.floor(idx / cols), idx % cols], true);
        return;
      }
      if (ed.paragraph?.list) {
        e.preventDefault();
        A.indent(e.shiftKey ? -1 : 1);
        return;
      }
    }
    return; // let the browser type
  }

  // Canvas / slide list shortcuts.
  const slidesFocus = ed.focusArea === 'slides';
  if (mod && !e.altKey) {
    const map: Record<string, () => void> = {
      a: () => (slidesFocus ? (ed.selectedSlideIds = ed.doc.slides.map((s) => s.id)) : A.selectAll()),
      d: () => A.duplicateSelection(),
      m: () => A.newSlide(),
      k: () => ed.selection.length && (ed.dialog = { kind: 'link' }),
      b: () => A.toggleStyle('bold'),
      i: () => A.toggleStyle('italic'),
      u: () => A.toggleStyle('underline'),
      '=': () => A.zoomBy(1.25),
      '+': () => A.zoomBy(1.25),
      '-': () => A.zoomBy(0.8),
      '0': () => A.setZoom(null),
    };
    if (!e.shiftKey && map[lower]) {
      e.preventDefault();
      map[lower]();
      return;
    }
    if (key === 'ArrowUp' || key === 'ArrowDown') {
      e.preventDefault();
      if (slidesFocus) A.moveSelectedSlides(key === 'ArrowUp' ? -1 : 1);
      else A.order(key === 'ArrowUp' ? (e.shiftKey ? 'front' : 'forward') : e.shiftKey ? 'back' : 'backward');
      return;
    }
    if (e.shiftKey && ed.selection.length) {
      const code = e.code;
      const m: Record<string, () => void> = {
        KeyL: () => A.formatParagraph({ align: 'left' }),
        KeyE: () => A.formatParagraph({ align: 'center' }),
        KeyR: () => A.formatParagraph({ align: 'right' }),
        Digit7: () => A.toggleList('number'),
        Digit8: () => A.toggleList('bullet'),
      };
      if (m[code]) {
        e.preventDefault();
        m[code]();
        return;
      }
    }
  }
  if (mod && e.altKey && e.code === 'KeyG') {
    e.preventDefault();
    if (e.shiftKey) A.ungroupSel();
    else A.groupSel();
    return;
  }
  if (mod && e.altKey && e.code === 'KeyM') {
    e.preventDefault();
    A.newSlide();
    return;
  }
  if (mod) return;

  if (key === 'Escape' && !document.querySelector('.menubar-pop, .present-pop, .popover-body') && (ed.tool.kind !== 'select' || ed.cropping)) {
    // Started from the toolbar, so it can be stopped there too.
    if (ed.tool.kind !== 'select') ed.tool = { kind: 'select' };
    else ed.cropping = null;
    return;
  }
  if (key !== 'Tab' && !onSelection(target)) return;
  if (key === 'Delete' || key === 'Backspace') {
    e.preventDefault();
    if (slidesFocus) A.deleteSlides();
    else A.deleteSelection();
    return;
  }
  if (key === 'Escape') {
    ed.select([]);
    return;
  }
  if (slidesFocus) return; // the slide list handles its own arrows

  if (key.startsWith('Arrow')) {
    e.preventDefault();
    const step = e.shiftKey ? 10 : e.altKey ? 0.5 : 1;
    if (ed.selection.length) {
      const dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0;
      const dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0;
      A.nudge(dx, dy);
    } else goRelativeSlide(key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1);
    return;
  }
  if (key === 'PageDown' || key === 'PageUp') {
    e.preventDefault();
    goRelativeSlide(key === 'PageUp' ? -1 : 1);
    return;
  }
  if (key === 'Tab') {
    // On the canvas, Tab goes through the objects and then leaves. Everywhere else it is the browser's (WCAG 2.1.2).
    if (onCanvas(target) && (target !== document.body || ed.selection.length) && cycleSelection(e.shiftKey ? -1 : 1)) e.preventDefault();
    return;
  }
  if (!onCanvas(target)) return;
  const one = ed.selected.length === 1 ? ed.selected[0] : null;
  if (!one || one.locked) return;
  if (key === 'Enter' || key === 'F2') {
    if (one.type === 'shape' || one.type === 'table') {
      e.preventDefault();
      ed.beginEdit(one.id, null, true);
    } else if (one.type === 'image') ed.cropping = one.id;
    else if (one.type === 'chart') ed.dialog = { kind: 'chartData', data: { id: one.id } };
    else if (isContent(one)) {
      e.preventDefault();
      editContent(one);
    }
    return;
  }
  // Typing with a shape selected replaces its text (like other editors).
  if (key.length === 1 && !e.altKey && (one.type === 'shape' || one.type === 'table')) {
    e.preventDefault();
    ed.beginEdit(one.id, null, true);
    tick().then(() => tick()).then(() => {
      ed.replaceAllText(key);
    });
  }
}

export function handleCopy(e: ClipboardEvent, cut = false) {
  // The text editor has handled it already. Its place may be new then, so the target tells nothing.
  if (e.defaultPrevented || overlayOpen() || isFormField(e.target) || inTextEditor(e.target)) return;
  if (ed.focusArea === 'notes') return;
  // The event names the place of the text selection, not the focused button.
  if (cut && !onSelection(document.activeElement)) return;
  const payload = cut ? A.cut() : A.copy();
  if (!payload || !e.clipboardData) return;
  e.preventDefault();
  e.clipboardData.setData(CLIP_TYPE, payload);
  const texts = ed.focusArea === 'slides' ? [] : collectText(payload);
  e.clipboardData.setData('text/plain', texts.join('\n') || ' ');
  const html = (JSON.parse(payload).elements ?? []).map(contentHtml).join('');
  if (html) e.clipboardData.setData('text/html', html);
}

function collectText(payload: string): string[] {
  try {
    const clip = JSON.parse(payload);
    const out: string[] = [];
    for (const el of clip.elements ?? []) {
      if (el.type === 'shape') out.push(el.text.paragraphs.map((p: any) => p.runs.map((r: any) => r.text).join('')).join('\n'));
      // Of a live one, others get only the description.
      else if (isContent(el)) out.push(el.table ? tableText(el.table) : el.alt);
    }
    return out.filter(Boolean);
  } catch {
    return [];
  }
}

export async function handlePaste(e: ClipboardEvent) {
  if (e.defaultPrevented || overlayOpen() || isFormField(e.target) || inTextEditor(e.target)) return;
  if (ed.focusArea === 'notes') return;
  const dt = e.clipboardData;
  if (!dt) return;
  e.preventDefault();
  const json = dt.getData(CLIP_TYPE);
  if (json) {
    A.paste(json);
    return;
  }
  const text = dt.getData('text/plain');
  // Before the pictures: Excel and LibreOffice add a picture of the cells.
  if (A.pasteTables(dt.getData('text/html'), !!text.trim())) return;
  const files = [...dt.files].filter((f) => f.type.startsWith('image/'));
  if (files.length) {
    for (const f of files) await A.insertImageBlob(f, f.name || 'Pasted image');
    return;
  }
  if (text.trim()) {
    if (/^https?:\/\/\S+\.(png|jpe?g|gif|webp|svg)(\?\S*)?$/i.test(text.trim())) return void A.insertImageFromUrl(text.trim());
    A.pastePlainText(text);
    return;
  }
  A.paste();
}

/**
 * A click on a button of the editor's bars and panels leaves the focus where it was, so that the canvas keys keep working.
 * A field gives its focus up instead, which stores its value.
 */
function keepFocus(e: MouseEvent) {
  const button = (e.target as Element | null)?.closest?.('button');
  if (!button?.closest('.titlebar, .toolbar, .collaboration, .workspace, .statusbar') || button.closest('.popover-body')) return;
  if (isFormField(document.activeElement)) (document.activeElement as HTMLElement).blur();
  e.preventDefault();
}

export function installShortcuts(): () => void {
  const kd = (e: KeyboardEvent) => handleKeydown(e);
  const cp = (e: ClipboardEvent) => handleCopy(e);
  const ct = (e: ClipboardEvent) => handleCopy(e, true);
  const ps = (e: ClipboardEvent) => void handlePaste(e);
  // The toolbar shows, and its buttons change, the text at the present caret or selection.
  const sc = () => ed.updateTextRange();
  window.addEventListener('keydown', kd);
  document.addEventListener('selectionchange', sc);
  // Before the buttons' own handlers, some of which stop the event.
  document.addEventListener('mousedown', keepFocus, true);
  document.addEventListener('copy', cp);
  document.addEventListener('cut', ct);
  document.addEventListener('paste', ps);
  return () => {
    window.removeEventListener('keydown', kd);
    document.removeEventListener('selectionchange', sc);
    document.removeEventListener('mousedown', keepFocus, true);
    document.removeEventListener('copy', cp);
    document.removeEventListener('cut', ct);
    document.removeEventListener('paste', ps);
  };
}
