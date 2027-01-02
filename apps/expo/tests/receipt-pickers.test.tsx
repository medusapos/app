// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { orderReference } from '@tallyui/components';
import { createOrderBuilder, finalizeOrder, SYSTEM_PRINTER_ID, type PosOrder, type PrinterProfile } from '@tallyui/pos';
import { Platform } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FittedReceiptFrame, fittedFrameWidth, paidReceiptData, ReceiptPickers, resolveReceiptPrinter, ThermalPaidReceipt, thermalPaidPage } from '../components/receipt-pickers';
import { BUILT_IN_PRINTER } from '../lib/printers';

const viewport = vi.hoisted((): { width?: number } => ({}));
vi.mock('react-native', async (importOriginal) => {
  const native = await importOriginal<typeof import('react-native')>();
  return {
    ...native,
    useWindowDimensions: () => {
      const dimensions = native.useWindowDimensions();
      return viewport.width === undefined ? dimensions : { ...dimensions, width: viewport.width };
    },
  };
});

afterEach(() => { cleanup(); delete viewport.width; });

describe('resolveReceiptPrinter', () => {
  const at = (id: string, columns: number, isDefault = false): PrinterProfile =>
    ({ id, name: id, connectionType: 'network', vendor: 'epson', address: '10.0.0.5', columns, isDefault });
  const [bar, till, narrow] = [at('bar', 48), at('till', 42, true), at('narrow', 32)];
  const all = [BUILT_IN_PRINTER, bar, till, narrow];
  const noDefault = [BUILT_IN_PRINTER, narrow, bar, { ...till, isDefault: false }];

  it.each([
    ['80mm, nothing saved: the default', 'thermal-80mm', all, null, null, 'till'],
    ['80mm, no default: the first that fits', 'thermal-80mm', noDefault, null, null, 'bar'],
    ['58mm: the 58mm one', 'thermal-58mm', all, null, null, 'narrow'],
    ['58mm, only 80mm printers: the dialog', 'thermal-58mm', [BUILT_IN_PRINTER, bar, till], null, null, SYSTEM_PRINTER_ID],
    ['the saved dialog', 'thermal-80mm', all, null, SYSTEM_PRINTER_ID, SYSTEM_PRINTER_ID],
    ['the saved printer', 'thermal-80mm', all, null, 'bar', 'bar'],
    ['a saved printer that is gone: the default', 'thermal-80mm', all, null, 'gone', 'till'],
    ['a pick over the saved printer', 'thermal-80mm', all, 'narrow', 'bar', 'narrow'],
    ['Standard: the dialog', 'standard', all, null, null, SYSTEM_PRINTER_ID],
    ['Gift: the dialog', 'gift', all, null, null, SYSTEM_PRINTER_ID],
  ] as const)('%s', (_name, template, printers, pick, saved, id) => {
    expect(resolveReceiptPrinter(template, [...printers], pick, saved).printer.id).toBe(id);
  });

  it('Android: the dialog', () => {
    const original = Platform.OS;
    Platform.OS = 'android';
    try { expect(resolveReceiptPrinter('thermal-80mm', all, null, null).printer.id).toBe(SYSTEM_PRINTER_ID); } finally { Platform.OS = original; }
  });
});

