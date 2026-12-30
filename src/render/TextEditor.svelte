<script lang="ts">
  import { onMount } from 'svelte';
  import type { Paragraph, TextBody, Theme } from '../model/types';
  import { domToTextPos, isCollapsed, orderRange, paragraphsFromDom, paraText, replaceText, setTextHtml, SOFT_BREAK, textBodyToHtml, textPosToDom, type TextRange } from '../model/text';

  let {
    body,
    theme,
    selectAll = false,
    onready,
    oninput,
  }: {
    body: TextBody;
    theme: Theme;
    selectAll?: boolean;
    onready?: (root: HTMLElement) => void;
    oninput?: (paragraphs: Paragraph[]) => void;
  } = $props();

  let root: HTMLDivElement;

  onMount(() => {
    setTextHtml(root, textBodyToHtml(body, { theme }));
    root.focus({ preventScroll: true });
    const sel = window.getSelection();
    if (sel) {
      const r = document.createRange();
      r.selectNodeContents(root);
      if (!selectAll) r.collapse(false);
      sel.removeAllRanges();
      sel.addRange(r);
    }
    onready?.(root);
  });

  function handleInput() {
    oninput?.(paragraphsFromDom(root));
  }

  function textRange(r: { startContainer: Node; startOffset: number; endContainer: Node; endOffset: number } | undefined): TextRange | null {
    if (!r || !root.contains(r.startContainer) || !root.contains(r.endContainer)) return null;
    const start = domToTextPos(root, r.startContainer, r.startOffset);
    const end = domToTextPos(root, r.endContainer, r.endOffset);
    return start && end && orderRange({ start, end });
  }

  function selected(): TextRange | null {
    const sel = window.getSelection();
    return textRange(sel?.rangeCount ? sel.getRangeAt(0) : undefined);
  }

  /** Browsers drop the formatting, and Firefox also the paragraphs, when all text of them is replaced or removed. */
  function replace(range: TextRange, lines: string[]) {
    const next = replaceText(paragraphsFromDom(root), range, lines);
    setTextHtml(root, textBodyToHtml({ ...body, paragraphs: next.paragraphs }, { theme }));
    const { node, offset } = textPosToDom(root, next.caret);
    window.getSelection()?.collapse(node, offset);
    oninput?.(next.paragraphs);
  }

  /** A triple click in Chromium also selects the end of the paragraph. It stays when other text comes. */
  function withoutLastBreak(range: TextRange): TextRange {
    if (range.start.o || range.end.o || isCollapsed(range)) return range;
    const p = range.end.p - 1;
    return { start: range.start, end: { p, o: paraText(paragraphsFromDom(root)[p]).length } };
  }

  function handleBeforeInput(e: InputEvent) {
    if (e.isComposing || !e.cancelable) return;
    const remove = e.inputType.startsWith('delete');
    const lines = remove ? [''] : e.inputType === 'insertText' && e.data ? [e.data] : e.inputType === 'insertParagraph' ? ['', ''] : e.inputType === 'insertLineBreak' ? [SOFT_BREAK] : null;
    let range = selected();
    if (!lines || !range) return;
    if (isCollapsed(range)) {
      // The browser handles a caret, unless the last character of a paragraph goes.
      range = remove ? textRange(e.getTargetRanges()[0]) : null;
      const current = paragraphsFromDom(root);
      // Firefox removes the paragraph itself when there is nothing else to remove.
      if (remove && current.length === 1 && !paraText(current[0])) return e.preventDefault();
      if (!range || isCollapsed(range)) return;
      const { paragraphs, caret } = replaceText(current, range, lines);
      if (paraText(paragraphs[caret.p])) return;
    } else if (!remove) range = withoutLastBreak(range);
    e.preventDefault();
    replace(range, lines);
  }

  function handleCompositionStart() {
    const range = selected();
    if (range && !isCollapsed(range)) replace(range, ['']);
  }

  function handlePaste(e: ClipboardEvent) {
    // Paste as plain text so foreign HTML never enters the model.
    const text = e.clipboardData?.getData('text/plain');
    if (text === undefined) return;
    e.preventDefault();
    if (!text) return;
    const range = selected();
    if (range && !isCollapsed(range)) replace(withoutLastBreak(range), text.split(/\r?\n/));
    else document.execCommand('insertText', false, text.replace(/\r\n/g, '\n'));
  }

  function handleDrop(e: DragEvent) {
    e.preventDefault();
  }
</script>

<div
  bind:this={root}
  class="fp-text-content fp-editing"
  contenteditable="true"
  role="textbox"
  aria-multiline="true"
  tabindex="0"
  spellcheck="true"
  onbeforeinput={handleBeforeInput}
  oncompositionstart={handleCompositionStart}
  oninput={handleInput}
  onpaste={handlePaste}
  ondrop={handleDrop}
></div>
