/** What the other actions need to know about content of other applications (PRD 0101). */
import { contentLimits } from '../../../sdk-typescript/src/content';
import type { Reading } from '../../../sdk-typescript/src/content-sources';
import { countContents, liveContents } from '../model/content';
import { withoutContent } from '../model/plainContent';
import type { ContentElement, Presentation, SlideElement } from '../model/types';
import { contents, liveContent } from '../render/contents.svelte';
import { ed } from './store.svelte';

/**
 * Whether a member can add these. Undo, a restored version, a draft and members who add at the same time can take a
 * presentation over the limit. That is never refused, because it would lose content.
 */
export function roomForContents(added: SlideElement[]): boolean {
  const more = added.filter((e) => e.type === 'content').length;
  if (!more) return true;
  if (ed.mode === 'master') ed.toast('Content of other applications can only be on slides.', 'error');
  else if (countContents(ed.doc) + more > contentLimits.elements) {
    ed.toast(`Nothing was inserted. A presentation can have at most ${contentLimits.elements} tables and pictures from other applications.`, 'error');
  } else return true;
  return false;
}

/** A file or a print shows live content as this member sees it now, to everybody who gets it. */
export const confirmLiveContent = () => !liveContents(ed.doc).length ||
  confirm('This presentation has live content of other applications. The result contains it as you see it now, and everybody who gets the result can read it. Continue?');

/** The presentation for a file of another program. */
export async function plainPresentation(doc: Presentation): Promise<Presentation> {
  const readings = new Map<ContentElement, Reading>();
  await Promise.all(liveContents(doc).map(async (e) => {
    const reading = contents.reading(e);
    readings.set(e, reading === 'LOADING' ? await contents.refresh(e) : reading);
  }));
  return withoutContent(doc, (e) => liveContent(e, readings.get(e)!));
}
