<script lang="ts">
  /* Before content of another application (PRD 0101) goes into the presentation: who will see it, and how it is described. */
  import { asOf } from '../../../sdk-typescript/src/content-sources';
  import type { ContentRequest } from '../editor/contents';

  let { request, who, onclose }: { request: ContentRequest; /** The id of the text that says who will see it. */ who: string; onclose: () => void } = $props();
  // svelte-ignore state_referenced_locally
  const { mode, content, submit } = request;
  const id = $props.id();
  let kind = $state('fixed');
  // svelte-ignore state_referenced_locally
  let alt = $state(request.alt);
  // The provider's description can name what only some readers may see, so live content starts without one.
  let liveAlt = $state('');
  let wrong = $state(false);
  let field: HTMLInputElement | undefined = $state();
  const live = $derived(kind === 'live');

  function apply() {
    const text = (live ? liveAlt : alt).trim();
    wrong = !text;
    if (wrong) return field?.focus();
    onclose();
    submit({ live, alt: text });
  }
</script>

<form onsubmit={(e) => { e.preventDefault(); apply(); }}>
  {#if mode === 'insert' && request.live}
    <fieldset>
      <legend>What the presentation gets</legend>
      <label class="check"><input type="radio" bind:group={kind} value="fixed" /> Fixed copy</label>
      <label class="check"><input type="radio" bind:group={kind} value="live" /> Live content</label>
    </fieldset>
  {/if}
  {#if content}
    <!-- Who will see it is read out when the dialog opens and when the choice changes. -->
    <div id={who} class="who" aria-live="polite">
      {#if live}
        <p>The presentation stores no values. Each reader sees the newest content, and only with access to the source. In a slideshow, the audience sees what the presenter sees.</p>
      {:else}
        <p><strong>Everybody who can read this presentation sees this content and its name, also without access to the source.</strong></p>
        <p>{content.name}, {asOf(content)}</p>
        {#if content.outdated}<p>The source has changed since. These values are old and may hold content that was removed from it.</p>{/if}
      {/if}
    </div>
  {/if}
  <div class="field">
    <label for="{id}-alt">Description for people who do not see the content</label>
    {#if live}
      <input id="{id}-alt" class="input" maxlength="1000" aria-required="true" bind:value={liveAlt} bind:this={field} aria-invalid={wrong} aria-describedby="{id}-help {id}-wrong" />
      <small id="{id}-help">Everybody who can read this presentation sees the description, also without access to the source.</small>
    {:else}
      <input id="{id}-alt" class="input" maxlength="1000" aria-required="true" bind:value={alt} bind:this={field} aria-invalid={wrong} aria-describedby="{id}-wrong" />
    {/if}
    <p id="{id}-wrong" class="error" role="alert">{wrong ? 'Enter a description.' : ''}</p>
  </div>
  <div class="buttons">
    <button type="button" class="btn" onclick={onclose}>Cancel</button>
    <button class="btn primary" data-testid="content-apply" aria-describedby={content ? who : undefined}>{{ insert: 'Insert', refresh: 'Refresh', fix: 'Store copy', edit: 'Apply' }[mode]}</button>
  </div>
</form>

<style>
  form { display: flex; flex-direction: column; gap: var(--sp-4); }
  fieldset { border: 0; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: var(--sp-2) var(--sp-4); }
  legend { padding: 0; margin-bottom: var(--sp-2); }
  .check { display: flex; gap: var(--sp-2); align-items: center; }
  .who { display: grid; gap: var(--sp-2); }
  p { margin: 0; overflow-wrap: anywhere; }
  .error { color: var(--c-danger); font-size: var(--fs-sm); }
  .error:empty { display: none; }
  .buttons { display: flex; justify-content: flex-end; gap: var(--sp-3); padding-bottom: var(--sp-4); }
</style>
