/** PDF export: vector shapes and real text through jsPDF's context2d. */
import { jsPDF } from 'jspdf';
import type { Asset, Presentation } from '../model/types';
import type { FidelityIssue } from '../adapters/interfaces';
import { withoutUnknown } from '../model/unknown';
import { drawSlide, pictureIds, type Ctx2D } from '../render/canvasRender';
import { pictureCanvas } from '../render/picture';
import { binaryToBytes, bytesToBinary, pause } from './xml';

function pdfFamily(family: string): string {
  if (/mono|courier|code/i.test(family)) return 'courier';
  if (/serif|times|georgia|garamond|merriweather|playfair|cambria/i.test(family) && !/sans/i.test(family)) return 'times';
  return 'helvetica';
}

/** A picture as jsPDF keeps it. jsPDF makes this itself from a canvas, but in one step that takes seconds for some photographs. */
interface PdfPicture {
  width: number; height: number; colorSpace: 'DeviceRGB'; bitsPerComponent: 8;
  filter: 'DCTDecode' | 'FlateDecode'; data: string;
  /** Of a transparent picture: how rows are coded, and its transparency in the same code. */
  predictor?: number; decodeParameters?: string; sMask?: string;
}

const band = 128;

async function transparent(canvas: HTMLCanvasElement): Promise<boolean> {
  const context = canvas.getContext('2d')!;
  for (let y = 0; y < canvas.height; y += band) {
    const { data } = context.getImageData(0, y, canvas.width, Math.min(band, canvas.height - y));
    for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true;
    await pause();
  }
  return false;
}

function deflate() {
  const { readable, writable } = new CompressionStream('deflate');
  return { writer: writable.getWriter(), result: new Response(readable).arrayBuffer().then((data) => bytesToBinary(new Uint8Array(data))) };
}

/** Colors and transparency apart. Each row begins with 2, and its bytes are the difference to the row above (PNG filter "Up"). */
async function lossless(canvas: HTMLCanvasElement): Promise<Pick<PdfPicture, 'data' | 'sMask'>> {
  const { width, height } = canvas, context = canvas.getContext('2d')!;
  const colors = deflate(), alphas = deflate();
  let above = new Uint8ClampedArray(width * 4);
  for (let y = 0; y < height; y += band) {
    const rows = Math.min(band, height - y);
    const { data } = context.getImageData(0, y, width, rows);
    const color = new Uint8Array(rows * (width * 3 + 1)), alpha = new Uint8Array(rows * (width + 1));
    let c = 0, a = 0;
    for (let row = 0; row < rows; row++) {
      const line = data.subarray(row * width * 4, (row + 1) * width * 4);
      color[c++] = alpha[a++] = 2;
      for (let i = 0; i < line.length; i += 4) {
        color[c++] = line[i] - above[i];
        color[c++] = line[i + 1] - above[i + 1];
        color[c++] = line[i + 2] - above[i + 2];
        alpha[a++] = line[i + 3] - above[i + 3];
      }
      above = line;
    }
    await Promise.all([colors.writer.write(color), alphas.writer.write(alpha), pause()]);
  }
  await Promise.all([colors.writer.close(), alphas.writer.close()]);
  return { data: await colors.result, sMask: await alphas.result };
}

async function pdfPicture(asset: Asset): Promise<PdfPicture | null> {
  const canvas = await pictureCanvas(asset.data, 2880); // 288 for each inch of a PDF page of 10 inches.
  if (!canvas) return null;
  const { width, height } = canvas;
  const shape = { width, height, colorSpace: 'DeviceRGB', bitsPerComponent: 8 } as const;
  try {
    if (asset.mime !== 'image/jpeg' && await transparent(canvas)) {
      return { ...shape, filter: 'FlateDecode', predictor: 12, decodeParameters: `/Predictor 12 /Colors 3 /BitsPerComponent 8 /Columns ${width}`, ...await lossless(canvas) };
    }
    const file = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 1));
    if (!file) throw new Error('A picture could not be converted. There may not be enough memory.');
    return { ...shape, filter: 'DCTDecode', data: await bytesToBinary(new Uint8Array(await file.arrayBuffer())) };
  } finally {
    canvas.width = canvas.height = 0; // Frees its memory at once.
  }
}

