/** Small XML helpers shared by the PPTX and ODP readers/writers. */
import type { FidelityIssue } from '../adapters/interfaces';

export function esc(s: string | number): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // strip characters not allowed in XML 1.0
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}

export function parseXml(text: string): Document {
  if (/<!DOCTYPE\s/i.test(text)) throw new Error('Office XML document type declarations are unsupported.');
  const P: typeof DOMParser = (globalThis as any).DOMParser;
  const doc = new P().parseFromString(text, 'application/xml');
  const err = doc.getElementsByTagName('parsererror')[0];
  if (err) throw new Error('Malformed XML: ' + (err.textContent ?? '').slice(0, 200));
  const pending: { node: Element | null; depth: number }[] = [{ node: doc.documentElement, depth: 1 }];
  while (pending.length) {
    const { node, depth } = pending.pop()!;
    if (depth > 128) throw new Error('Office XML nesting exceeds the import limits.');
    for (let child = node?.lastChild; child; child = child.previousSibling) {
      if (child.nodeType === 1) pending.push({ node: child as Element, depth: depth + 1 });
    }
  }
  return doc;
}

const local = (n: Node) => (n as Element).localName ?? (n as Element).nodeName.split(':').pop();

/** Direct element children, optionally filtered by local name. */
export function kids(el: Element | Document | null | undefined, name?: string): Element[] {
  if (!el) return [];
  const out: Element[] = [];
  const nodes = el.childNodes;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.nodeType === 1 && (!name || local(n) === name)) out.push(n as Element);
  }
  return out;
}

export function kid(el: Element | Document | null | undefined, name: string): Element | null {
  return kids(el, name)[0] ?? null;
}

/** Follow a path of local names through first children. */
export function path(el: Element | Document | null | undefined, ...names: string[]): Element | null {
  let cur: Element | Document | null | undefined = el;
  for (const n of names) {
    cur = kid(cur, n);
    if (!cur) return null;
  }
  return cur as Element;
}

/** All descendants with a local name. */
export function descendants(el: Element | Document | null | undefined, name: string): Element[] {
  if (!el) return [];
  const out: Element[] = [];
  const walk = (n: Element | Document) => {
    for (const k of kids(n)) {
      if (local(k) === name) out.push(k);
      walk(k);
    }
  };
  walk(el);
  return out;
}

/** Attribute by local name (namespace prefix ignored). */
export function attr(el: Element | null | undefined, name: string): string | null {
  if (!el) return null;
  if (el.hasAttribute(name)) return el.getAttribute(name);
  const attrs = el.attributes;
  for (let i = 0; i < attrs.length; i++) {
    const a = attrs[i];
    if ((a.localName ?? a.name.split(':').pop()) === name) return a.value;
  }
  return null;
}

export function num(v: string | null | undefined, d = 0): number {
  if (v === null || v === undefined || v === '') return d;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : d;
}

export function textOf(el: Element | null | undefined): string {
  return el?.textContent ?? '';
}

/**
 * Lets the page answer in between. The Shell reloads a page that stands still for longer than about two seconds. A timer
 * would wait a second in a hidden tab.
 */
export function pause(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(null);
  });
}

const step = 0x100000;

/** A string with one character for each byte. */
export async function bytesToBinary(bytes: Uint8Array): Promise<string> {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    if (i && i % step === 0) await pause();
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return s;
}

export async function binaryToBytes(text: string): Promise<Uint8Array> {
  const out = new Uint8Array(text.length);
  for (let start = 0; start < text.length; start += step) {
    if (start) await pause();
    const end = Math.min(start + step, text.length);
    for (let i = start; i < end; i++) out[i] = text.charCodeAt(i);
  }
  return out;
}

export async function bytesToBase64(bytes: Uint8Array): Promise<string> {
  return btoa(await bytesToBinary(bytes));
}

export async function dataUrlToBytes(url: string): Promise<Uint8Array> {
  const comma = url.indexOf(',');
  const meta = url.slice(0, comma);
  const payload = url.slice(comma + 1);
  if (meta.includes(';base64')) {
    await pause(); // An export asks for all pictures at once.
    return binaryToBytes(atob(payload));
  }
  return new TextEncoder().encode(decodeURIComponent(payload));
}

