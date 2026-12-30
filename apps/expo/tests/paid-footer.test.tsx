// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createOrderBuilder, PrintError } from '@tallyui/pos';
import { Activity, type ComponentProps, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PaidFooter, paidPrintedLabel, PRINT_AND_NEW_SALE_LABEL } from '../components/paid-footer';
import { thermalPaidPage } from '../components/receipt-pickers';
import { SALE_DONE_TOAST_MS } from '../components/sale-done-toast';
import { NetworkPrintError } from '../lib/print-failure';
import { printSalePage } from '../lib/receipt-templates';

vi.mock('@tallyui/components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tallyui/components')>();
  return { ...actual, Button: (props: ComponentProps<typeof actual.Button>) =>
    <actual.Button {...props} dataSet={{ class: props.className ?? '', size: props.size ?? '', variant: props.variant ?? 'default' }} /> };
});

// The print dialog, observed; the rest of the module (templates, page) stays real.
vi.mock('../lib/receipt-templates', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/receipt-templates')>(),
  printSalePage: vi.fn(),
}));

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('paidPrintedLabel', () => {
  it('names a network printer that confirmed the print', () => {
    expect(paidPrintedLabel({ id: 'counter', name: 'Counter', connectionType: 'network', address: '10.0.0.5' }, 'web'))
      .toBe('Printed to Counter');
  });

  it('says the print dialog on the web without a network printer', () => {
    expect(paidPrintedLabel(undefined, 'web')).toBe('Sent to the print dialog');
  });

  it('says nothing on a native build without a printer', () => {
    expect(paidPrintedLabel(undefined, 'ios')).toBeUndefined();
    expect(paidPrintedLabel(undefined, 'android')).toBeUndefined();
  });
});

