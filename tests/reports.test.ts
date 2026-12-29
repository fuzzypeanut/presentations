import { afterEach, expect, it, vi } from 'vitest';
import { configureAdapters, createLocalAdapters } from '../src/adapters/local';
import { exportAs, openDocument } from '../src/editor/actions';
import { ed } from '../src/editor/store.svelte';
import { FORMATS } from '../src/io/formats';
import { createPresentation } from '../src/model/defaults';

afterEach(() => {
  configureAdapters(createLocalAdapters());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('shows the report of an export only with its own presentation', async () => {
  vi.stubGlobal('document', { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} });
  const [own, other] = [createPresentation(), createPresentation()];
  const local = createLocalAdapters();
  configureAdapters({ ...local, persistence: { ...local.persistence, save: async () => {}, load: async (id: string) => [own, other].find((doc) => doc.id === id) ?? null } });
  const issues = [{ severity: 'loss' as const, feature: 'Animations', detail: 'left out' }];
  let finish = () => {};
  vi.spyOn(FORMATS.find((format) => format.id === 'pptx')!, 'export').mockImplementation(() =>
    new Promise((resolve) => { finish = () => resolve({ blob: new Blob(['x']), filename: 'own.pptx', issues }); }));
  const report = { kind: 'report', data: { title: 'Exported own.pptx', issues } };

  ed.replaceDoc(own);
  let running = exportAs('pptx');
  finish();
  await running;
  expect(ed.dialog).toEqual(report);

  ed.dialog = null;
  running = exportAs('pptx');
  await openDocument(other.id);
  finish();
  await running;
  expect([ed.doc.id, ed.dialog]).toEqual([other.id, null]);
  await openDocument(own.id);
  expect(ed.dialog).toEqual(report);

  ed.dialog = null;
  await openDocument(other.id);
  await openDocument(own.id);
  expect(ed.dialog).toBeNull();
});
