/**
 * Decodes embedded pictures without loading their `data:` address, which the Shell's content security policy refuses.
 * One picture is decoded at a time, because a decoded picture takes far more memory than its file.
 */
import { dataUrlToBytes, imageDims } from '../io/xml';
import { isEmbeddedRaster } from '../model/util';

/** The longest side of a drawn picture, and the most pixels that a file can have: 400 MB while it is decoded. */
const MAX_SIDE = 8192, MAX_PIXELS = 100_000_000;
/** The pixels of drawn pictures that are kept, so that a slide shows its pictures at once when it is drawn again. */
const KEPT_PIXELS = 32_000_000;

type Source = ImageBitmap | HTMLCanvasElement;
interface Request { data: string; width: number; use: (picture: ImageBitmap | null) => void }
const waiting = new Set<Request>();
const drawn = new Map<HTMLCanvasElement, { data: string; whole: boolean }>();
let busy = false;

async function decode(data: string): Promise<ImageBitmap | null> {
  try {
    if (!isEmbeddedRaster(data)) return null;
    const bytes = await dataUrlToBytes(data);
    const size = imageDims(bytes);
    if (size && size.w * size.h > MAX_PIXELS) return null;
    return await createImageBitmap(new Blob([bytes as BlobPart], { type: data.slice(5, data.indexOf(';')) }));
  } catch {
    return null;
  }
}

async function work() {
  if (busy) return;
  busy = true;
  await Promise.resolve(); // All requests of the same update come first.
  while (waiting.size) {
    // The slide on the stage comes before the small ones.
    const { data } = [...waiting].reduce((a, b) => (b.width > a.width ? b : a));
    const picture = await decode(data);
    for (const request of [...waiting]) {
      if (request.data !== data) continue;
      waiting.delete(request);
      try { request.use(picture); } catch { request.use(null); } // Without memory for a canvas.
    }
    picture?.close();
  }
  busy = false;
}

/** Calls `use` with the picture, or with null when it cannot be shown. The returned function withdraws the request. */
export function withPicture(data: string, width: number, use: Request['use']): () => void {
  const request = { data, width, use };
  waiting.add(request);
  void work();
  return () => { waiting.delete(request); };
}

function draw(source: Source, canvas: HTMLCanvasElement, width: number): boolean {
  const scale = Math.min(1, width / source.width, MAX_SIDE / source.width, MAX_SIDE / source.height);
  canvas.width = Math.max(1, Math.round(source.width * scale));
  canvas.height = Math.max(1, Math.round(source.height * scale));
  const context = canvas.getContext('2d')!;
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return scale === 1;
}

/** Draws the picture `width` pixels wide, or as large as it is. `done` says whether it can be shown. */
export function showPicture(data: string, canvas: HTMLCanvasElement, width: number, done: (shown: boolean) => void): (() => void) | undefined {
  const keep = (whole: boolean) => {
    drawn.delete(canvas);
    drawn.set(canvas, { data, whole });
    let pixels = 0, count = 0;
    for (const [kept] of [...drawn].reverse()) if ((pixels += kept.width * kept.height) > KEPT_PIXELS || ++count > 200) drawn.delete(kept);
  };
  let best: HTMLCanvasElement | undefined;
  for (const [kept, entry] of drawn) if (entry.data === data && !(best && best.width >= kept.width)) best = kept;
  if (best) {
    const enough = drawn.get(best)!.whole || best.width >= width;
    if (best !== canvas) keep(draw(best, canvas, width) && drawn.get(best)!.whole);
    done(true);
    if (enough) return;
  }
  return withPicture(data, width, (picture) => {
    if (picture) keep(draw(picture, canvas, width));
    else {
      drawn.delete(canvas);
      canvas.width = 1; // Removes an earlier picture.
    }
    done(!!picture);
  });
}

/** The picture on a canvas of its own, for exports. */
export function pictureCanvas(data: string, width = MAX_SIDE): Promise<HTMLCanvasElement | null> {
  return new Promise((resolve) => {
    withPicture(data, width, (picture) => {
      if (!picture) return resolve(null);
      const canvas = document.createElement('canvas');
      draw(picture, canvas, width);
      resolve(canvas);
    });
  });
}