describe('PaidFooter', () => {
  const mount = ({ print = vi.fn(), newSale = vi.fn(), email = true }: {
    print?: () => void | Promise<void>; newSale?: () => void; email?: boolean;
  } = {}) => {
    render(<PaidFooter emailReceipt={email ? <button type="button">email slot</button> : undefined} print={print} newSale={newSale} />);
    return { print, newSale };
  };
  const printButton = () => screen.getByRole('button', { name: 'Print receipt' });
  beforeEach(() => { vi.mocked(printSalePage).mockReset(); });

  it('starts with Print receipt and reports no success on mount', () => {
    const onPrintDone = vi.fn();
    render(<PaidFooter print={vi.fn()} newSale={vi.fn()} onPrintDone={onPrintDone} />);
    expect(printButton()).toBeTruthy();
    expect(onPrintDone).not.toHaveBeenCalled();
  });

  it('reports a successful print without showing the destination in the footer', async () => {
    const onPrintDone = vi.fn();
    render(<PaidFooter printedLabel="Printed to Counter" print={() => Promise.resolve()} newSale={vi.fn()} onPrintDone={onPrintDone} />);
    await act(async () => { fireEvent.click(printButton()); });
    expect(onPrintDone).toHaveBeenCalledExactlyOnceWith();
    expect(screen.queryByTestId('paid-print-done')).toBeNull();
  });

  it('does not undo a successful print on unmount', async () => {
    const onPrintDone = vi.fn();
    const { unmount } = render(<PaidFooter printedLabel="Printed to Counter" print={() => Promise.resolve()}
      newSale={vi.fn()} onPrintDone={onPrintDone} />);
    await act(async () => { fireEvent.click(printButton()); });
    expect(onPrintDone).toHaveBeenCalledExactlyOnceWith();
    unmount();
    expect(onPrintDone).toHaveBeenCalledExactlyOnceWith();
  });

  it('reports no success when a network print fails', async () => {
    const onPrintDone = vi.fn();
    const print = () => Promise.reject(new NetworkPrintError(new Error('offline')));
    render(<PaidFooter printedLabel="Printed to Counter" print={print} newSale={vi.fn()} onPrintDone={onPrintDone} />);
    await act(async () => { fireEvent.click(printButton()); });
    expect(onPrintDone).not.toHaveBeenCalled();
  });

  it('says where a plain print went and offers Print again', () => {
    render(<PaidFooter printedLabel="Sent to the print dialog" print={vi.fn()} newSale={vi.fn()} />);
    expect(screen.queryByTestId('paid-print-done')).toBeNull();
    fireEvent.click(printButton());
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Sent to the print dialog');
    expect(screen.getByRole('button', { name: 'Print again' })).toBeTruthy();
  });

  it('shows Printed to only after the printer confirms', async () => {
    let finish!: () => void;
    const print = () => new Promise<void>((resolve) => { finish = resolve; });
    render(<PaidFooter printedLabel="Printed to Counter" print={print} newSale={vi.fn()} />);
    fireEvent.click(printButton());
    expect(screen.queryByTestId('paid-print-done')).toBeNull();
    expect(within(printButton()).getByTestId('paid-print-loading')).toBeTruthy();
    expect(within(printButton()).getByText('Print receipt')).toBeTruthy();
    expect(printButton().getAttribute('aria-disabled')).toBe('true');
    await act(async () => { finish(); });
    expect(screen.queryByTestId('paid-print-loading')).toBeNull();
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Printed to Counter');
    expect(screen.getByRole('button', { name: 'Print again' }).getAttribute('aria-disabled')).not.toBe('true');
  });

  it('a failed print shows no printed line and keeps Print receipt', async () => {
    render(<PaidFooter printedLabel="Printed to Counter" print={() => Promise.reject(new NetworkPrintError(new Error('offline')))} newSale={vi.fn()} />);
    await act(async () => { fireEvent.click(printButton()); });
    expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Check the printer's address and that it is on.");
    expect(screen.queryByTestId('paid-print-done')).toBeNull();
    expect(printButton()).toBeTruthy();
  });

  it('keeps the unsupported network printer message across a remount', async () => {
    const error = new NetworkPrintError(new PrintError('unsupported', 'Counter is not an Epson or Star network printer'));
    const footer = <PaidFooter autoPrint={Promise.reject(error)} print={vi.fn()} newSale={vi.fn()} />;
    const view = render(footer);
    expect((await screen.findByTestId('paid-print-status')).textContent).toBe(error.message);
    view.unmount();
    render(footer);
    expect(screen.getByTestId('paid-print-status').textContent).toBe(error.message);
  });

  it.each([{ code: 'ERR_PRINT_INCOMPLETE' }, new Error('Printing did not complete')])('returns to idle when the iOS dialog closes (%o)', async (error) => {
    let cancel!: () => void;
    const print = () => new Promise<void>((_resolve, reject) => { cancel = () => reject(error); });
    render(<PaidFooter printedLabel="Sent to the print dialog" print={print} newSale={vi.fn()} />);
    fireEvent.click(printButton());
    expect(screen.getByTestId('paid-print-loading')).toBeTruthy();
    await act(async () => { cancel(); });
    expect(screen.queryByTestId('paid-print-loading')).toBeNull();
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
    expect(screen.queryByTestId('paid-print-done')).toBeNull();
    expect(printButton().getAttribute('aria-disabled')).not.toBe('true');
  });

  it('shows the generic failure for a system print error', async () => {
    mount({ print: () => Promise.reject(new PrintError('failed', 'no dialog')) });
    await act(async () => { fireEvent.click(printButton()); });
    expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Try again.");
  });

  it('a failure after a success keeps Print again', async () => {
    let fail!: (error: Error) => void;
    const print = vi.fn<() => Promise<void>>().mockResolvedValueOnce().mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => { fail = reject; }));
    render(<PaidFooter printedLabel="Printed to Counter" print={print} newSale={vi.fn()} />);
    await act(async () => { fireEvent.click(printButton()); });
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Printed to Counter');
    fireEvent.click(screen.getByRole('button', { name: 'Print again' }));
    expect(screen.getByRole('button', { name: 'Print again' }).getAttribute('aria-disabled')).toBe('true');
    await act(async () => { fail(new NetworkPrintError(new Error('offline'))); });
    expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Check the printer's address and that it is on.");
    expect(screen.queryByTestId('paid-print-done')).toBeNull();
    expect(screen.getByRole('button', { name: 'Print again' })).toBeTruthy();
  });

  it('an auto-print that succeeds says so, and a remount keeps it', async () => {
    let finish!: () => void;
    const autoPrint = new Promise<void>((resolve) => { finish = resolve; });
    const footer = <PaidFooter printedLabel="Printed to Counter" autoPrint={autoPrint} print={vi.fn()} newSale={vi.fn()} />;
    const view = render(footer);
    await act(async () => { finish(); });
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Printed to Counter');
    expect(screen.getByRole('button', { name: 'Print again' })).toBeTruthy();
    view.unmount();
    render(footer);
    expect(screen.getByTestId('paid-print-done').textContent).toBe('Printed to Counter');
    expect(screen.getByRole('button', { name: 'Print again' })).toBeTruthy();
  });

  it('without printedLabel a successful print shows no line', async () => {
    mount({ print: () => Promise.resolve() });
    await act(async () => { fireEvent.click(printButton()); });
    expect(screen.queryByTestId('paid-print-done')).toBeNull();
    expect(printButton()).toBeTruthy();
  });

  it('the done button reads doneLabel when given, New sale otherwise', () => {
    const props = { print: vi.fn(), newSale: vi.fn() };
    const { rerender } = render(<PaidFooter {...props} doneLabel="Back" />);
    expect(screen.getByTestId('paid-new-sale').textContent).toBe('Back');
    rerender(<PaidFooter {...props} />);
    expect(screen.getByTestId('paid-new-sale').textContent).toBe('New sale');
  });

  it('holds New sale with a loader only while waiting for auto-print to fire', () => {
    const props = { print: vi.fn(), newSale: vi.fn(), doneLabel: PRINT_AND_NEW_SALE_LABEL };
    const { rerender } = render(<PaidFooter {...props} autoPrintPending />);
    const button = screen.getByRole('button', { name: 'Print receipt · New sale' });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(within(button).getByTestId('paid-new-sale-loading')).toBeTruthy();
    rerender(<PaidFooter {...props} />);
    expect(button.getAttribute('aria-disabled')).not.toBe('true');
    expect(screen.queryByTestId('paid-new-sale-loading')).toBeNull();
  });

  it('uses the large size for New sale but not Print receipt', () => {
    mount();
    expect(screen.getByTestId('paid-new-sale').getAttribute('data-size')).toBe('lg');
    expect(screen.getByTestId('paid-print').getAttribute('data-size')).not.toBe('lg');
    expect(screen.getByTestId('paid-new-sale').dataset.class?.split(/\s+/)).not.toContain('h-11');
    expect(screen.getByTestId('paid-print').dataset.class?.split(/\s+/)).toContain('h-11');
    expect(screen.getByTestId('paid-new-sale').dataset.variant).toBe('default');
    expect(screen.getByTestId('paid-print').dataset.variant).toBe('outline');
  });

  it('printPrimary puts outlined Back first and the large filled Print button last', () => {
    render(<PaidFooter printPrimary doneLabel="Back" emailReceipt={<button>email</button>}
      downloadPdf={vi.fn()} print={vi.fn()} newSale={vi.fn()} />);
    const buttons = within(screen.getByTestId('paid-footer')).getAllByRole('button');
    expect(buttons[0]).toBe(screen.getByTestId('paid-new-sale'));
    expect(buttons.at(-1)).toBe(screen.getByTestId('paid-print'));
    expect(screen.getByTestId('paid-new-sale').dataset.variant).toBe('outline');
    expect(screen.getByTestId('paid-new-sale').dataset.size).not.toBe('lg');
    expect(screen.getByTestId('paid-new-sale').dataset.class?.split(/\s+/)).toContain('h-11');
    expect(printButton().dataset.class?.split(/\s+/)).not.toContain('h-11');
    expect(screen.getByTestId('paid-download-pdf').dataset.class?.split(/\s+/)).toContain('h-11');
    expect(printButton().dataset.variant).toBe('default');
    expect(printButton().dataset.size).toBe('lg');
  });

  it('printPrimary offers Print again without a destination and keeps it after a later failure', async () => {
    const print = vi.fn<() => Promise<void>>().mockResolvedValueOnce().mockRejectedValueOnce(new Error('offline'));
    render(<PaidFooter printPrimary print={print} newSale={vi.fn()} />);
    await act(async () => { fireEvent.click(printButton()); });
    expect(screen.getByTestId('paid-print').textContent).toBe('Print again');
    expect(screen.queryByTestId('paid-print-done')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('paid-print')); });
    expect(screen.getByTestId('paid-print-status')).toBeTruthy();
    expect(screen.getByTestId('paid-print').textContent).toBe('Print again');
  });

  it('printPrimary keeps Print receipt after failure or cancellation and only reports failure', async () => {
    const print = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce({ code: 'ERR_PRINT_INCOMPLETE' });
    render(<PaidFooter printPrimary print={print} newSale={vi.fn()} />);
    await act(async () => { fireEvent.click(printButton()); });
    expect(screen.getByTestId('paid-print-status')).toBeTruthy();
    expect(screen.getByTestId('paid-print').textContent).toBe('Print receipt');
    await act(async () => { fireEvent.click(printButton()); });
    expect(screen.getByTestId('paid-print').textContent).toBe('Print receipt');
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
    expect(screen.queryByTestId('paid-print-done')).toBeNull();
  });

  it('keeps New sale from shrinking beside the receipt actions by default', () => {
    mount();
    const classes = screen.getByTestId('paid-new-sale').getAttribute('data-class')?.split(/\s+/);
    expect(classes).toContain('shrink-0');
    expect(classes).not.toContain('w-full');
  });

  it('centres the footer actions with tighter spacing', () => {
    mount();
    const footer = screen.getByTestId('paid-footer');
    type Fiber = { memoizedProps?: { testID?: string; className?: string }; return: Fiber | null };
    const key = Object.keys(footer).find((name) => name.startsWith('__reactFiber$'))!;
    let fiber: Fiber | null = (footer as unknown as Record<string, Fiber>)[key];
    while (fiber && fiber.memoizedProps?.testID !== 'paid-footer') fiber = fiber.return;
    const classes = fiber?.memoizedProps?.className?.split(/\s+/);
    for (const name of ['items-center', 'gap-2', 'p-3']) expect(classes).toContain(name);
    for (const name of ['items-start', 'gap-3', 'p-4']) expect(classes).not.toContain(name);
  });

  it('puts New sale first at full width when primaryFirst is set', () => {
    render(<PaidFooter primaryFirst emailReceipt={<button>email</button>} print={vi.fn()} newSale={vi.fn()} />);
    const button = screen.getByTestId('paid-new-sale');
    expect(screen.getByTestId('paid-footer').firstElementChild).toBe(button);
    expect(button.getAttribute('data-class')?.split(/\s+/)).toContain('w-full');
  });

  it('holds the email slot, then Print receipt, then New sale, in one print-hidden bar', () => {
    mount();
    const footer = screen.getByTestId('paid-footer');
    expect(footer.getAttribute('data-print')).toBe('hide');
    expect(within(footer).getAllByRole('button').map((button) => button.textContent))
      .toEqual(['email slot', 'Print receipt', 'New sale']);
    expect(within(footer).getByTestId('paid-print').textContent).toBe('Print receipt');
    expect(within(footer).getByTestId('paid-new-sale').textContent).toBe('New sale');
  });

  it('ends the footer row with the notice after New sale and floats the print failure separately', async () => {
    render(<PaidFooter emailReceipt={<button data-testid="email-slot">email slot</button>} notice={<p data-testid="notice">sent</p>}
      print={() => Promise.reject(new Error('offline'))} newSale={vi.fn()} />);
    await act(async () => { fireEvent.click(printButton()); });
    const failure = screen.getByTestId('paid-print-failed');
    const children = Array.from(screen.getByTestId('paid-footer').children);
    expect(children).not.toContain(failure);
    expect(children.filter(child => child !== failure.parentElement).map(child => child.getAttribute('data-testid')))
      .toEqual(['email-slot', 'paid-print', 'paid-new-sale', 'notice']);
    expect(within(failure).getByTestId('paid-print-status')).toBeTruthy();
  });

  it('closes just the current print warning and shows the next failure', async () => {
    const onPrintDone = vi.fn();
    render(<PaidFooter print={() => Promise.reject(new Error('offline'))} newSale={vi.fn()} onPrintDone={onPrintDone} />);
    await act(async () => { fireEvent.click(printButton()); });
    const failure = screen.getByTestId('paid-print-failed');
    expect(failure.getAttribute('role')).toBe('alert');
    expect(within(failure).getByText("Receipt didn't print")).toBeTruthy();
    expect(within(failure).getByTestId('paid-print-status').textContent).toBe("Couldn't print. Try again.");
    const close = within(failure).getByTestId('paid-print-failed-close');
    expect(close.getAttribute('aria-label')).toBe('Close');
    expect(onPrintDone).not.toHaveBeenCalled();
    onPrintDone.mockClear();
    fireEvent.click(close);
    expect(screen.queryByTestId('paid-print-failed')).toBeNull();
    expect(screen.queryByText("Receipt didn't print")).toBeNull();
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
    expect(printButton().getAttribute('aria-disabled')).not.toBe('true');
    expect(onPrintDone).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(printButton()); });
    expect(within(screen.getByTestId('paid-print-failed')).getByTestId('paid-print-status').textContent)
      .toBe("Couldn't print. Try again.");
  });

  it('asks to check the printer before printing again when it answered with a failure', async () => {
    const error = new NetworkPrintError(new PrintError('failed', 'Epson ePOS HTTP 500'));
    mount({ print: () => Promise.reject(error) });
    await act(async () => { fireEvent.click(printButton()); });
    const failure = screen.getByTestId('paid-print-failed');
    expect(within(failure).getByText('Print not confirmed')).toBeTruthy();
    expect(within(failure).getByTestId('paid-print-status').textContent)
      .toBe("Couldn't confirm the print. Check the printer before printing again.");
  });

  it.each([
    ['Epson print failed (code: EPTR_REC_EMPTY)', 'Print not confirmed',
      'Check the paper and close the cover. See whether the receipt came out before printing again.'],
    ['Epson ePOS printer at http://10.0.0.5:8008 did not answer within 15000 ms', "Receipt didn't print",
      'The printer did not answer. Check it is on and connected, then try again.'],
  ])('says what to check on the printer: %s', async (message, title, text) => {
    mount({ print: () => Promise.reject(new NetworkPrintError(new PrintError('failed', message))) });
    await act(async () => { fireEvent.click(printButton()); });
    const failure = screen.getByTestId('paid-print-failed');
    expect(within(failure).getByText(title)).toBeTruthy();
    expect(within(failure).getByTestId('paid-print-status').textContent).toBe(text);
  });

  it('keeps a closed auto-print warning hidden after remounting with the same job', async () => {
    const footer = <PaidFooter autoPrint={Promise.reject(new Error('offline'))} print={vi.fn()} newSale={vi.fn()} />;
    const view = render(footer);
    fireEvent.click(await screen.findByTestId('paid-print-failed-close'));
    expect(screen.queryByTestId('paid-print-failed')).toBeNull();
    view.unmount();
    await act(async () => { render(footer); });
    expect(screen.queryByTestId('paid-print-failed')).toBeNull();
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
  });

  it('stacks PDF downloaded with the print warning and expires only the PDF message', async () => {
    vi.useFakeTimers();
    render(<PaidFooter print={() => Promise.reject(new Error('offline'))} downloadPdf={() => Promise.resolve()} newSale={vi.fn()} />);
    await act(async () => { fireEvent.click(printButton()); });
    await act(async () => { fireEvent.click(pdfButton()); });
    expect(screen.getByTestId('paid-pdf-done').parentElement).toBe(screen.getByTestId('paid-print-failed').parentElement);
    act(() => { vi.advanceTimersByTime(SALE_DONE_TOAST_MS); });
    expect(screen.queryByTestId('paid-pdf-done')).toBeNull();
    expect(screen.getByTestId('paid-print-failed')).toBeTruthy();
  });

  it('shows only Print receipt and New sale without an email slot', () => {
    mount({ email: false });
    expect(within(screen.getByTestId('paid-footer')).getAllByRole('button').map((button) => button.textContent))
      .toEqual(['Print receipt', 'New sale']);
  });

  it('prints once and shows no status for a plain print', () => {
    const { print } = mount();
    fireEvent.click(printButton());
    expect(print).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('paid-print-loading')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Print again' })).toBeNull();
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
    expect(printButton().getAttribute('aria-disabled')).not.toBe('true');
  });

  it('a print that throws at once shows the print failure', async () => {
    const print = vi.fn<() => void>(() => { throw new Error('no dialog'); });
    mount({ print });
    await act(async () => { fireEvent.click(printButton()); });
    expect(await screen.findByTestId('paid-print-status')).toBeTruthy();
    expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Try again.");
    expect(print).toHaveBeenCalledTimes(1);
    expect(printButton().getAttribute('aria-disabled')).not.toBe('true');
  });

  it('holds Print while a print is pending and says so when it fails', async () => {
    let fail!: (error: Error) => void;
    const print = vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
    mount({ print });
    await act(async () => { fireEvent.click(printButton()); });
    expect(print).toHaveBeenCalledTimes(1);
    expect(printButton().getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('paid-print-loading')).toBeTruthy();
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
    await act(async () => { fail(new Error('no dialog')); });
    expect(screen.queryByTestId('paid-print-loading')).toBeNull();
    expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Try again.");
    expect(printButton().getAttribute('aria-disabled')).not.toBe('true');
  });

  it('holds Print during an auto-print and offers a retry when it fails', async () => {
    let fail!: (error: Error) => void;
    const autoPrint = new Promise<void>((_resolve, reject) => { fail = reject; });
    const print = vi.fn();
    render(<PaidFooter autoPrint={autoPrint} print={print} newSale={vi.fn()} />);
    expect(printButton().getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
    await act(async () => { fail(new Error('no dialog')); });
    expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Try again.");
    expect(printButton().getAttribute('aria-disabled')).not.toBe('true');
    fireEvent.click(printButton());
    expect(print).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
  });

  it('a remount after a successful retry shows no failure', async () => {
    let fail!: (error: Error) => void;
    const autoPrint = new Promise<void>((_resolve, reject) => { fail = reject; });
    const footer = <PaidFooter autoPrint={autoPrint} print={() => Promise.resolve()} newSale={vi.fn()} />;
    const view = render(footer);
    await act(async () => { fail(new Error('no dialog')); });
    expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Try again.");
    await act(async () => { fireEvent.click(printButton()); });
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
    view.unmount();
    await act(async () => { render(footer); });
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
    expect(printButton().getAttribute('aria-disabled')).not.toBe('true');
  });

  it('a remount while the auto-print is pending holds Print, then shows its failure', async () => {
    let fail!: (error: Error) => void;
    const autoPrint = new Promise<void>((_resolve, reject) => { fail = reject; });
    const footer = <PaidFooter autoPrint={autoPrint} print={vi.fn()} newSale={vi.fn()} />;
    render(footer).unmount();
    render(footer);
    expect(printButton().getAttribute('aria-disabled')).toBe('true');
    await act(async () => { fail(new Error('no dialog')); });
    expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Try again.");
  });

  it('a remount while the auto-print is pending paints Print held from its first frame', async () => {
    const { renderToStaticMarkup } = await vi.importActual<{ renderToStaticMarkup(node: ReactNode): string }>('react-dom/server');
    const autoPrint = new Promise<void>(() => {});
    const footer = <PaidFooter autoPrint={autoPrint} print={vi.fn()} newSale={vi.fn()} />;
    render(footer).unmount();
    const markup = new DOMParser().parseFromString(renderToStaticMarkup(footer), 'text/html');
    expect(markup.querySelector('[data-testid="paid-print"]')?.getAttribute('aria-disabled')).toBe('true');
  });

  it('an effect re-run without autoPrint keeps a pending press and shows its failure', async () => {
    let fail!: (error: Error) => void;
    const print = () => new Promise<void>((_resolve, reject) => { fail = reject; });
    const footer = <PaidFooter print={print} newSale={vi.fn()} />;
    const view = render(<Activity mode="visible">{footer}</Activity>);
    fireEvent.click(printButton());
    view.rerender(<Activity mode="hidden">{footer}</Activity>);
    view.rerender(<Activity mode="visible">{footer}</Activity>);
    expect(printButton().getAttribute('aria-disabled')).toBe('true');
    await act(async () => { fail(new Error('no dialog')); });
    expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Try again.");
  });

  it('a different auto-print promise starts fresh', async () => {
    let fail!: (error: Error) => void;
    const first = new Promise<void>((_resolve, reject) => { fail = reject; });
    const props = { print: vi.fn(), newSale: vi.fn() };
    const view = render(<PaidFooter {...props} autoPrint={first} />);
    await act(async () => { fail(new Error('no dialog')); });
    expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Try again.");
    view.unmount();
    render(<PaidFooter {...props} autoPrint={new Promise<void>(() => {})} />);
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
    expect(printButton().getAttribute('aria-disabled')).toBe('true');
  });

  it("the latest print decides: an earlier press settling later does not hide the auto-print's failure", async () => {
    let finishPress!: () => void;
    const props = { print: () => new Promise<void>((resolve) => { finishPress = resolve; }), newSale: vi.fn() };
    const view = render(<PaidFooter {...props} />);
    fireEvent.click(printButton());
    let failAuto!: (error: Error) => void;
    const autoPrint = new Promise<void>((_resolve, reject) => { failAuto = reject; });
    view.rerender(<PaidFooter {...props} autoPrint={autoPrint} />);
    await act(async () => { failAuto(new Error('no dialog')); });
    expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Try again.");
    await act(async () => { finishPress(); });
    expect(screen.getByTestId('paid-print-status').textContent).toBe("Couldn't print. Try again.");
  });

  it("the latest print decides: an earlier press failing does not end the auto-print's hold", async () => {
    let failPress!: (error: Error) => void;
    const props = { print: () => new Promise<void>((_resolve, reject) => { failPress = reject; }), newSale: vi.fn() };
    const view = render(<PaidFooter {...props} />);
    fireEvent.click(printButton());
    let finishAuto!: () => void;
    const autoPrint = new Promise<void>((resolve) => { finishAuto = resolve; });
    view.rerender(<PaidFooter {...props} autoPrint={autoPrint} />);
    await act(async () => { failPress(new Error('no dialog')); });
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
    expect(printButton().getAttribute('aria-disabled')).toBe('true');
    await act(async () => { finishAuto(); });
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
    expect(printButton().getAttribute('aria-disabled')).not.toBe('true');
  });

  it('releases Print without a message when an auto-print succeeds', async () => {
    let finish!: () => void;
    const autoPrint = new Promise<void>((resolve) => { finish = resolve; });
    render(<PaidFooter autoPrint={autoPrint} print={vi.fn()} newSale={vi.fn()} />);
    expect(printButton().getAttribute('aria-disabled')).toBe('true');
    expect(within(printButton()).getByTestId('paid-print-loading')).toBeTruthy();
    await act(async () => { finish(); });
    expect(screen.queryByTestId('paid-print-loading')).toBeNull();
    expect(printButton().getAttribute('aria-disabled')).not.toBe('true');
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
  });

  it('prints a thermal page through the print dialog queue', async () => {
    vi.mocked(printSalePage).mockResolvedValue();
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: 1500 });
    const page = thermalPaidPage({ paper: '80mm', order: builder.getSnapshot(), store: { name: 'Corner Shop' },
      cashier: 'Brenda', registerId: 'register-1' });
    mount({ print: () => printSalePage(page) });
    await act(async () => { fireEvent.click(printButton()); });
    expect(printSalePage).toHaveBeenCalledWith(page);
    expect(screen.queryByText("Couldn't print. Try again.")).toBeNull();
  });

  const pdfButton = () => screen.getByRole('button', { name: 'Download PDF' });

  it('no Download PDF button without downloadPdf', () => {
    mount();
    expect(screen.queryByTestId('paid-download-pdf')).toBeNull();
    expect(screen.queryByText('Download PDF')).toBeNull();
  });

  it('Download PDF sits between Email receipt and Print and calls downloadPdf', async () => {
    const downloadPdf = vi.fn(() => Promise.resolve());
    render(<PaidFooter emailReceipt={<button type="button">email slot</button>} downloadPdf={downloadPdf} print={vi.fn()} newSale={vi.fn()} />);
    expect(within(screen.getByTestId('paid-footer')).getAllByRole('button').map((button) => button.textContent))
      .toEqual(['email slot', 'Download PDF', 'Print receipt', 'New sale']);
    expect(screen.getByTestId('paid-download-pdf').textContent).toBe('Download PDF');
    expect(screen.getByTestId('paid-download-pdf').dataset.class?.split(/\s+/)).toContain('h-11');
    await act(async () => { fireEvent.click(pdfButton()); });
    expect(downloadPdf).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('paid-pdf-done').textContent).toBe('PDF downloaded');
    expect(screen.queryByTestId('paid-pdf-status')).toBeNull();
    expect(pdfButton().getAttribute('aria-disabled')).not.toBe('true');
  });

  it('Download PDF shows progress and restarts the toast after a second download', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const downloadPdf = () => new Promise<void>((resolve) => { finish = resolve; });
    render(<PaidFooter downloadPdf={downloadPdf} print={vi.fn()} newSale={vi.fn()} />);
    expect(screen.queryByTestId('paid-pdf-done')).toBeNull();
    fireEvent.click(pdfButton());
    expect(screen.queryByTestId('paid-pdf-done')).toBeNull();
    expect(screen.getByTestId('paid-download-pdf-loading')).toBeTruthy();
    expect(screen.queryByTestId('paid-print-loading')).toBeNull();
    expect(pdfButton().getAttribute('aria-disabled')).toBe('true');
    await act(async () => { finish(); });
    expect(screen.queryByTestId('paid-download-pdf-loading')).toBeNull();
    expect(screen.getByTestId('paid-pdf-done').textContent).toBe('PDF downloaded');
    expect(pdfButton().getAttribute('aria-disabled')).not.toBe('true');
    act(() => { vi.advanceTimersByTime(SALE_DONE_TOAST_MS - 1); });
    expect(screen.getByTestId('paid-pdf-done').textContent).toBe('PDF downloaded');
    fireEvent.click(pdfButton());
    expect(screen.queryByTestId('paid-pdf-done')).toBeNull();
    expect(screen.getByTestId('paid-download-pdf-loading')).toBeTruthy();
    await act(async () => { finish(); });
    expect(screen.getByTestId('paid-pdf-done').textContent).toBe('PDF downloaded');
    act(() => { vi.advanceTimersByTime(SALE_DONE_TOAST_MS - 1); });
    expect(screen.getByTestId('paid-pdf-done').textContent).toBe('PDF downloaded');
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByTestId('paid-pdf-done')).toBeNull();
  });

  it('Download PDF failure shows a message and the button works again', async () => {
    let fail!: (error: Error) => void;
    const downloadPdf = vi.fn<() => Promise<void>>().mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => { fail = reject; })).mockResolvedValueOnce();
    render(<PaidFooter downloadPdf={downloadPdf} print={vi.fn()} newSale={vi.fn()} />);
    fireEvent.click(pdfButton());
    expect(pdfButton().getAttribute('aria-disabled')).toBe('true');
    expect(printButton().getAttribute('aria-disabled')).not.toBe('true');
    expect(screen.getByTestId('paid-new-sale').getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => { fail(new Error('canvas')); });
    expect(screen.queryByTestId('paid-download-pdf-loading')).toBeNull();
    expect(screen.getByTestId('paid-pdf-status').textContent).toBe("Couldn't make the PDF. Try again.");
    expect(screen.getByTestId('paid-pdf-status').getAttribute('role')).toBe('alert');
    expect(screen.queryByTestId('paid-pdf-done')).toBeNull();
    expect(screen.queryByTestId('paid-print-status')).toBeNull();
    expect(pdfButton().getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => { fireEvent.click(pdfButton()); });
    expect(downloadPdf).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('paid-pdf-done').textContent).toBe('PDF downloaded');
    expect(screen.queryByTestId('paid-pdf-status')).toBeNull();
  });

  it('Download PDF that throws at once shows the failure and the button works again', async () => {
    const downloadPdf = vi.fn<() => Promise<void>>(() => { throw new Error('x'); });
    render(<PaidFooter downloadPdf={downloadPdf} print={vi.fn()} newSale={vi.fn()} />);
    await act(async () => { fireEvent.click(pdfButton()); });
    expect(downloadPdf).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('paid-download-pdf-loading')).toBeNull();
    expect(screen.getByTestId('paid-pdf-status').textContent).toBe("Couldn't make the PDF. Try again.");
    expect(screen.queryByTestId('paid-pdf-done')).toBeNull();
    expect(pdfButton().getAttribute('aria-disabled')).not.toBe('true');
  });

  it('starts a new sale', () => {
    const { newSale } = mount();
    fireEvent.click(screen.getByRole('button', { name: 'New sale' }));
    expect(newSale).toHaveBeenCalledTimes(1);
  });
});
