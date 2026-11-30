// Native's receipt-pdf: Download PDF is web only, and native never offers the button. Metro inlines dynamic
// import() on native, so receipt-pdf.ts would pull jspdf and html2canvas-pro into the native bundle; Metro picks
// this file over it there.

// Copied from receipt-pdf.ts, which this file replaces on native, so both platforms name a file alike.
export function receiptPdfFileName(reference: string): string {
  const safe = reference.replace(/[^A-Za-z0-9_-]/g, '-');
  return safe ? `receipt-${safe}.pdf` : 'receipt.pdf';
}

export async function pdfFromCanvas(_canvas: { width: number; height: number; toDataURL(type: string, quality?: number): string }): Promise<Blob> {
  throw new Error('Download PDF is web only');
}

export async function downloadReceiptPdf(_source: { element: HTMLElement } | { html: string }, _fileName: string): Promise<void> {
  throw new Error('Download PDF is web only');
}
