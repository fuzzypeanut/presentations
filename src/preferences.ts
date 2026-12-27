// Native settings are scoped to the authenticated member, even on a shared browser.
type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
type Value = boolean | number | string;
type MapValue = Value | {value: string; locked?: boolean};
type Snapshot = {revision: number; values: Record<string, MapValue>};
type Applied = Record<string, {value: Value; source: string; locked?: boolean} | null>;
const prefix = 'org.fuzzypeanut.presentations.';
const legacyKey = 'fp-ui-prefs';
const fields: Record<string, string> = {"grid": "grid", "snapGrid": "snap-grid", "smartGuides": "smart-guides", "rulers": "rulers", "guides": "guides", "notes": "notes", "panel": "panel", "appTheme": "theme", "gridSize": "grid-size", "notesHeight": "notes-height"};
const choices: Record<string, string[]> = {"appTheme": ["system", "light", "dark"]};
const numbers: Record<string, [number,number]> = {"notesHeight": [48, 8192], "gridSize": [1, 1000]};
const flags = new Set<string>(["grid", "snapGrid", "smartGuides", "rulers", "guides", "notes", "panel"]);

function valid(name: string, value: unknown): value is Value {
  if (!Object.hasOwn(fields, name)) return false;
  if (choices[name]) return typeof value === 'string' && choices[name].includes(value);
  if (flags.has(name)) return typeof value === 'boolean';
  if (numbers[name]) return typeof value === 'number' && value >= numbers[name][0] && value <= numbers[name][1];

  return false;
}

function storage(key: string) {
  try {return localStorage.getItem(key);} catch {return null;}
}

export class Preferences {
  private snapshot?: Snapshot;
  private values: Applied = {};
  private queue = Promise.resolve();
  private cache: string;
  private warning: HTMLElement;
  constructor(private request: Request, organization: string, actor: string, host: HTMLElement) {
    this.cache = prefix + JSON.stringify([organization, actor]);
    this.warning = host.ownerDocument.createElement('p');
    this.warning.setAttribute('role', 'status');
    this.warning.hidden = true;
    // The editor fills the window, so a warning below it would not be seen.
    host.prepend(this.warning);
  }

  private warn(message: string) {
    this.warning.textContent = message;
    this.warning.hidden = false;
  }

  dispose() { this.warning.remove(); }

  read<T extends Value>(name: string, fallback: T): T {
    const value = this.values[prefix + fields[name]]?.value;
    return valid(name, value) ? value as T : fallback;
  }

  locked(name: string) {
    const result = this.values[prefix + fields[name]];
    return result?.locked ? result.source : undefined;
  }

  private remember() {
    try { localStorage.setItem(this.cache, JSON.stringify(this.values)); } catch { /* Optional cache. */ }
  }

  async load() {
    try {
      const cached = JSON.parse(storage(this.cache) ?? '{}');
      if (cached && typeof cached === 'object') this.values = cached;
    } catch { /* Ignore damaged browser data. */ }
    const found = this.browserChoices();
    try {
      const [personal, effective] = await Promise.all([
        this.request<Snapshot>('/settings/personal', {signal: AbortSignal.timeout(5000)}),
        this.request<{values: Applied}>('/settings/effective', {signal: AbortSignal.timeout(5000)}),
      ]);
      this.snapshot = personal;
      this.values = effective.values;
      this.remember();
      const changes: Record<string, Value> = {};
      for (const [name, value] of Object.entries(found ?? {})) {
        if (!Object.hasOwn(personal.values, prefix + fields[name])) changes[name] = value;
      }
      if (Object.keys(changes).length) await this.write(changes);
      if (found) {
        try { localStorage.removeItem(legacyKey); } catch { /* Another load can retry this cleanup. */ }
      }
    } catch {
      this.snapshot = undefined;
      // A choice that is still only in this browser is the last known value.
      for (const [name, value] of Object.entries(found ?? {})) this.values[prefix + fields[name]] ??= {source:'personal', value};
      this.warn('Settings could not be loaded. Using the last available preferences.');
    }
  }

  /** Choices saved in this browser before the server stored them. Unreadable data is never sent. */
  private browserChoices(): Record<string, Value> | undefined {
    const raw = storage(legacyKey);
    if (raw === null) return;
    try {
      const saved = JSON.parse(raw);
      // Every save stored the default "light", which had no effect in the hosted editor. It is not a choice.
      if (saved?.appTheme === 'light') delete saved.appTheme;
      return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, Value] => valid(entry[0], entry[1])));
    } catch { return; }
  }

  private async write(changes: Record<string, unknown>, defaults: Record<string, unknown> = {}) {
    const baseline = this.snapshot;
    if (!baseline) throw new Error('No settings snapshot');
    const values: Record<string, MapValue> = {};
    for (const [name, value] of Object.entries(changes)) {
      if (!valid(name, value) || this.locked(name)) continue;
      const key = prefix + fields[name];
      // Send only what differs from the current value, so that defaults do not become stored choices.
      if ((this.values[key]?.value ?? defaults[name]) === value) continue;
      values[key] = name === 'pageSetup' ? {value:String(value), locked:false} : value;
    }
    if (!Object.keys(values).length) return;
    const body = JSON.stringify({revision: baseline.revision, requestId: crypto.randomUUID(), values});
    const submit = () => this.request<Snapshot>('/settings/personal', {
      method:'PUT', headers:{'Content-Type':'application/json'}, body, signal:AbortSignal.timeout(5000),
    });
    this.snapshot = await submit().catch(error => {
      if (error?.status) throw error;
      return submit();
    });
    for (const [key, value] of Object.entries(values)) {
      this.values[key] = {source:'personal', value:typeof value === 'object' ? value.value : value};
    }
    this.remember();
  }

  save(changes: Record<string, unknown>, defaults: Record<string, unknown> = {}) {
    const copy = {...changes};
    const next = this.queue.then(() => this.write(copy, defaults));
    this.queue = next.catch(() => {
      this.warn('Settings could not be saved. Reopen the editor to load the latest preferences.');
    });
    return next.then(() => true, () => false);
  }
}
