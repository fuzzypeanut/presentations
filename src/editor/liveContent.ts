/** What the other actions need to know about content of other applications (PRD 0101). */
import { contentLimits } from '../../../sdk-typescript/src/content';
import { countContents, liveContents } from '../model/content';
import { withoutContent } from '../model/plainContent';
import type { Presentation, SlideElement } from '../model/types';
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
export const confirmLiveContent = () =>
  confirm('This presentation has live content of other applications. The result contains it as you see it now, and everybody who gets the result can read it. Continue?');

/** After this time the member is asked whether to go on without the rest. */
const LONGEST_WAIT = 20_000;
/** The wait that counts. One whose dialog is closed ends by itself and stands in nobody's way. */
let waiting: { shown: boolean } | undefined;

/**
 * Waits before a print or a file until all live content is read. The member sees that, and can cancel or go on without the
 * rest. The caller ends with contents.leave(). False when nothing may be made.
 */
export async function liveContentReady(what: 'print' | 'file'): Promise<boolean> {
  const loading = () => liveContents(ed.doc).filter((e) => contents.reading(e) === 'LOADING');
  const { id } = ed.doc;
  const { round } = contents;
  const started = Date.now();
  const mine = () => ed.dialog?.kind === 'contentWait';
  if (waiting && (!waiting.shown || mine())) return false;
  const before = ed.dialog;
  const own: { shown: boolean } = { shown: false };
  waiting = own;
  try {
    for (;;) {
      const rest = loading();
      const data = own.shown ? ed.dialog!.data : undefined;
      // Once it took too long, only the member decides. Nothing is printed after they have turned to something else.
      if (!rest.length && !data?.late) return true;
      if (data?.goOn) {
        contents.leave(rest);
        return true;
      }
      const time = Date.now() - started;
      if (data) {
        data.rest = rest.length;
        data.late ||= time > LONGEST_WAIT;
      } else if (time > 500 && !ed.dialog) {
        ed.dialog = { kind: 'contentWait', data: { what, all: liveContents(ed.doc).length, rest: rest.length, late: false, goOn: false } };
        own.shown = true;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (waiting !== own || ed.doc.id !== id || contents.round !== round || (own.shown ? !mine() : ed.dialog && ed.dialog !== before)) return false;
    }
  } finally {
    if (waiting === own) {
      waiting = undefined;
      if (own.shown && mine()) ed.dialog = null;
    }
  }
}

/** The presentation for a file of another program, with the live content that is read by now. */
export const plainPresentation = (doc: Presentation) => withoutContent(doc, (e) => {
  const reading = contents.reading(e);
  return liveContent(e, reading === 'LOADING' ? 'FAILED' : reading);
});