/** Makes `drawImage` take the prepared pictures. */
function takePictures(pdf: jsPDF, pictures: Map<string, PdfPicture>) {
  const ids = new Map([...pictures].map(([id, picture]) => [picture, id]));
  const start = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0); // Tells jsPDF to call processJPEG.
  const target = pdf as any, addImage = target.addImage;
  target.getImageProperties = (picture: PdfPicture) => picture;
  target.addImage = (picture: PdfPicture, format: string, x: number, y: number, w: number, h: number, _alias: null, _compression: null, angle: number) => {
    target.processJPEG = (_data: unknown, index: number, alias: string) => ({ ...picture, index, alias });
    return addImage.call(pdf, start, format, x, y, w, h, ids.get(picture), null, angle);
  };
}

export async function exportPdf(source: Presentation, opts: { includeHidden?: boolean } = {}): Promise<{ blob: Blob; issues: FidelityIssue[] }> {
  const { doc, issues: unknown } = withoutUnknown(source);
  const slides = doc.slides.filter((s) => opts.includeHidden || !s.hidden);
  if (!slides.length) throw new Error('There are no visible slides to export. Unhide a slide first.');
  const issues: FidelityIssue[] = [
    { severity: 'info', feature: 'Fonts', detail: 'PDF text uses the standard Helvetica/Times/Courier families; custom fonts are substituted.' },
    ...unknown.filter((issue) => !issue.slide || slides.includes(doc.slides[issue.slide - 1])),
  ];
  if (slides.length < doc.slides.length) issues.push({ severity: 'info', feature: 'Skipped slides', detail: `${doc.slides.length - slides.length} skipped slide(s) left out.` });
  if (slides.some((s) => s.animations.length || s.transition.type !== 'none')) issues.push({ severity: 'info', feature: 'Motion', detail: 'Transitions and animations do not apply to PDF; every object is shown.' });
  if (JSON.stringify(slides).match(/[^\u0000-ÿ]/)) issues.push({ severity: 'warning', feature: 'Characters', detail: 'Characters outside Latin-1 may not render with the standard PDF fonts; use Print → Save as PDF for full Unicode.' });
  const wPt = doc.size.w * 0.75;
  const hPt = doc.size.h * 0.75;
  const pdf = new jsPDF({ unit: 'pt', format: [wPt, hPt], orientation: wPt >= hPt ? 'landscape' : 'portrait', compress: true });
  pdf.setProperties({ title: doc.title, creator: 'FuzzyPeanut Presentations' });
  const pictures = new Map<string, PdfPicture>();
  for (const id of pictureIds(doc, slides)) {
    const picture = doc.assets[id] && await pdfPicture(doc.assets[id]);
    if (picture) pictures.set(id, picture);
  }
  takePictures(pdf, pictures);
  const images = pictures as Map<string, unknown> as Map<string, HTMLCanvasElement>;
  const ctx = pdf.context2d as unknown as Ctx2D;
  // jsPDF itself measures text 4/3 too wide, and with a kerning that it does not write.
  ctx.measureText = (text) => ({ width: (pdf as any).getStringUnitWidth(text, { doKerning: false }) * pdf.getFontSize() }) as TextMetrics;
  for (const [i, s] of slides.entries()) {
    await pause();
    if (i > 0) pdf.addPage([wPt, hPt], wPt >= hPt ? 'landscape' : 'portrait');
    ctx.save();
    ctx.scale(0.75, 0.75);
    drawSlide(ctx, doc, s, { images, fontFamily: pdfFamily, bulletGlyphs: ['•', 'o', '-'] });
    ctx.restore();
  }
  await pause();
  const text = pdf.output();
  await pause();
  return { blob: new Blob([await binaryToBytes(text) as BlobPart], { type: 'application/pdf' }), issues };
}
