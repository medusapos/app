// @vitest-environment jsdom
import { formatMoney } from '@tallyui/core';
import { renderReceiptHtml, SYSTEM_PRINT_TIMING, type PrintJob, type PrintTransport } from '@tallyui/pos';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatReceiptDate } from './format-date';
import { giftReceiptData, giftReceiptPage, printReceiptPage, RECEIPT_TEMPLATES, receiptHtmlPage, receiptPrintPage, receiptTemplatePage, sampleReceipt, standardReceiptPage } from './receipt-templates';

const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');
const store = { name: 'Test shop', address: '1 High Street', currency: 'EUR' };

describe('RECEIPT_TEMPLATES', () => {
  it('lists Standard, both thermal templates, then Gift', () => {
    expect(RECEIPT_TEMPLATES).toEqual([
      { id: 'standard', name: 'Standard Receipt', tag: 'HTML' },
      { id: 'thermal-80mm', name: 'Thermal Receipt (80mm)', tag: 'Thermal 80mm', paper: '80mm', page: true },
      { id: 'thermal-58mm', name: 'Thermal Receipt (58mm)', tag: 'Thermal 58mm', paper: '58mm', page: true },
      { id: 'gift', name: 'Gift Receipt', tag: 'HTML', page: true },
    ]);
  });
});

describe('receiptTemplatePage', () => {
  it("is a whole page around TallyUI's rendered sample sale, with no script", () => {
    const receipt = sampleReceipt(store);
    const page = parse(receiptTemplatePage('80mm', receipt));
    expect(page.querySelector('script')).toBeNull();
    expect(page.title).toBe('Receipt');
    const text = page.body.textContent ?? '';
    for (const expected of ['Test shop', '1 High Street', 'Sample item', 'Another item', 'Thank you']) {
      expect(text).toContain(expected);
    }
    expect(text).toContain(formatMoney({ amount: 1750, currency: 'EUR' }));
    expect(page.body.innerHTML).toBe(renderReceiptHtml(receipt, { paper: '80mm' }));
  });

  it('lays the 58mm paper out narrower than the 80mm', () => {
    const receipt = sampleReceipt(store);
    const narrow = receiptTemplatePage('58mm', receipt);
    const wide = receiptTemplatePage('80mm', receipt);
    expect(narrow).not.toBe(wide);
    expect(parse(narrow).body.firstElementChild?.getAttribute('style')).toContain('width: 32ch');
    expect(parse(wide).body.firstElementChild?.getAttribute('style')).toContain('width: 48ch');
  });
});

describe('awaiting store on the Standard and Gift pages', () => {
  const receipt = sampleReceipt(store);
  const awaiting = { ...receipt, awaitingStore: true as const };

  it.each([standardReceiptPage, giftReceiptPage])('%s starts the body with the line only when awaiting', (page) => {
    expect(page(awaiting)).toContain('<body><div data-receipt-awaiting-store="">Awaiting store · not yet confirmed</div>');
    expect(page(receipt)).not.toContain('Awaiting store · not yet confirmed');
  });

  it('keeps the line as wide as its text on the pages measured by their right edge', () => {
    for (const page of [receiptTemplatePage('80mm', awaiting), receiptTemplatePage('58mm', awaiting), giftReceiptPage(awaiting)]) {
      expect(page).toContain('[data-receipt-awaiting-store] { width: fit-content }');
    }
  });

  it("matches the first element of TU's awaiting thermal receipt", () => {
    const line = parse(receiptTemplatePage('80mm', awaiting)).body.firstElementChild!.outerHTML;
    for (const page of [standardReceiptPage, giftReceiptPage]) expect(page(awaiting)).toContain(`<body>${line}`);
  });
});

describe('standardReceiptPage', () => {
  it("is a whole page of TallyUI's Standard receipt, with no script, dated as the on-screen Receipt", () => {
    const now = new Date('2026-12-09T10:30:00Z');
    const page = parse(standardReceiptPage(sampleReceipt(store, now)));
    expect(page.querySelector('script')).toBeNull();
    expect(page.title).toBe('Receipt');
    const text = page.body.textContent ?? '';
    for (const expected of ['Test shop', 'Sample', 'Sample item', 'Another item', formatReceiptDate(now.toISOString())]) {
      expect(text).toContain(expected);
    }
    expect(text).toContain(formatMoney({ amount: 1750, currency: 'EUR' }));
  });
});

