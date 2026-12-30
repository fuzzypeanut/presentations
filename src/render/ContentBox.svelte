<script lang="ts">
  /* A table or picture of another application (PRD 0101). Nothing of the provider runs here: its texts are drawn as text. */
  import { asOf, isContent as isAnswer } from '../../../sdk-typescript/src/content-sources';
  import { CELL_INSETS, contentName, fitTable, innerHeight, NOTE_HEIGHT, type Shown } from '../model/content';
  import type { Asset, ContentElement, Theme } from '../model/types';
  import { cssFontFamily, resolveColor, resolveFont } from '../model/util';
  import { contents, liveContent } from './contents.svelte';
  import Picture from './Picture.svelte';

  let { el, theme, assets, density, flip }: { el: ContentElement; theme: Theme; assets: Record<string, Asset>; density: number; flip: string } = $props();

  const reading = $derived(el.live ? contents.reading(el) : undefined);
  const about = $derived(!el.live ? { title: el.title!, takenAt: el.takenAt!, outdated: el.outdated }
    : reading && isAnswer(reading) ? { title: reading.name, takenAt: reading.takenAt, outdated: reading.outdated } : undefined);
  const shown = $derived.by((): Shown | string | undefined => {
    if (reading) return liveContent(el, reading);
    if (el.table) return { table: el.table };
    const asset = el.picture && assets[el.picture.assetId];
    return asset ? { asset, scale: el.picture!.scale } : undefined;
  });
  const table = $derived(typeof shown === 'object' && 'table' in shown ? shown.table : undefined);
  const picture = $derived(typeof shown === 'object' && 'asset' in shown ? shown.asset : undefined);
  const height = $derived(innerHeight(el));
  const fit = $derived(table && fitTable(table, el.w, height));
  const missing = $derived(!el.live && contents.available(el) === false ? ' The source is not available.' : '');
  const ink = $derived(resolveColor('theme:dk1', theme, '#202124'));
</script>

<div
  class="fp-content"
  role="group"
  aria-label={contentName(el, table ? 'table' : picture ? 'picture' : undefined, about?.title ?? null)}
  aria-busy={reading === 'LOADING'}
  style="color:{ink};font-family:{cssFontFamily(resolveFont('theme:body', theme))}"
>
  {#if table && fit}
    <div class="fp-content-body" style="height:{height}px">
      <table aria-label={el.alt} style="font-size:{fit.font}pt;border-color:#bdc1c6">
        <colgroup>{#each fit.columns as column}<col style="width:{(column / el.w) * 100}%" />{/each}</colgroup>
        <tbody>
          {#each table.rows as row, r}
            <tr style="height:{fit.rows[r]}px">
              {#each row as cell}
                <svelte:element
                  this={cell.header ? 'th' : 'td'}
                  scope={cell.header === 'column' ? 'col' : cell.header}
                  colspan={cell.colspan}
                  rowspan={cell.rowspan}
                  style="padding:{CELL_INSETS.join('px ')}px;text-align:{cell.align ?? 'left'};font-weight:{cell.bold || cell.header ? 700 : 400};font-style:{cell.italic ? 'italic' : 'normal'};background:{cell.header ? resolveColor('theme:lt2', theme) : 'transparent'}"
                >{cell.text}</svelte:element>
              {/each}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else if picture}
    <div class="fp-content-body" style="height:{height}px;{flip}">
      <Picture src={picture.data} alt={el.alt} width={el.w * density} style="left:0;top:0;width:100%;height:100%;object-fit:contain" />
    </div>
  {/if}
  <p class="fp-content-note" style="line-height:{NOTE_HEIGHT}px">
    {#if typeof shown === 'string'}{shown}
    {:else if about}{el.live ? 'Live from ' : ''}{el.source}: {about.title}, {asOf(about)}{missing}{fit && !fit.whole ? ' Not all rows fit here.' : ''}{shown ? '' : ' The picture is missing.'}{/if}
  </p>
</div>
