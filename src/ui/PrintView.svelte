<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { ed } from '../editor/store.svelte';
  import { contents } from '../render/contents.svelte';
  import SlideView from '../render/SlideView.svelte';

  /** Rendered only while printing, so hundreds of slides cost nothing otherwise. */
  let active = $state(false);
  let withNotes = $state(false);
  let includeHidden = $state(false);

  const slides = $derived(active ? ed.doc.slides.filter((s) => includeHidden || !s.hidden) : []);
  const W = $derived(ed.doc.size.w);
  const H = $derived(ed.doc.size.h);
  const pageCss = $derived(
    withNotes ? '@page { size: 8.5in 11in; margin: 0.5in; }' : `@page { size: ${Number(W)}px ${Number(H)}px; margin: 0; }`,
  );
  /** Nothing around the slides is printed or takes space, also not the frame of the workspace. */
  const onlySlides = `@media print {
    body :not(:has(.print-root), .print-root, .print-root *) { display: none !important; }
    body, body :has(.print-root) {
      display: block !important; position: static !important; width: auto !important; height: auto !important; min-height: 0 !important;
      max-width: none !important; overflow: visible !important; margin: 0 !important; padding: 0 !important; border: 0 !important;
    }
  }`;

  // An adopted sheet, because the Shell's content security policy refuses style elements. Only numbers go into it.
  $effect(() => {
    if (!active) return;
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(pageCss + onlySlides);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    return () => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((other) => other !== sheet);
    };
  });

  async function waitForImages() {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('.print-root img')];
    await Promise.all(imgs.map((i) => (i.complete ? null : new Promise((r) => { i.onload = i.onerror = r; }))));
    while (document.querySelector('.print-root canvas:not([data-ready])')) await new Promise((r) => setTimeout(r, 50));
    await document.fonts?.ready;
  }

  onMount(() => {
    const go = async (e: Event) => {
      const d = (e as CustomEvent).detail ?? {};
      withNotes = !!d.notes;
      includeHidden = !!d.includeHidden;
      active = true;
      await tick();
      await waitForImages();
      // Everything was read before. Something can have been dropped since, or come in from another member.
      if (document.querySelector('.print-root [aria-busy=true]')) {
        after();
        return ed.toast('Nothing was printed, because content of another application is loading again. Try again.', 'error');
      }
      window.print();
    };
    const after = () => {
      active = false;
      contents.leave();
    };
    window.addEventListener('fp-print', go);
    window.addEventListener('afterprint', after);
    return () => {
      window.removeEventListener('fp-print', go);
      window.removeEventListener('afterprint', after);
    };
  });
</script>

{#if active}
  <div class="print-root" aria-hidden="true">
    {#each slides as s, i (s.id)}
      {#if withNotes}
        <div class="print-page notes-page">
          <div class="num">Slide {ed.doc.slides.indexOf(s) + 1}</div>
          <div class="slide-box"><SlideView doc={ed.doc} slide={s} width={720} density={2} /></div>
          <div class="notes">{s.notes}</div>
        </div>
      {:else}
        <div class="print-page" style="width:{W}px;height:{H}px">
          <SlideView doc={ed.doc} slide={s} width={W} density={2} />
        </div>
      {/if}
    {/each}
  </div>
{/if}

<style>
  .notes-page {
    font-family: Roboto, Arial, sans-serif;
    color: #202124;
  }
  .num {
    font-size: 11px;
    margin-bottom: 6px;
    color: #5f6368;
  }
  .slide-box {
    border: 1px solid #ccc;
    width: 720px;
  }
  .notes {
    white-space: pre-wrap;
    font-size: 13px;
    line-height: 1.5;
    margin-top: 18px;
  }
  @media print {
    .print-page {
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
  }
</style>
