/** PDF export: vector shapes and real text through jsPDF's context2d. */
import { jsPDF } from 'jspdf';
import type { Presentation } from '../model/types';
import type { FidelityIssue } from '../adapters/interfaces';
import { withoutUnknown } from '../model/unknown';
import { drawSlide, loadImages, type Ctx2D } from '../render/canvasRender';

function pdfFamily(family: string): string {
  if (/mono|courier|code/i.test(family)) return 'courier';
  if (/serif|times|georgia|garamond|merriweather|playfair|cambria/i.test(family) && !/sans/i.test(family)) return 'times';
  return 'helvetica';
}

function transparent(canvas: HTMLCanvasElement): boolean {
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  for (let y = 0; y < canvas.height; y += 256) {
    const { data } = context.getImageData(0, y, canvas.width, Math.min(256, canvas.height - y));
    for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true;
  }
  return false;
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
  const images = await loadImages(doc, slides);
  for (const canvas of images.values()) {
    // jsPDF asks a canvas for a JPEG file, which has no transparency, but takes PNG as well.
    if (transparent(canvas)) canvas.toDataURL = () => HTMLCanvasElement.prototype.toDataURL.call(canvas, 'image/png');
  }
  slides.forEach((s, i) => {
    if (i > 0) pdf.addPage([wPt, hPt], wPt >= hPt ? 'landscape' : 'portrait');
    const ctx = pdf.context2d as unknown as Ctx2D;
    ctx.save();
    ctx.scale(0.75, 0.75);
    drawSlide(ctx, doc, s, { images, fontFamily: pdfFamily, bulletGlyphs: ['•', 'o', '-'] });
    ctx.restore();
  });
  return { blob: pdf.output('blob'), issues };
}