export function mimeFromName(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', bmp: 'image/bmp', webp: 'image/webp', tif: 'image/tiff', tiff: 'image/tiff', emf: 'image/x-emf', wmf: 'image/x-wmf' } as Record<string, string>)[ext] ?? 'application/octet-stream';
}

const starts = (b: Uint8Array, signature: string, at = 0) => [...signature].every((c, i) => b[at + i] === c.charCodeAt(0));

/** The type of a picture from its first bytes, because file names can be wrong. The service checks the signatures of PNG to BMP. */
function mimeFromBytes(b: Uint8Array): string | null {
  if (starts(b, '\x89PNG\r\n\x1a\n')) return 'image/png';
  if (starts(b, '\xff\xd8\xff')) return 'image/jpeg';
  if (starts(b, 'GIF87a') || starts(b, 'GIF89a')) return 'image/gif';
  if (starts(b, 'RIFF') && starts(b, 'WEBP', 8)) return 'image/webp';
  if (starts(b, 'BM')) return 'image/bmp';
  // AVIF and ICO have no type of their own here. Browsers go by the bytes and show them under this one.
  if (starts(b, 'ftypavif', 4) || starts(b, 'ftypavis', 4) || starts(b, '\0\0\x01\0')) return 'image/png';
  if (starts(b, 'II*\0') || starts(b, 'MM\0*')) return 'image/tiff';
  if (starts(b, '\x01\0\0\0') && starts(b, ' EMF', 40)) return 'image/x-emf';
  if (starts(b, '\xd7\xcd\xc6\x9a')) return 'image/x-wmf';
  return /<svg[\s>]/.test(new TextDecoder().decode(b.subarray(0, 4096))) ? 'image/svg+xml' : null;
}

/** The type of an imported picture, or null with an issue when a browser cannot show it. */
export function importedMime(b: Uint8Array, path: string, slide: number | undefined, issues: FidelityIssue[]): string | null {
  const named = mimeFromName(path);
  const mime = mimeFromBytes(b) ?? (/svg|emf|wmf|tiff/.test(named) ? named : null);
  if (mime && !/emf|wmf|tiff/.test(mime)) return mime;
  issues.push({ severity: 'loss', feature: 'Image format', detail: `${path.split('/').pop()} (${mime ?? 'unknown format'}) cannot be shown in a browser and was left out.`, slide });
  return null;
}

/** Lists a picture that stays in the presentation although this release does not show its type. */
export function reportHidden(mime: string, path: string, slide: number | undefined, issues: FidelityIssue[]) {
  if (mime === 'image/svg+xml') issues.push({ severity: 'loss', feature: 'Image format', detail: `${path.split('/').pop()} (${mime}) is kept, but cannot be shown.`, slide });
}

export function extFromMime(mime: string): string {
  return ({ 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/webp': 'webp' } as Record<string, string>)[mime] ?? 'png';
}

/** Read pixel size from PNG/JPEG/GIF headers (works without a browser). */
export function imageDims(b: Uint8Array): { w: number; h: number } | null {
  if (b[0] === 0x89 && b[1] === 0x50) return { w: (b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19], h: (b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23] };
  if (b[0] === 0x47 && b[1] === 0x49) return { w: b[6] | (b[7] << 8), h: b[8] | (b[9] << 8) };
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i < b.length) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1];
      const len = (b[i + 2] << 8) | b[i + 3];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
      i += 2 + len;
    }
  }
  return null;
}

/** 1 CSS px = 9525 EMU */
export const EMU = 9525;
export const toEmu = (px: number) => Math.round(px * EMU);
export const fromEmu = (emu: number | string | null) => num(emu as string) / EMU;

/** Relationship id attribute (r:id), distinct from a plain numeric id attribute. */
export function relId(el: Element | null | undefined): string | null {
  if (!el) return null;
  const attrs = el.attributes;
  for (let i = 0; i < attrs.length; i++) {
    const a = attrs[i];
    if (a.name !== 'id' && (a.localName === 'id' || a.name.endsWith(':id'))) return a.value;
  }
  return null;
}
