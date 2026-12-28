/** One bundled font: what its `@font-face` rule says, with the font file itself. */
export interface BundledFont { family: string; source: ArrayBuffer; descriptors: FontFaceDescriptors }

function bytes(base64: string) {
  const text = atob(base64);
  const result = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index++) result[index] = text.charCodeAt(index);
  return result.buffer;
}

/**
 * Takes the `@font-face` rules out of the bundled stylesheet. The Shell's content security policy refuses the
 * `data:` addresses in them. A FontFace made from the font's bytes loads nothing, so the policy allows it.
 */
export function bundledFonts(stylesheet: string): { css: string; fonts: BundledFont[] } {
  const fonts: BundledFont[] = [];
  const css = stylesheet.replace(/@font-face\s*\{([^}]*)\}/g, (_rule, body: string) => {
    const value = (name: string) => new RegExp('(?:^|[;\\s])' + name + '\\s*:\\s*([^;]+)').exec(body)?.[1].trim();
    const family = value('font-family')?.replace(/^["']|["']$/g, '');
    const data = /url\(\s*["']?data:font\/woff2;(?:charset=[^;,]*;)?base64,([A-Za-z0-9+/=]+)/.exec(body)?.[1];
    if (!family || !data) throw new Error('A bundled font has an unexpected form.');
    const descriptors: FontFaceDescriptors = {};
    const style = value('font-style'), weight = value('font-weight'), range = value('unicode-range');
    if (style) descriptors.style = style;
    if (weight) descriptors.weight = weight;
    if (range) descriptors.unicodeRange = range;
    fonts.push({ family, source: bytes(data), descriptors });
    return '';
  });
  return { css, fonts };
}

/** Makes the fonts available to the document until the returned function is called. */
export function installFonts(document: Document, fonts: BundledFont[]) {
  const faces = fonts.map(font => new FontFace(font.family, font.source, font.descriptors));
  for (const face of faces) document.fonts.add(face);
  return () => { for (const face of faces) document.fonts.delete(face); };
}
