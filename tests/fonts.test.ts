import { describe, expect, it } from 'vitest';
import { bundledFonts } from '../src/native/fonts';

const face = (rest: string) => '@font-face{font-family:"Open Sans";font-style:normal;font-display:swap;font-weight:700;' + rest + '}';

describe('bundled fonts', () => {
  it('takes each font out of the stylesheet with its bytes and descriptors', () => {
    const { css, fonts } = bundledFonts('.a{color:red}'
      + face('src:url(data:font/woff2;base64,AQID)format("woff2"),url(data:font/woff;base64,BAUG)format("woff")')
      + face('src:url("data:font/woff2;base64,BwgJ") format("woff2");unicode-range:U+0000-00FF') + '.b{color:blue}');
    expect(css).toBe('.a{color:red}.b{color:blue}');
    expect(fonts.map(font => [font.family, [...new Uint8Array(font.source)], font.descriptors])).toEqual([
      ['Open Sans', [1, 2, 3], { style: 'normal', weight: '700' }],
      ['Open Sans', [7, 8, 9], { style: 'normal', weight: '700', unicodeRange: 'U+0000-00FF' }],
    ]);
  });

  it('refuses a font that would silently be missing', () => {
    expect(() => bundledFonts(face('src:url(/fonts/open-sans.woff2)format("woff2")'))).toThrow('unexpected form');
  });
});
