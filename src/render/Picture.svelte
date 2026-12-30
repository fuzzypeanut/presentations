<script module lang="ts">
  declare const __FP_PRESENTATIONS_HOSTED__: boolean;
</script>

<script lang="ts">
  import { isEmbeddedRaster } from '../model/util';
  import { showPicture } from './picture';

  /** `width` is the width on the screen in device pixels. The hosted editor draws no larger than that. */
  let { src, alt = '', style, width }: { src: string; alt?: string; style: string; width: number } = $props();
  const hosted = typeof __FP_PRESENTATIONS_HOSTED__ !== 'undefined';
  let canvas = $state<HTMLCanvasElement>();
  let ready = $state(false);
  let failed = $state(false);

  $effect(() => {
    if (canvas) return showPicture(src, canvas, width, (shown) => { ready = true; failed = !shown; });
    failed = !isEmbeddedRaster(src);
  });
</script>

{#if hosted}
  <canvas bind:this={canvas} class="fp-picture" class:fp-img-missing={failed} role={alt ? 'img' : undefined} aria-label={alt || undefined} data-ready={ready || undefined} {style}></canvas>
{:else}
  <img src={isEmbeddedRaster(src) ? src : undefined} {alt} draggable="false" class="fp-picture" class:fp-img-missing={failed} onerror={() => (failed = true)} {style} />
{/if}
