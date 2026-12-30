<script lang="ts">
  /* A print or a file waits for live content of other applications (PRD 0101). */
  let { wait, ongo, onclose }: { wait: { what: 'print' | 'file'; all: number; rest: number; late: boolean }; ongo: () => void; onclose: () => void } = $props();
  const ready = $derived(wait.all - wait.rest);
</script>

<div class="wait">
  <p id="dlg-wait" role="status">
    {#if !wait.late}The {wait.what} is made when all live content is loaded.
    {:else if wait.rest}Some content still does not answer. You can go on without it, or cancel and try again later.
    {:else}All content is loaded now.{/if}
  </p>
  <label>{ready} of {wait.all} loaded <progress max={wait.all} value={ready}></progress></label>
  <p>Where content is missing, the {wait.what} says that it could not be loaded.</p>
  <div class="buttons">
    <button class="btn" data-testid="content-go-on" onclick={ongo}>{wait.late && !wait.rest ? 'Go on' : 'Go on without the rest'}</button>
    <button class="btn primary" onclick={onclose}>Cancel</button>
  </div>
</div>

<style>
  .wait { display: grid; gap: var(--sp-4); }
  p { margin: 0; }
  label { display: grid; gap: var(--sp-2); }
  progress { width: 100%; }
  .buttons { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--sp-3); padding-bottom: var(--sp-4); }
</style>