describe('ReceiptPickers', () => {
  // react-native-web leaves className off the DOM.
  type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
  function classes(node: Element): string[] {
    let fiber = (node as unknown as Record<string, Fiber>)[Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!].return;
    while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
    return fiber && typeof fiber.type !== 'string' ? fiber.memoizedProps!.className!.split(/\s+/) : [];
  }

  const network: PrinterProfile = { id: 'kitchen', name: 'Kitchen printer', connectionType: 'network', address: '10.0.0.9' };
  const epson: PrinterProfile = { ...network, id: 'counter', name: 'Counter', vendor: 'epson' };
  const mount = (onTemplateChange = vi.fn()) => {
    render(<><ReceiptPickers templateId="standard" onTemplateChange={onTemplateChange} printers={[BUILT_IN_PRINTER, network]} /><PortalHost /></>);
    return onTemplateChange;
  };

  it('shows Template on Standard Receipt and Printer on the print dialog', () => {
    mount();
    expect(screen.getByText('Template')).toBeTruthy();
    expect(screen.getByTestId('receipt-template-select').textContent).toBe('Standard Receipt');
    expect(screen.getByText('Printer')).toBeTruthy();
    expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Print dialog');
  });

  it('stacks Template and Printer above their selects at 390 px', () => {
    viewport.width = 390;
    mount();
    for (const label of [screen.getByText('Template'), screen.getByText('Printer')]) {
      expect(classes(label)).not.toContain('w-32');
      expect(classes(label.parentElement!)).not.toContain('flex-row');
    }
  });

  it('keeps Template and Printer beside their selects at 1024 px', () => {
    viewport.width = 1024;
    mount();
    for (const label of [screen.getByText('Template'), screen.getByText('Printer')]) {
      expect(classes(label)).toContain('w-32');
      expect(classes(label.parentElement!)).toContain('flex-row');
    }
  });

  it('gives both triggers and every option a 48px minimum height, and both values the theme text colour', () => {
    render(<><ReceiptPickers templateId="thermal-80mm" onTemplateChange={vi.fn()} printers={[epson]} /><PortalHost /></>);
    const template = screen.getByTestId('receipt-template-select');
    const printer = screen.getByTestId('receipt-printer-select');
    expect(classes(template)).toContain('min-h-12');
    expect(classes(printer)).toContain('min-h-12');
    for (const trigger of [template, printer]) expect(classes(trigger.firstElementChild!)).toContain('text-foreground');
    fireEvent.click(template);
    for (const item of screen.getAllByTestId(/^receipt-template-option-/)) expect(classes(item)).toContain('min-h-12');
    fireEvent.click(screen.getByTestId('receipt-template-option-thermal-80mm'));
    fireEvent.click(printer);
    expect(classes(screen.getByTestId('receipt-printer-auto'))).toContain('min-h-12');
    const printers = screen.getAllByTestId(/^receipt-printer-option-/);
    expect(printers.length).toBeGreaterThanOrEqual(2);
    for (const item of printers) expect(classes(item)).toContain('min-h-12');
  });

  it('lists the four templates and picks the 80mm one', () => {
    const onTemplateChange = mount();
    fireEvent.click(screen.getByTestId('receipt-template-select'));
    expect(screen.getAllByTestId(/^receipt-template-option-/).map((item) => item.textContent))
      .toEqual(['Standard Receipt', 'Thermal Receipt (80mm)', 'Thermal Receipt (58mm)', 'Gift Receipt']);
    fireEvent.click(screen.getByTestId('receipt-template-option-thermal-80mm'));
    expect(onTemplateChange).toHaveBeenCalledWith('thermal-80mm');
  });

  it('lists only the printers that can print', () => {
    mount();
    fireEvent.click(screen.getByTestId('receipt-printer-select'));
    expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Print dialog');
    expect(screen.getByTestId('receipt-printer-option-system').textContent).toBe('Print dialog');
    expect(screen.queryByText('Kitchen printer')).toBeNull();
  });

  it('names the printer that fits after Auto, and lists Auto then the print dialog before Counter', () => {
    render(<><ReceiptPickers templateId="thermal-80mm" onTemplateChange={vi.fn()} printers={[epson]} /><PortalHost /></>);
    expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Counter');
    fireEvent.click(screen.getByTestId('receipt-printer-select'));
    expect(screen.getAllByTestId(/^receipt-printer-(auto|option-)/).map((item) => item.textContent)).toEqual(['Auto', 'Print dialog', 'Counter']);
  });

  it('lists only the print dialog for Standard even with an Epson network printer', () => {
    render(<><ReceiptPickers templateId="standard" onTemplateChange={vi.fn()} printers={[epson, BUILT_IN_PRINTER]} /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('receipt-printer-select'));
    expect(screen.getAllByTestId(/^receipt-printer-option-/).map((item) => item.textContent)).toEqual(['Print dialog']);
  });

  it('shows the saved thermal printer, lists reachable options after the dialog and selects Epson', () => {
    const onPrinterChange = vi.fn();
    const picker = (autoPrinterId: string, printerPick: string | null = null) => <><ReceiptPickers templateId="thermal-80mm" onTemplateChange={vi.fn()}
      printers={[epson, network, BUILT_IN_PRINTER]} autoPrinterId={autoPrinterId} printerPick={printerPick} onPrinterChange={onPrinterChange} /><PortalHost /></>;
    const { rerender } = render(picker('deleted'));
    expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Counter');
    fireEvent.click(screen.getByTestId('receipt-printer-select'));
    expect(screen.getAllByTestId(/^receipt-printer-option-/).map((item) => item.textContent)).toEqual(['Print dialog', 'Counter']);
    fireEvent.click(screen.getByTestId('receipt-printer-option-counter'));
    expect(onPrinterChange).toHaveBeenCalledWith('counter');
    rerender(picker('deleted', 'counter'));
    expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Counter');
    fireEvent.click(screen.getByTestId('receipt-printer-select'));
    fireEvent.click(screen.getByTestId('receipt-printer-auto'));
    expect(onPrinterChange).toHaveBeenLastCalledWith(null);
    rerender(picker('counter'));
    expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Counter');
    rerender(picker('counter', BUILT_IN_PRINTER.id));
    expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Print dialog');
    rerender(picker('counter', 'deleted'));
    expect(screen.getByTestId('receipt-printer-select').textContent).toBe('Auto — Counter');
  });
});

