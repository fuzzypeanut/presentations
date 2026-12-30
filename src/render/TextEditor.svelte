<script lang="ts">
  import { onMount } from 'svelte';
  import type { Paragraph, TextBody, Theme } from '../model/types';
  import { caretAtEnd, domToTextPos, isCollapsed, orderRange, paragraphsFromDom, paraText, plainText, replaceText, setTextHtml, sliceText, SOFT_BREAK, textBodyToHtml, textPosToDom, type TextRange } from '../model/text';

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
    if (sel && selectAll) sel.selectAllChildren(root);
    else if (sel) caretAtEnd(root, sel);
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

  /**
   * Each browser changes the paragraphs in its own way, and loses formatting or whole paragraphs. So the editor makes every
   * change itself that touches more than the text inside one paragraph. The browser only types and deletes characters in a
   * paragraph that has text before and after that.
   */
  function handleBeforeInput(e: InputEvent) {
    if (e.isComposing || !e.cancelable) return;
    const remove = e.inputType.startsWith('delete');
    const lines = remove ? [''] : e.inputType === 'insertText' && e.data ? [e.data] : e.inputType === 'insertParagraph' ? ['', ''] : e.inputType === 'insertLineBreak' ? [SOFT_BREAK] : null;
    let range = selected();
    if (!lines || !range) return;
    if (isCollapsed(range)) {
      const current = paragraphsFromDom(root);
      const { p, o } = range.start;
      const length = paraText(current[p]).length;
      if (remove) {
        const back = !e.inputType.endsWith('Forward');
        if (o === (back ? 0 : length)) {
          const other = back ? p - 1 : p + 1;
          if (!current[other]) return e.preventDefault();
          range = orderRange({ start: range.start, end: { p: other, o: back ? paraText(current[other]).length : 0 } });
        } else {
          const target = textRange(e.getTargetRanges()[0]);
          if (!target || target.start.p === target.end.p && target.end.o - target.start.o < length) return;
          range = target;
        }
      } else if (e.inputType === 'insertText' && length && window.getSelection()?.anchorNode !== root) return;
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
    if (range) replace(withoutLastBreak(range), text.split(/\r\n?|\n/));
  }

  /** Browsers put an empty line between two paragraphs, which would come back as a paragraph. */
  function handleCopy(e: ClipboardEvent) {
    const range = selected();
    if (!range || isCollapsed(range) || !e.clipboardData) return;
    e.preventDefault();
    const copied = { ...body, paragraphs: sliceText(paragraphsFromDom(root), range) };
    e.clipboardData.setData('text/plain', plainText(copied));
    e.clipboardData.setData('text/html', textBodyToHtml(copied, { theme }));
    if (e.type === 'cut') replace(range, ['']);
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
  oncopy={handleCopy}
  oncut={handleCopy}
  ondrop={handleDrop}
></div>
