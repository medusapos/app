// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectorUnauthorizedError, CustomerServiceError } from '@tallyui/core';
import { PortalHost } from '@tallyui/primitives';
import { useState, type ComponentProps, type ReactNode } from 'react';
import { EmailReceipt, EmailReceiptFailed, EmailReceiptQueued, EmailReceiptSent } from '../components/email-receipt';
import { emailReceipt, RECEIPT_EMAIL_FAILED } from '../lib/receipt-email';

vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }] }));

const send = vi.fn<(orderId: string, email: string, clientEmailId: string) => Promise<void>>();
const queue = vi.fn();
const onSentChange = vi.fn();
const onUnauthorized = vi.fn();
const props = { orderId: 'store-order', online: true, defaultEmail: 'buyer@example.com', send, queue, onUnauthorized };
beforeEach(() => { send.mockReset().mockResolvedValue(undefined); onUnauthorized.mockReset(); queue.mockReset().mockReturnValue(true); onSentChange.mockClear(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
// The className the nearest component above a DOM node was given (react-native-web leaves it off the DOM).
type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element): string[] {
  let fiber = (node as unknown as Record<string, Fiber>)[Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!].return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  return fiber && typeof fiber.type !== 'string' ? fiber.memoizedProps!.className!.split(/\s+/) : [];
}

// The dialog renders into a portal in document.body (the app mounts its PortalHost at the root), so it is read through
// screen, never container.
const Host = ({ children }: { children: ReactNode }) => <>{children}<PortalHost /></>;
const field = () => screen.getByLabelText('Email Address') as HTMLInputElement;
const sendButton = () => screen.getByTestId('receipt-email-send');

function Harness(props: Omit<ComponentProps<typeof EmailReceipt>, 'onSentChange'>) {
  const [sent, setSent] = useState<{ email: string; queued: boolean } | null>(null);
  return <><EmailReceipt {...props} onSentChange={value => { setSent(value); onSentChange(value); }} />
    {sent?.queued ? <EmailReceiptQueued email={sent.email} /> : sent ? <EmailReceiptSent email={sent.email} /> : null}</>;
}

describe('EmailReceipt', () => {
  it('does not focus Email receipt on first render', () => {
    render(<Harness {...props} />, { wrapper: Host });
    expect(document.activeElement).not.toBe(screen.getByTestId('receipt-email-open'));
  });

  it.each(['X', 'Escape'])('returns focus to Email receipt after closing with %s', (action) => {
    render(<Harness {...props} />, { wrapper: Host });
    const button = screen.getByTestId('receipt-email-open');
    fireEvent.click(button);
    if (action === 'Escape') fireEvent.keyDown(screen.getByTestId('receipt-email-dialog'), { key: 'Escape' });
    else fireEvent.click(screen.getByTestId('receipt-email-x'));
    expect(screen.queryByTestId('receipt-email-dialog')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('returns focus to Email receipt after a successful send', async () => {
    render(<Harness {...props} />, { wrapper: Host });
    const button = screen.getByTestId('receipt-email-open');
    fireEvent.click(button);
    await act(async () => { fireEvent.click(sendButton()); });
    expect(screen.getByTestId('receipt-email-sent')).toBeTruthy();
    expect(screen.queryByTestId('receipt-email-dialog')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('starts as a button hidden from print, then opens the prefilled Email Receipt dialog without sending', () => {
    const { container } = render(<Harness {...props} />, { wrapper: Host });
    expect(container.firstElementChild?.getAttribute('data-print')).toBe('hide');
    expect(screen.getByTestId('receipt-email-open')).toBeTruthy();
    expect(classes(screen.getByTestId('receipt-email-open'))).toContain('h-11');
    expect(screen.queryByTestId('receipt-email-dialog')).toBeNull();
    expect(screen.queryByLabelText('Email Address')).toBeNull();
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    expect(screen.getByTestId('receipt-email-dialog')).toBeTruthy();
    expect(screen.getByText('Email Receipt')).toBeTruthy();
    expect(screen.getByText('Email Address')).toBeTruthy();
    expect(field().value).toBe('buyer@example.com');
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { online: true, value: '', submit: 'Send' },
    { online: true, value: '   ', submit: 'Enter' },
    { online: false, value: '', submit: 'Send' },
  ])('requires an address on $submit with input "$value" (online: $online)', async ({ online, value, submit }) => {
    render(<Harness {...props} online={online} defaultEmail={undefined} />, { wrapper: Host });
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    expect(field().value).toBe('');
    expect(sendButton().getAttribute('aria-disabled')).not.toBe('true');
    if (value) fireEvent.change(field(), { target: { value } });
    expect(screen.queryByTestId('receipt-email-required')).toBeNull();
    if (submit === 'Enter') fireEvent.keyDown(field(), { key: 'Enter' });
    else fireEvent.click(sendButton());
    expect(send).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
    expect(onSentChange).toHaveBeenCalledExactlyOnceWith(null);
    expect(screen.getByTestId('receipt-email-dialog')).toBeTruthy();
    expect(screen.getByTestId('receipt-email-required').textContent).toBe('Enter an email address');
    fireEvent.change(field(), { target: { value: 'other@example.com' } });
    expect(screen.queryByTestId('receipt-email-required')).toBeNull();
    if (online) {
      await act(async () => { fireEvent.click(sendButton()); });
      expect(send).toHaveBeenCalledExactlyOnceWith('store-order', 'other@example.com', expect.any(String));
    }
  });

  it.each([
    { online: true, value: 'buyer@example', submit: 'Send' },
    { online: false, value: 'buyer example.com', submit: 'Send' },
    { online: true, value: '@example.com', submit: 'Enter' },
  ])('refuses "$value" on $submit (online: $online)', ({ online, value, submit }) => {
    render(<Harness {...props} online={online} />, { wrapper: Host });
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    fireEvent.change(field(), { target: { value } });
    if (submit === 'Enter') fireEvent.keyDown(field(), { key: 'Enter' });
    else fireEvent.click(sendButton());
    expect(screen.getByTestId('receipt-email-invalid').textContent).toBe('Invalid email address');
    expect(send).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
    expect(screen.getByTestId('receipt-email-dialog')).toBeTruthy();
  });

  it('clears the invalid error on an edit and sends the corrected address', async () => {
    render(<Harness {...props} />, { wrapper: Host });
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    fireEvent.change(field(), { target: { value: 'buyer@example' } });
    fireEvent.click(sendButton());
    expect(screen.getByTestId('receipt-email-invalid')).toBeTruthy();
    fireEvent.change(field(), { target: { value: 'buyer@examplex' } });
    expect(screen.queryByTestId('receipt-email-invalid')).toBeNull();
    fireEvent.change(field(), { target: { value: 'buyer@example.com' } });
    await act(async () => { fireEvent.click(sendButton()); });
    expect(send).toHaveBeenCalledExactlyOnceWith('store-order', 'buyer@example.com', expect.any(String));
  });

  it('sends a tagged address with a multi-part domain', async () => {
    const value = 'first.last+tag@mail.example.co.uk';
    render(<Harness {...props} />, { wrapper: Host });
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    fireEvent.change(field(), { target: { value } });
    await act(async () => { fireEvent.click(sendButton()); });
    expect(send).toHaveBeenCalledExactlyOnceWith('store-order', value, expect.any(String));
    expect(screen.queryByTestId('receipt-email-invalid')).toBeNull();
  });

  it('sends the trimmed address once, closes on success and reports the address', async () => {
    let resolve!: () => void;
    send.mockReturnValueOnce(new Promise<void>((done) => { resolve = done; }));
    render(<Harness {...props} />, { wrapper: Host });
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    fireEvent.change(field(), { target: { value: '  other@example.com  ' } });
    expect(send).not.toHaveBeenCalled();
    expect(sendButton().textContent).toBe('Send');
    expect(screen.queryByTestId('receipt-email-sending')).toBeNull();
    fireEvent.click(sendButton());
    expect(send).toHaveBeenCalledExactlyOnceWith('store-order', 'other@example.com', expect.any(String));
    expect(sendButton().textContent).toBe('Send');
    expect(sendButton().contains(screen.getByTestId('receipt-email-sending'))).toBe(true);
    expect(sendButton().getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('receipt-email-cancel').getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(sendButton());
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => { resolve(); });
    expect(screen.queryByTestId('receipt-email-dialog')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe('Receipt sent to other@example.com.');
    expect(screen.getByTestId('receipt-email-sent')).toBe(screen.getByRole('alert'));
    expect(onSentChange).toHaveBeenLastCalledWith({ email: 'other@example.com', queued: false });
    expect(screen.getByTestId('receipt-email-open')).toBeTruthy();
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    expect(field().value).toBe('buyer@example.com');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps the dialog, address and store error, retrying only on another press', async () => {
    const message = "This store has no email provider set up, so it can't email receipts.";
    send.mockRejectedValueOnce(new CustomerServiceError('server', message, { status: 422 }));
    render(<Harness {...props} />, { wrapper: Host });
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    // act, not findBy: findBy resumes on the DOM change, but react-native-web's Pressable re-reads
    // disabled/onPress in a passive effect, so on a stalled runner the retry press hit the stale handler.
    await act(async () => { fireEvent.click(sendButton()); });
    expect(screen.getByTestId('receipt-email-dialog')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe(message);
    expect(field().value).toBe('buyer@example.com');
    expect(screen.queryByTestId('receipt-email-sending')).toBeNull();
    expect(sendButton().getAttribute('aria-disabled')).not.toBe('true');
    expect(send).toHaveBeenCalledTimes(1);
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(sendButton()); });
    expect(send).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('receipt-email-dialog')).toBeNull();
    expect(screen.getByText('Receipt sent to buyer@example.com.').getAttribute('role')).toBe('alert');
  });

  it('gives each press of Send an id of its own', async () => {
    send.mockRejectedValueOnce(new CustomerServiceError('server', 'Refused', { status: 422 }));
    render(<Harness {...props} />, { wrapper: Host });
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    await act(async () => { fireEvent.click(sendButton()); });
    await act(async () => { fireEvent.click(sendButton()); });
    const ids = send.mock.calls.map(([, , clientEmailId]) => clientEmailId);
    expect(ids).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/), expect.stringMatching(/^[0-9a-f-]{36}$/)]);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it.each([401, 403] as const)('handles HTTP %s in the open dialog without signing out for forbidden access', async (status) => {
    send.mockRejectedValue(new ConnectorUnauthorizedError('Credentials refused', status));
    render(<Harness {...props} />, { wrapper: Host });
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    await act(async () => { fireEvent.click(sendButton()); });
    expect(screen.getByRole('alert').textContent).toBe(RECEIPT_EMAIL_FAILED);
    expect(screen.getByTestId('receipt-email-dialog')).toBeTruthy();
    expect(onUnauthorized).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(field().value).toBe('buyer@example.com');
  });

  it('shows fallback copy in the dialog for an unexpected failure without retrying', async () => {
    send.mockRejectedValue(new Error('Unexpected failure'));
    render(<Harness {...props} />, { wrapper: Host });
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    await act(async () => { fireEvent.click(sendButton()); });
    expect(screen.getByRole('alert').textContent).toBe(RECEIPT_EMAIL_FAILED);
    expect(screen.getByTestId('receipt-email-dialog')).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sets Cancel and Send side by side, Cancel first, at any width', () => {
    render(<Harness {...props} />, { wrapper: Host });
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    const footer = screen.getByTestId('receipt-email-cancel').parentElement!;
    expect(classes(footer)).toEqual(expect.arrayContaining(['flex-row', 'justify-end', 'gap-2']));
    expect(classes(footer)).not.toContain('flex-col-reverse');
    expect(Array.from(footer.children, (child) => child.getAttribute('data-testid'))).toEqual(['receipt-email-cancel', 'receipt-email-send']);
  });

  it.each(['receipt-email-cancel', 'receipt-email-x'])('closes on %s without sending', (testID) => {
    render(<Harness {...props} />, { wrapper: Host });
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    fireEvent.change(field(), { target: { value: 'other@example.com' } });
    fireEvent.click(screen.getByTestId(testID));
    expect(screen.queryByTestId('receipt-email-dialog')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    [true, undefined, 'The receipt is emailed once this sale reaches the store.'],
    [false, undefined, 'This device can’t reach your store right now. The receipt will be emailed automatically when the connection returns.'],
    [false, 'store-order', 'This device can’t reach your store right now. The receipt will be emailed automatically when the connection returns.'],
  ] as const)('queues without sending when online=%s and orderId=%s', (online, orderId, hint) => {
    const { rerender } = render(<Harness {...props} online={online} orderId={orderId} />, { wrapper: Host });
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    expect(screen.getByText(hint)).toBeTruthy();
    if (!online) expect(screen.queryByText('The receipt is emailed once this sale reaches the store.')).toBeNull();
    expect(sendButton().textContent).toBe('Send when online');
    expect(sendButton().getAttribute('aria-disabled')).not.toBe('true');
    fireEvent.click(sendButton());
    expect(queue).toHaveBeenCalledExactlyOnceWith(props.defaultEmail, false, expect.any(String));
    expect(onSentChange).toHaveBeenLastCalledWith({ email: props.defaultEmail, queued: true });
    expect(screen.queryByTestId('receipt-email-dialog')).toBeNull();
    expect(screen.getByTestId('receipt-email-queued').textContent).toBe('Receipt to buyer@example.com is queued and sent when the till is online.');
    rerender(<Harness {...props} />);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([new CustomerServiceError('network', 'Offline'), new CustomerServiceError('server', 'Busy', { status: 503 })])(
    'queues the attempted address and closes on $code failure', async (error) => {
      send.mockRejectedValueOnce(error);
      render(<Harness {...props} />, { wrapper: Host });
      fireEvent.click(screen.getByTestId('receipt-email-open'));
      await act(async () => { fireEvent.click(sendButton()); });
      expect(send).toHaveBeenCalledExactlyOnceWith(props.orderId, props.defaultEmail, expect.any(String));
      expect(queue).toHaveBeenCalledExactlyOnceWith(props.defaultEmail, true, send.mock.calls[0][2]);
      expect(onSentChange).toHaveBeenLastCalledWith({ email: props.defaultEmail, queued: true });
      expect(screen.queryByTestId('receipt-email-dialog')).toBeNull();
    });

  it('queues the receipt and closes when the store has not answered in 30 seconds', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(() => new Promise(() => {})));
    const context = { connectorId: 'medusa', baseUrl: 'https://store.test', headers: {}, signal: new AbortController().signal };
    render(<Harness {...props} send={(orderId, email) => emailReceipt(context, orderId, email)} />, { wrapper: Host });
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    fireEvent.click(sendButton());
    await act(async () => { await vi.advanceTimersByTimeAsync(29_900); });
    expect(screen.getByTestId('receipt-email-cancel').getAttribute('aria-disabled')).toBe('true');
    expect(queue).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.queryByTestId('receipt-email-dialog')).toBeNull();
    expect(queue).toHaveBeenCalledExactlyOnceWith(props.defaultEmail, true, expect.any(String));
    expect(onSentChange).toHaveBeenLastCalledWith({ email: props.defaultEmail, queued: true });
  });

  it.each([false, true])('keeps the typed address after a failed queue save and lets Send retry (online: %s)', async (online) => {
    const email = 'other@example.com';
    if (online) send.mockRejectedValue(new CustomerServiceError('network', 'Offline'));
    queue.mockReturnValueOnce(false);
    render(<Harness {...props} online={online} />, { wrapper: Host });
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    fireEvent.change(field(), { target: { value: email } });
    await act(async () => { fireEvent.click(sendButton()); });
    expect(queue).toHaveBeenCalledExactlyOnceWith(email, online, expect.any(String));
    expect(screen.getByTestId('receipt-email-dialog')).toBeTruthy();
    expect(field().value).toBe(email);
    expect(screen.getByRole('alert').textContent).toBe(RECEIPT_EMAIL_FAILED);
    expect(onSentChange).toHaveBeenCalledExactlyOnceWith(null);
    await act(async () => { fireEvent.click(sendButton()); });
    expect(queue).toHaveBeenNthCalledWith(2, email, online, expect.any(String));
    expect(onSentChange).toHaveBeenLastCalledWith({ email, queued: true });
    expect(screen.queryByTestId('receipt-email-dialog')).toBeNull();
  });

  it('shows the refused address and reason in the failed alert', () => {
    render(<EmailReceiptFailed email={props.defaultEmail} reason="Invalid email address." />);
    expect(screen.getByTestId('receipt-email-failed')).toBe(screen.getByRole('alert'));
    expect(screen.getByRole('alert').textContent).toBe("Couldn't send the receipt to buyer@example.com: Invalid email address.");
  });

  it.each([RECEIPT_EMAIL_FAILED, `${RECEIPT_EMAIL_FAILED} (gave up after 6 tries)`])(
    'leaves our own sentence out of the failed alert and says where to send it again: %s', (reason) => {
      render(<EmailReceiptFailed email={props.defaultEmail} reason={reason} />);
      expect(screen.getByRole('alert').textContent).toBe("Couldn't send the receipt to buyer@example.com. Send it again in Settings › Health.");
    });

  it("keeps the store's reason after the last try and says where to send it again", () => {
    render(<EmailReceiptFailed email={props.defaultEmail} reason="Mail server busy (gave up after 6 tries)" />);
    expect(screen.getByRole('alert').textContent)
      .toBe("Couldn't send the receipt to buyer@example.com: Mail server busy (gave up after 6 tries). Send it again in Settings › Health.");
  });

  it.each(['Invalid email address.', 'No email provider is set up', `${RECEIPT_EMAIL_FAILED} Ask your manager.`])(
    "shows a store's refusal alone, without naming Settings › Health: %s", (reason) => {
      render(<EmailReceiptFailed email={props.defaultEmail} reason={reason} />);
      expect(screen.getByRole('alert').textContent).toBe(`Couldn't send the receipt to buyer@example.com: ${reason}`);
    });

  it.each([
    [new Error('Unexpected failure'), RECEIPT_EMAIL_FAILED],
    [new CustomerServiceError('invalid', 'Mail server busy (gave up after 6 tries)', { status: 400 }), 'Mail server busy (gave up after 6 tries)'],
  ])("keeps the dialog's own message for a direct send that failed: %s", async (error, message) => {
    send.mockRejectedValueOnce(error);
    render(<Harness {...props} />, { wrapper: Host });
    fireEvent.click(screen.getByTestId('receipt-email-open'));
    await act(async () => { fireEvent.click(sendButton()); });
    expect(screen.getByRole('alert').textContent).toBe(message);
    expect(screen.queryByTestId('receipt-email-failed')).toBeNull();
  });
});
