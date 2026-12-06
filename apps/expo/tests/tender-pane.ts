// Drives TallyUI 3.14.0's tender pane (@tallyui/components src/sale/tender-pane.tsx, WCPOS v2's) and reads its cart line,
// as a cashier would: method tiles, the keypad, quick-cash chips, Take, then Complete.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { expect } from 'vitest';

export const tenderPane = () => within(screen.getByTestId('tender-pane'));
/**
 * The balance due. TallyUI 4.0.0's headline captions it "To pay" (or "Remaining") and writes it beside the caption
 * (`tender-balance`) only when it is 0 or differs from the entry; otherwise the large entry figure is the balance.
 */
export const tenderBalance = () => screen.queryByTestId('tender-balance')?.textContent ?? screen.getByTestId('tender-entry-amount').textContent;
/** The amount the next Take records (the keypad entry, pre-typed with the balance). */
export const tenderEntry = () => screen.getByTestId('tender-entry-amount').textContent;

export function pickMethod(method: 'cash' | 'external') {
  fireEvent.click(screen.getByTestId(`tender-method-${method}`));
}

/** Clear, then each digit. The keypad has no decimal key (digits shift in from the right), so "10.00" is 1, 0, 0, 0. */
export function keyIn(amount: string) {
  const keypad = within(screen.getByTestId('tender-keypad'));
  fireEvent.click(keypad.getByRole('button', { name: 'Clear' }));
  for (const digit of amount.replace(/\D/g, '')) fireEvent.click(keypad.getByRole('button', { name: digit }));
}

export function take() {
  fireEvent.click(screen.getByTestId('tender-take'));
}

/** One payment leg: the method's tile, the amount on the keypad, then Take. */
export function takeLeg(method: 'cash' | 'external', amount: string) {
  pickMethod(method);
  keyIn(amount);
  take();
}

/** An offline take asks first (v2's "Take … while offline?", #856): confirm it, then wait for the dialog to go. */
export async function confirmOfflineTake() {
  await screen.findByTestId('tender-offline-confirm');
  await act(async () => { fireEvent.click(screen.getByTestId('tender-offline-confirm-confirm')); });
  await waitFor(() => expect(screen.queryByTestId('tender-offline-confirm')).toBeNull());
}

export const tenderLegRows = () => screen.queryAllByTestId(/^tender-leg-/)
  .filter((row) => row.parentElement?.dataset.testid === 'tender-ledger');

/** The ledger's payment legs as "<method title> <amount>", e.g. "Card terminal €15.00" (each leg's status and time left out). */
export function tenderLegs() {
  return tenderLegRows()
    .map((row) => Array.from(row.children[0].children).slice(0, 2).map((cell) => cell.textContent).join(' '));
}

/** The cart line's cells for the line named `name`, in column order: quantity, name, unit price (when shown), total. */
export function cartLineCells(name: string) {
  // Components 5.3.0 wraps a product line's cells beside its strip: cart-line-row > [strip, slide > cells].
  const first = cartLine(name).children[0];
  const row = first.getAttribute('data-testid') === 'cart-line-row' ? first.lastElementChild!.children[0] : first;
  return Array.from(row.children).map((cell) => cell.textContent);
}

/**
 * The cart's item for the line named `name`: the CartLine, its discount chips, then (inline editor) its actions row. Found
 * from the line's own quantity popover trigger (item > CartLine row > quantity cell > trigger; the app's popover editor,
 * TallyUI 3.19.0) or else its Remove button (actions root > flex-1 > button row > Remove), so a product tile never matches.
 */
export function cartLine(name: string) {
  const trigger = screen.queryByRole('button', { name: `Edit quantity of ${name}` });
  if (trigger) return trigger.parentElement!.parentElement!.parentElement!;
  return screen.getByRole('button', { name: `Remove ${name}` }).parentElement!.parentElement!.parentElement!.parentElement!;
}
