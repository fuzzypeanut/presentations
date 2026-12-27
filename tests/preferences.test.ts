import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Preferences } from '../src/preferences';

const prefix = 'org.fuzzypeanut.presentations.';
const defaults = { grid: false, rulers: true, appTheme: 'system' };

function server(values: Record<string, unknown> = {}, refuse = false) {
  const writes: Record<string, unknown>[] = [];
  let revision = 0;
  const request = async (path: string, options?: RequestInit) => {
    if (path === '/settings/effective') {
      return { values: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value, source: 'personal' }])) };
    }
    if (options?.body) {
      if (refuse) throw Object.assign(new Error('refused'), { status: 503 });
      const update = JSON.parse(String(options.body));
      expect(update.revision).toBe(revision++);
      writes.push(update.values);
      Object.assign(values, update.values);
    }
    return { revision, values: { ...values } };
  };
  const host = { ownerDocument: { createElement: () => ({ setAttribute() {}, remove() {} }) }, prepend() {} };
  const preferences = new Preferences(request as never, 'example', 'one', host as never);
  return { preferences, writes };
}

describe('hosted preferences', () => {
  beforeEach(() => {
    const items = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, value),
      removeItem: (key: string) => items.delete(key),
    });
  });

  it('stores a changed preference without storing the defaults', async () => {
    const { preferences, writes } = server();
    await preferences.load();
    await preferences.save({ ...defaults, grid: true }, defaults);
    expect(writes).toEqual([{ [prefix + 'grid']: true }]);
  });

  it('saves the last of two quick changes', async () => {
    const { preferences, writes } = server();
    await preferences.load();
    void preferences.save({ ...defaults, grid: true }, defaults);
    await preferences.save({ ...defaults }, defaults);
    expect(writes).toEqual([{ [prefix + 'grid']: true }, { [prefix + 'grid']: false }]);
  });

  it('migrates browser choices but not the light default that the hosted editor ignored', async () => {
    localStorage.setItem('fp-ui-prefs', JSON.stringify({ appTheme: 'light', rulers: false }));
    const { preferences, writes } = server();
    await preferences.load();
    expect(writes).toEqual([{ [prefix + 'rulers']: false }]);
    expect(localStorage.getItem('fp-ui-prefs')).toBeNull();
    expect(preferences.read('appTheme', 'system')).toBe('system');
  });

  it('uses and keeps a browser choice that the server could not store', async () => {
    localStorage.setItem('fp-ui-prefs', JSON.stringify({ appTheme: 'dark' }));
    const { preferences } = server({}, true);
    await preferences.load();
    expect(preferences.read('appTheme', 'system')).toBe('dark');
    expect(localStorage.getItem('fp-ui-prefs')).not.toBeNull();
    expect(await preferences.save({ ...defaults, grid: true }, defaults)).toBe(false);
  });
});