describe('ThermalPaidReceipt', () => {
  const order = () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: 1500 });
    return builder.getSnapshot();
  };
  it('keeps the register ID and includes the register name only when supplied', () => {
    const args = { order: order(), store: { name: 'Corner Shop' }, cashier: 'Brenda', registerId: 'register-1' };
    expect(paidReceiptData({ ...args, registerName: 'Front till' }).register).toEqual({ id: 'register-1', name: 'Front till' });
    expect(paidReceiptData(args).register).toEqual({ id: 'register-1', name: '' });
  });
  const mount = () => {
    const page = thermalPaidPage({ paper: '80mm', order: order(), store: { name: 'Corner Shop', address: '1 High St' },
      cashier: 'Brenda', registerId: 'register-1' });
    render(<ThermalPaidReceipt page={page} />);
    return page;
  };

  // The paid footer (paid-footer.test.tsx) now holds the email slot, Print receipt and New sale; the frame holds none.
  it('shows the sale as the template prints it, with no buttons of its own', () => {
    const page = mount();
    const srcdoc = screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc') ?? '';
    expect(srcdoc).toBe(page);
    expect(srcdoc).toContain('Blue shirt');
    expect(srcdoc).toContain('Corner Shop');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('builds the page with the store name, the line and the posOrder reference', () => {
    const sent = order();
    const pos: PosOrder = { ...finalizeOrder(sent), id: 'pos-order-till-ab12cd34', syncStatus: 'pending' };
    const page = thermalPaidPage({ paper: '80mm', order: sent, posOrder: pos, store: { name: 'Corner Shop' },
      cashier: 'Brenda', registerId: 'register-1' });
    expect(page).toContain('Corner Shop');
    expect(page).toContain('Blue shirt');
    expect(page).toContain(orderReference(pos));
  });

  // The sale's PosOrder, under an id of its own so the page shows which id it prints.
  const sent = order();
  const posOrder = (serverRefs?: PosOrder['serverRefs']): PosOrder =>
    ({ ...finalizeOrder(sent), id: 'pos-order-till-ab12cd34', syncStatus: serverRefs ? 'applied' : 'pending', serverRefs });
  const frame = (pos?: PosOrder) => {
    render(<ThermalPaidReceipt page={thermalPaidPage({ paper: '80mm', order: sent, posOrder: pos, store: { name: 'Corner Shop' },
      cashier: 'Brenda', registerId: 'register-1' })} />);
    return screen.getByTestId('receipt-thermal-frame').getAttribute('srcdoc') ?? '';
  };

  it("prints the store's reference, last 8 of the till id and the display number, when the store has the order", () => {
    const pos = posOrder({ orderId: 'order_1', displayId: '42', totalMinor: 1200 });
    const srcdoc = frame(pos);
    expect(srcdoc).toContain(orderReference(pos));
    expect(srcdoc).toContain('ab12cd34 · #42');
    expect(srcdoc).not.toContain(sent.id);
  });

  it('prints the last 8 of the till id while the store has no display number yet', () => {
    const srcdoc = frame(posOrder());
    expect(srcdoc).toContain('ab12cd34');
    expect(srcdoc).not.toMatch(/ab12cd34 · #/);
    expect(srcdoc).not.toContain(sent.id);
  });

  it('without a posOrder the page keeps the order id buildReceiptData gives', () => {
    const srcdoc = frame();
    expect(srcdoc).toContain(sent.id);
    expect(srcdoc).not.toContain('ab12cd34');
  });
});

// #677: Chromium sizes the frame's viewport in whole pixels, so a width that makes the frame only a fraction of a pixel
// taller than its page still leaves it scrolling, with no room counted for the scrollbar.
describe('fittedFrameWidth', () => {
  const right = 399;
  const bar = 15;
  // The frame's final height as FittedReceiptFrame sets it: the box's height over the scale.
  const finalHeight = (natural: number, box: { width: number; height: number }) => box.height / Math.min(1, box.width / natural);

  it.each([{ width: 356, height: 520 }, { width: 389, height: 345.5 }])('never leaves a %o frame scrolling at its final size', (box) => {
    const scrolls: number[] = [];
    // Page heights in steps of 0.01 from below the box's height to past the band where the scrollbar is counted.
    for (let i = Math.floor(box.height * 100) - 4000; i <= Math.ceil(box.height * 1.25 * 100); i++) {
      const height = i / 100;
      const natural = fittedFrameWidth({ right, bar, height }, box);
      if (natural !== right + bar && Math.floor(finalHeight(natural, box)) < Math.ceil(height)) scrolls.push(height);
      expect(natural).toBeGreaterThanOrEqual(right);
      expect(natural).toBeLessThanOrEqual(right + bar);
    }
    expect(scrolls).toEqual([]);
  });

  it('takes the page width under an overlay scrollbar, and counts the scrollbar before the box is laid out', () => {
    expect(fittedFrameWidth({ right, bar: 0, height: 590 }, { width: 356, height: 520 })).toBe(right);
    expect(fittedFrameWidth({ right, bar, height: 590 }, { width: 0, height: 0 })).toBe(right + bar);
  });
});

// #678: a new box (a rotation, a window resize) measures the loaded page again once its frame is resized for that box.
// jsdom lays nothing out, so the box's size comes from a stubbed offsetWidth/Height and react-native-web's onLayout from
// a stubbed ResizeObserver; the frame's document answers as Chromium's does with a classic 15px scrollbar: the bar shows
// only while the 420px page is taller than the frame's own (layout) height.
describe('FittedReceiptFrame', () => {
  const observer: { callback?: ResizeObserverCallback } = {};
  class FakeResizeObserver {
    constructor(callback: ResizeObserverCallback) { observer.callback = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  beforeEach(() => vi.stubGlobal('ResizeObserver', FakeResizeObserver));
  afterEach(() => vi.unstubAllGlobals());

  const mount = () => {
    render(<FittedReceiptFrame page="<div>Receipt</div>" title="Receipt" testID="frame" />);
    const frame = screen.getByTestId('frame') as HTMLIFrameElement;
    const box = frame.parentElement!;
    const size = { width: 0, height: 0 };
    Object.defineProperty(box, 'offsetWidth', { get: () => size.width });
    Object.defineProperty(box, 'offsetHeight', { get: () => size.height });
    // jsdom fires a load of its own (about:blank) when the frame mounts: the page answers only from the test's own load.
    const reads = { count: 0, loaded: false };
    const scrolls = () => 420 > parseFloat(frame.style.height);
    Object.defineProperty(frame, 'contentWindow', { get: () => ({ innerWidth: 500 }) });
    Object.defineProperty(frame, 'contentDocument', { get: () => {
      reads.count++;
      return !reads.loaded ? null : { body: { children: [{ getBoundingClientRect: () => ({ right: 398.4 }) }] },
        documentElement: { clientWidth: 500 - (scrolls() ? 15 : 0), getBoundingClientRect: () => ({ height: 420 }) } };
    } });
    // react-native-web measures the box a tick after the observer reports it.
    const layout = async (width: number, height: number) => {
      Object.assign(size, { width, height });
      await act(async () => {
        observer.callback!([{ target: box } as unknown as ResizeObserverEntry], {} as ResizeObserver);
        await new Promise((done) => setTimeout(done, 0));
      });
    };
    const load = () => { reads.loaded = true; fireEvent.load(frame); };
    return { frame, layout, load, reads, scrolls };
  };

  it('counts the scrollbar once a frame that did not scroll at load scrolls in a shorter box, measuring once', async () => {
    const { frame, layout, load, reads, scrolls } = mount();
    await layout(389, 700);
    load();
    // The page's own width, scaled to 389: 718px tall, so the 420px page does not scroll.
    expect(frame.style.width).toBe('399px');
    expect(scrolls()).toBe(false);
    const before = reads.count;
    await layout(389, 345.5);
    // Unmeasured it would stay 399px wide, scrolling with its scrollbar over the page's right edge.
    expect(frame.style.width).toBe('414px');
    expect(reads.count - before).toBe(1);
  });

  it('keeps the scrollbar it saw at load when a taller box fits the frame not to scroll', async () => {
    const { frame, layout, load, scrolls } = mount();
    await layout(389, 345.5);
    load();
    expect(frame.style.width).toBe('414px');
    // The band: 405px wide is just tall enough (405 x 405 / 389, about 421.7px) not to scroll; forgetting the scrollbar
    // there would narrow it to 399px, which scrolls again with no room for the scrollbar.
    await layout(389, 405);
    expect(frame.style.width).toBe('405px');
    expect(scrolls()).toBe(false);
  });
});
