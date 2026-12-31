import {Preferences} from './preferences';
import { mount as mountComponent, unmount } from 'svelte';
import App from './App.svelte';
import Library from './native/Library.svelte';
import { configureAdapters, createLocalAdapters } from './adapters/local';
import { createPresentation } from './model/defaults';
import { ed } from './editor/store.svelte';
import { configureFileHost, waitingReports } from './editor/actions';
import { draftsWritten } from './native/drafts';
import { openedByReload } from './show/session';
import { bundledFonts, installFonts } from './native/fonts';
import { HostedPresentations, type Request } from './native/services';
import '@fontsource/roboto/latin-400.css';
import '@fontsource/roboto/latin-500.css';
import '@fontsource/roboto/latin-700.css';
import '@fontsource/roboto/latin-400-italic.css';
import '@fontsource/open-sans/latin-400.css';
import '@fontsource/open-sans/latin-700.css';
import '@fontsource/lato/latin-400.css';
import '@fontsource/lato/latin-700.css';
import '@fontsource/montserrat/latin-400.css';
import '@fontsource/montserrat/latin-700.css';
import '@fontsource/merriweather/latin-400.css';
import '@fontsource/merriweather/latin-700.css';
import '@fontsource/playfair-display/latin-400.css';
import '@fontsource/playfair-display/latin-700.css';
import '@fontsource/source-code-pro/latin-400.css';
import '@fontsource/source-code-pro/latin-700.css';
import './styles/app.css';

declare const presentationsStyles: string;

interface Context {
  organization: string;
  location: string;
  user: {actorId: string};
  navigate(path: string): boolean;
  request: Request;
}

export async function mount(target: HTMLElement, context: Context) {
  const document = target.ownerDocument;
  const reloaded = openedByReload();
  const base = '/apps/' + encodeURIComponent(context.organization) + '/org.fuzzypeanut.presentations';
  const route = /^\/presentation\/([0-9a-f-]{36})$/i.exec(context.location.split('?')[0]);
  const params = new URLSearchParams(document.defaultView?.location.search);
  const root = document.createElement('div');
  root.className = 'fp-presentations' + (route ? ' fp-presentations-editor' : '');
  const styles = new CSSStyleSheet();
  // Defaults must have lower specificity than the workspace's dark tokens.
  const bundled = bundledFonts(presentationsStyles);
  const css = bundled.css
    .replaceAll(':root', ':where(:scope)')
    .replace(/\[data-theme=["']?(dark|light)["']?\]/g, ':scope[data-theme=$1]')
    .replace(/\bhtml\s*,\s*body\s*\{|\bbody\s*\{/g, ':scope {')
    .replaceAll('#app', ':scope');
  styles.replaceSync('@scope (.fp-presentations) {' + css + `
    :scope { display:flex; flex-direction:column; min-inline-size:0; }
    :scope:not(.fp-presentations-editor) { background:var(--canvas); }
    :scope.fp-presentations-editor {
      /* A definite height: the slide list scrolls inside it instead of stretching the editor to the deck's length. */
      flex:none; min-block-size: min(30rem, calc(100dvh - 4rem));
      block-size:calc(100dvh - 4rem); overflow:visible;
    }
  `);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, styles];
  const removeFonts = installFonts(document, bundled.fonts);
  let selected = '';
  // The Shell writes 'system' when the workspace follows the computer. The styles know only light and dark.
  const systemDark = matchMedia('(prefers-color-scheme: dark)');
  const syncTheme = () => {
    const theme = selected || document.documentElement.dataset.theme || 'system';
    root.dataset.theme = theme === 'system' ? (systemDark.matches ? 'dark' : 'light') : theme;
  };
  systemDark.addEventListener('change', syncTheme);
  const observer = new MutationObserver(syncTheme);
  syncTheme();
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  target.append(root);
  const preferences = new Preferences((path, options) => context.request(path, options), context.organization, context.user.actorId, target);
  await preferences.load();
  const theme = (value: string) => {
    selected = value === 'system' ? '' : value;
    syncTheme();
  };
  ed.configurePreferences(preferences, theme);

  const navigate = (next: string) => context.navigate(next);
  const service = new HostedPresentations((path, options) => context.request(path, options), context.organization, context.user.actorId);
  configureAdapters({ persistence: service, revisions: service });
  configureFileHost({
    create: async (doc, report) => {
      const created = await service.create(doc);
      if (report) waitingReports.set(created.id, report);
      navigate('/presentation/' + created.id);
    },
    open: id => navigate('/presentation/' + id),
    library: () => navigate('/'),
  });
  function dispose() {
    ed.configurePreferences(undefined);
    configureFileHost(undefined);
    ed.presenting = null;
    ed.dialog = null; // It belongs to the presentation that closes.
    if (route) ed.replaceDoc(createPresentation());
    configureAdapters(createLocalAdapters());
    observer.disconnect();
    systemDark.removeEventListener('change', syncTheme);
    removeFonts();
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(sheet => sheet !== styles);
    preferences.dispose();
    root.remove();
  }
  try {
    const component = route
      ? mountComponent(App, { target: root, props: { hostedId: route[1], service, audienceMode: params.get('mode') === 'audience', reloaded } })
      : mountComponent(Library, { target: root, props: { service, navigate, base } });
    // The Shell waits for this before it reloads the page.
    return { async unmount() { try { await unmount(component); } finally { dispose(); await draftsWritten(); } } };
  } catch (error) {
    dispose();
    throw error;
  }
}
