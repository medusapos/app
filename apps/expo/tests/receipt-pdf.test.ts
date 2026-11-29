import { describe, expect, it } from 'vitest';
import { pdfFromCanvas, receiptPdfFileName } from '../lib/receipt-pdf';

// A 2x3 red PNG, the canvas's picture.
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAEElEQVR4nGP4z8AARAwoFABE0AX7pM/egAAAAABJRU5ErkJggg==';

describe('receipt PDF', () => {
  it('receiptPdfFileName keeps safe characters and replaces the rest', () => {
    expect(receiptPdfFileName('#A1b2-C3')).toBe('receipt--A1b2-C3.pdf');
    expect(receiptPdfFileName('')).toBe('receipt.pdf');
  });

  it('pdfFromCanvas returns a non-empty PDF blob', async () => {
    const blob = await pdfFromCanvas({ width: 2, height: 3, toDataURL: () => PNG });
    expect(blob.size).toBeGreaterThan(0);
    const head = new TextDecoder().decode(new Uint8Array(await blob.arrayBuffer()).slice(0, 5));
    expect(head).toBe('%PDF-');
  });
});
