/**
 * The show that this browser tab presents. It is kept for the tab, so that a reload of the presenter window, which the
 * workspace also does when it cannot confirm the member's access in time, does not leave the audience window behind.
 * It names slides and has no content.
 */
export interface SavedShow {
  /** Names the channel to the audience window. */
  id: string;
  slideId?: string;
  step?: number;
  ended?: boolean;
  blank?: 'black' | 'white' | null;
}

const key = (docId: string) => 'fp-presentations-show:' + docId;

export function savedShow(docId: string): SavedShow | undefined {
  try {
    const show = JSON.parse(sessionStorage.getItem(key(docId)) ?? 'null');
    return /^[a-f0-9-]{36}$/.test(show?.id) ? show : undefined;
  } catch {
    return undefined;
  }
}

/** Without a show, the tab forgets it: the presenter has ended it. */
export function saveShow(docId: string, show?: SavedShow) {
  try {
    if (show) sessionStorage.setItem(key(docId), JSON.stringify(show));
    else sessionStorage.removeItem(key(docId));
  } catch {
    /* Storage is optional. The show itself works without it. */
  }
}

let first = true;
/** True for the application that a reload of the page opens, and only once: later ones are the member's navigation. */
export function openedByReload(): boolean {
  const reloaded = first && (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'reload';
  first = false;
  return reloaded;
}
