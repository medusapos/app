// v2's paid-screen Download PDF (web only): the chosen receipt template rasterized to one page and saved as a file,
// no printer involved. jspdf and html2canvas-pro load on press, never with the bundle.
import { RECEIPT_ZOOM_PRINT_RULES } from './receipt-zoom';

export function receiptPdfFileName(reference: string): string {
  const safe = reference.replace(/[^A-Za-z0-9_-]/g, '-');
  return safe ? `receipt-${safe}.pdf` : 'receipt.pdf';
}

// One page the canvas's own size (px), the canvas drawn as a JPEG filling it. jsPDF stores a PNG's pixels
// uncompressed (about 3 MB for one item); a JPEG at 0.95 stays sharp at scale 2 and is well under 300 KB.
export async function pdfFromCanvas(canvas: { width: number; height: number; toDataURL(type: string, quality?: number): string }): Promise<Blob> {
  const { jsPDF } = await import('jspdf');
  const { width, height } = canvas;
  const doc = new jsPDF({ unit: 'px', format: [width, height], orientation: width > height ? 'landscape' : 'portrait',
    hotfixes: ['px_scaling'] });
  doc.addImage(canvas.toDataURL('image/jpeg', 0.95), 'JPEG', 0, 0, width, height);
  return doc.output('blob');
}

type RasterizeOptions = { width?: number; height?: number; onclone?: (document: Document) => void;
  ignoreElements?: (element: Element) => boolean };

async function rasterize(element: HTMLElement, options?: RasterizeOptions): Promise<HTMLCanvasElement> {
  const { default: html2canvas } = await import('html2canvas-pro');
  return html2canvas(element, { scale: 2, backgroundColor: '#ffffff', ...options });
}

// A Standard receipt is always the light one, whatever theme the till shows: Uniwind's theme is one class on <html>
// (it removes the others before adding it), so html2canvas's cloned document swaps it for light. The live page is
// never touched, so the screen does not flash. Uniwind loads on press too: vitest cannot parse its React Native import.
// What Print hides (dataSet print: 'hide', the cashier-only parts) is left out too: html2canvas ignores @media print.
async function rasterizeLight(element: HTMLElement): Promise<HTMLCanvasElement> {
  const { Uniwind } = await import('uniwind');
  return rasterize(element, { ignoreElements: (el) => el.getAttribute('data-print') === 'hide', onclone: (clone) => {
    clone.documentElement.classList.remove(Uniwind.currentTheme);
    clone.documentElement.classList.add('light');
    const style = clone.createElement('style');
    style.textContent = RECEIPT_ZOOM_PRINT_RULES;
    clone.head.appendChild(style);
  } });
}

// A thermal page renders in a hidden same-origin frame (never allow-scripts) at its own width, not the paid screen's
// scaled preview. The body spans the whole frame, so it is rasterized to the page's own right edge (as the paid
// screen's frame measures it) and its scroll height. html2canvas draws on a canvas of the frame's own document, which
// Chromium wipes to transparent when the frame is removed: it is copied to one of the app's first.
async function rasterizePage(html: string): Promise<HTMLCanvasElement> {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position: fixed; left: -10000px; top: 0; width: 800px; height: 600px; border: 0;';
  try {
    const loaded = new Promise<void>((resolve) => frame.addEventListener('load', () => resolve(), { once: true }));
    frame.srcdoc = html;
    document.body.appendChild(frame);
    await loaded;
    const body = frame.contentDocument?.body;
    if (!body) throw new Error('The receipt page did not load');
    const right = Math.max(0, ...Array.from(body.children, (el) => el.getBoundingClientRect().right));
    const drawn = await rasterize(body, { width: Math.ceil(right) || body.scrollWidth, height: body.scrollHeight });
    const canvas = document.createElement('canvas');
    canvas.width = drawn.width;
    canvas.height = drawn.height;
    canvas.getContext('2d')!.drawImage(drawn, 0, 0);
    return canvas;
  } finally {
    frame.remove();
  }
}

export async function downloadReceiptPdf(source: { element: HTMLElement } | { html: string }, fileName: string): Promise<void> {
  const canvas = 'element' in source ? await rasterizeLight(source.element) : await rasterizePage(source.html);
  const blob = await pdfFromCanvas(canvas);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