describe('Gift Receipt', () => {
  const receipt = sampleReceipt({ ...store, address: '1 High Street\n Suite B ' });
  Object.assign(receipt.header, { orderNumber: 'G123', customer: 'Ada', cashier: 'Sam' });
  Object.assign(receipt.lineItems[0]!, { attributes: { Size: 'M' }, sku: 'TS-M', unitPriceMinor: 1234 });
  receipt.totals.totalMinor = 4321;
  receipt.footer.note = 'Happy birthday, Ada!';

  it('shows the items, gift message and return policy without money', () => {
    const page = parse(giftReceiptPage(receipt));
    expect(page.title).toBe('Gift receipt');
    expect(page.body.firstElementChild?.getAttribute('style')).toContain('width: 360px');
    const text = page.body.textContent ?? '';
    for (const expected of ['Gift Receipt', 'Test shop', '1 High Street', 'Suite B', '#G123', formatReceiptDate(receipt.header.date),
      'Cashier Sam', 'Customer Ada', 'Items may be returned or exchanged within 30 days with this receipt.']) expect(text).toContain(expected);
    expect(text).toMatch(/A message for you\s*Happy birthday, Ada!/);
    expect(Array.from(page.querySelectorAll('th'), cell => cell.textContent)).toEqual(['Item', 'SKU', 'Qty']);
    expect(Array.from(page.querySelectorAll('tbody tr'), row => Array.from(row.querySelectorAll('td'), cell => cell.textContent)))
      .toEqual([['Sample itemSize: M', 'TS-M', '2'], ['Another item', '', '1']]);
    expect(text).not.toMatch(/12[.,]34|43[.,]21|€|\b(?:Total|Subtotal|Tax|Change|Cash)\b/i);
  });

  it('writes one # for a store order whose number already has it', () => {
    const page = giftReceiptPage({ ...receipt, header: { ...receipt.header, orderNumber: '#1042' } });
    expect(parse(page).body.textContent).toContain('#1042');
    expect(page).not.toContain('##');
  });

  it('ends with the order number and the local day of the sale, or the number alone for an unreadable date', () => {
    const foot = (header: Partial<typeof receipt.header>) => {
      const line = parse(giftReceiptPage({ ...receipt, header: { ...receipt.header, ...header } })).body.firstElementChild?.lastElementChild?.lastElementChild;
      expect(line?.getAttribute('style')).toMatch(/white-space:\s*nowrap/);
      return line?.textContent;
    };
    // Local parts: one end of the day is another day in UTC, whichever side of UTC the test runs on.
    for (const at of [new Date(2026, 11, 23, 12), new Date(2026, 11, 23, 0, 5), new Date(2026, 11, 23, 23, 55)]) {
      expect(foot({ date: at.toISOString() })).toBe('#G123 · 2026-12-23');
    }
    expect(foot({ orderNumber: '#1042', date: new Date(2026, 0, 5, 12).toISOString() })).toBe('#1042 · 2026-01-05');
    for (const date of ['', 'not a date']) expect(foot({ date })).toBe('#G123');
  });

  it('omits an absent gift message and labels a till session Till', () => {
    const page = giftReceiptPage({ ...receipt, footer: {}, header: { ...receipt.header, cashierKind: 'till' } });
    expect(page).not.toContain('A message for you');
    expect(parse(page).body.textContent).toContain('Till Sam');
  });

  it('keeps money fields out of the gift data at every depth', () => {
    function checkKeys(value: unknown) {
      if (!value || typeof value !== 'object') return;
      for (const [key, child] of Object.entries(value)) {
        expect(key).not.toMatch(/^(?:amount|detail|total|subtotal|payments|change|taxes|discounts)$|minor$/i);
        checkKeys(child);
      }
    }
    checkKeys(giftReceiptData(receipt));
  });

  it('routes gift, Standard and thermal pages to the appropriate renderer', () => {
    expect(receiptPrintPage('gift', receipt)).toBe(giftReceiptPage(receipt));
    expect(receiptHtmlPage('standard', receipt)).toBeUndefined();
    expect(receiptHtmlPage('thermal-80mm', receipt)).toBe(receiptTemplatePage('80mm', receipt));
  });
});

describe('printReceiptPage', () => {
  afterEach(() => {
    document.getElementById('tallyui-print-frame')?.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('prints each page as a test job, in call order, through the given transport', async () => {
    const jobs: PrintJob[] = [];
    const fake: PrintTransport = { name: 'fake', print: async (job) => { jobs.push(job); } };
    await Promise.all([printReceiptPage('<p>one</p>', fake), printReceiptPage('<p>two</p>', fake)]);
    expect(jobs.map(({ kind, html }) => ({ kind, html }))).toEqual([
      { kind: 'test', html: '<p>one</p>' },
      { kind: 'test', html: '<p>two</p>' },
    ]);
    expect(jobs[0]!.id).not.toBe(jobs[1]!.id);
  });

  it('rejects when the transport fails, and the next print still goes through', async () => {
    const failing: PrintTransport = { name: 'failing', print: async () => { throw new Error('jammed'); } };
    await expect(printReceiptPage('<p>one</p>', failing)).rejects.toThrow('jammed');
    const jobs: PrintJob[] = [];
    await printReceiptPage('<p>two</p>', { name: 'fake', print: async (job) => { jobs.push(job); } });
    expect(jobs.map(({ html }) => html)).toEqual(['<p>two</p>']);
  });

  it("with no transport, prints in TallyUI's hidden frame through the print dialog, not the app's page", async () => {
    vi.useFakeTimers();
    const appPrint = vi.spyOn(window, 'print').mockImplementation(() => {});
    const done = printReceiptPage(receiptTemplatePage('80mm', sampleReceipt({ name: 'Frame shop', currency: 'USD' })));
    // The queue hands the job to the transport a few microtasks later; the frame is written then.
    await vi.advanceTimersByTimeAsync(0);
    const frame = document.getElementById('tallyui-print-frame') as HTMLIFrameElement;
    expect(frame).toBeTruthy();
    const framePrint = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    // jsdom has no window focus(); the transport focuses the frame before printing.
    vi.spyOn(frame.contentWindow!, 'focus').mockImplementation(() => {});
    await vi.advanceTimersByTimeAsync(SYSTEM_PRINT_TIMING.renderDelayMs);
    expect(document.getElementById('tallyui-print-frame')).toBe(frame);
    expect(frame.contentDocument!.body.textContent).toContain('Frame shop');
    expect(framePrint).toHaveBeenCalledOnce();
    expect(appPrint).not.toHaveBeenCalled();
    const win = frame.contentWindow as Window & typeof globalThis;
    win.dispatchEvent(new win.Event('afterprint'));
    await expect(done).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(SYSTEM_PRINT_TIMING.removeDelayMs);
  });
});
