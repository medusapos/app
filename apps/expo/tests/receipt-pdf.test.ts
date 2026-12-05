// @vitest-environment jsdom
import html2canvas from 'html2canvas-pro';
import { describe, expect, it, vi } from 'vitest';
import { downloadReceiptPdf, pdfFromCanvas, receiptPdfFileName } from '../lib/receipt-pdf';
import { RECEIPT_ZOOM_PRINT_RULES } from '../lib/receipt-zoom';

vi.mock('html2canvas-pro', () => ({ default: vi.fn() }));
vi.mock('uniwind', () => ({ Uniwind: { currentTheme: 'dark' } }));

// A 2x3 red JPEG (from a Chromium canvas), the canvas's picture.
const JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCKALXj/9k=';

describe('receipt PDF', () => {
  it('receiptPdfFileName keeps safe characters and replaces the rest', () => {
    expect(receiptPdfFileName('#A1b2-C3')).toBe('receipt--A1b2-C3.pdf');
    expect(receiptPdfFileName('')).toBe('receipt.pdf');
  });

  it('pdfFromCanvas returns a non-empty PDF blob', async () => {
    const toDataURL = vi.fn((_type: string, _quality?: number) => JPEG);
    const blob = await pdfFromCanvas({ width: 2, height: 3, toDataURL });
    expect(blob.size).toBeGreaterThan(0);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
    // The canvas goes in as a JPEG at 0.95 or more, kept as one (a PNG's pixels would be stored uncompressed).
    expect(toDataURL).toHaveBeenCalledWith('image/jpeg', expect.any(Number));
    expect(toDataURL.mock.calls[0][1]).toBeGreaterThanOrEqual(0.95);
    expect(new TextDecoder('latin1').decode(bytes)).toContain('/DCTDecode');
  });

  it('rasterizes the original element with the zoom reset only in the clone', async () => {
    const parent = document.body.appendChild(document.createElement('div'));
    parent.dataset.print = 'zoom-scale';
    parent.style.transform = 'scale(1.5)';
    const element = parent.appendChild(document.createElement('article'));
    vi.mocked(html2canvas).mockResolvedValue({ width: 2, height: 3, toDataURL: () => JPEG } as HTMLCanvasElement);
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:receipt');
      static revokeObjectURL = vi.fn();
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      await downloadReceiptPdf({ element }, 'receipt.pdf');
      const [target, options] = vi.mocked(html2canvas).mock.calls[0];
      expect(target).toBe(element);
      const clone = document.cloneNode(true) as Document;
      options!.onclone!(clone, clone.querySelector('article')!);
      expect(Array.from(clone.head.querySelectorAll('style')).some((style) => style.textContent?.includes(RECEIPT_ZOOM_PRINT_RULES))).toBe(true);
      expect(parent.style.transform).toBe('scale(1.5)');
      expect(document.head.textContent).not.toContain(RECEIPT_ZOOM_PRINT_RULES);
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      parent.remove();
    }
  });
});
