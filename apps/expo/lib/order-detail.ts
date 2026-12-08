import type { OrderDetailLineItem, OrderDetailTaxLine, OrderStatus } from '@tallyui/components';
import { formatMoney, type PaymentMethodDescriptor } from '@tallyui/core';
import {
  buildReceiptDataFromPosOrder, isRequeueableOrder, type PosOrder, type PosOrderPayment, type ReceiptData, type UseOrderOutboxResult,
} from '@tallyui/pos';
import { medusaOrderStatus } from './order-filters';

// The sheet's badge uses the Orders filter's Medusa words; TallyUI's key for "canceled" is 'cancelled'.
export function orderStatusBadge(order: PosOrder): OrderStatus {
  switch (medusaOrderStatus(order)) {
    case 'completed': return 'completed';
    case 'pending': return 'pending';
    case 'canceled': return 'cancelled';
  }
}

// Every figure comes from TallyUI's receipt builder; only shipping and fees are summed for their single rows.
export function receiptDetailFigures(receipt: ReceiptData, taxLabel?: (ratePpm: number) => string): {
  lineItems: OrderDetailLineItem[]; subtotal: string; tax: string; total: string;
  discount?: string; shipping?: string; fees?: string; taxLines: OrderDetailTaxLine[];
} {
  const money = (amount: number) => formatMoney({ amount, currency: receipt.currency }) ?? '';
  return {
    lineItems: receipt.lineItems.map((line) => ({ name: line.name, quantity: line.quantity, total: money(line.displayAmountMinor) })),
    subtotal: money(receipt.totals.subtotalMinor),
    tax: money(receipt.totals.taxMinor),
    total: money(receipt.totals.totalMinor),
    ...(receipt.totals.discountMinor > 0 ? { discount: `-${money(receipt.totals.discountMinor)}` } : {}),
    ...(receipt.shipping.length > 0 ? { shipping: money(receipt.shipping.reduce((sum, line) => sum + line.amountMinor, 0)) } : {}),
    ...(receipt.fees.length > 0 ? { fees: money(receipt.fees.reduce((sum, line) => sum + line.amountMinor, 0)) } : {}),
    // TallyUI's taxExempt note calls for one “Tax exempt” row instead of per-rate rows.
    taxLines: receipt.totals.taxExempt ? [] : receipt.totals.taxLines.map((line) => ({
      label: taxLabel ? taxLabel(line.ratePpm) : line.label, amount: money(line.amountMinor),
    })),
  };
}

export function orderDetailFigures(order: PosOrder, methods?: readonly PaymentMethodDescriptor[]) {
  return receiptDetailFigures(buildReceiptDataFromPosOrder(order, { storeName: '', paymentMethods: methods }), receiptTaxLabel);
}

// The receipts' tax row; the rate arrives in parts per million (10 000 ppm = 1%).
export const receiptTaxLabel = (ppm: number) => `VAT ${ppm / 10000}%`;

// The words TallyUI's OrdersList uses for a payment.
export function paymentLabel(method: PosOrderPayment['method']): string {
  return method === 'cash' ? 'Cash' : 'Card terminal';
}

// The plugin decides these refusals from the payload alone, so a resend is refused again (#528), but TallyUI 6.18.0's
// NOT_REQUEUEABLE lacks them. Stopgap for TallyUI#1925: drop this set at the TallyUI bump that ships it.
export const TERMINAL_REFUSAL_CODES: ReadonlySet<string> = new Set(['tender_mismatch', 'overpaid']);

export const TERMINAL_REFUSAL_TEXT = "The store refused the payments on this sale, so it can't be sent again. Take it again as a new sale.";

// The line the order sheet adds under TallyUI's generic refusal sentence for those codes.
export function terminalRefusalText(order: Pick<PosOrder, 'syncStatus' | 'error'>): string | undefined {
  return order.syncStatus === 'rejected' && TERMINAL_REFUSAL_CODES.has(order.error?.code ?? '') ? TERMINAL_REFUSAL_TEXT : undefined;
}

// TallyUI's requeue rule, less the refusals a resend can never pass.
export function isRequeueableTillOrder(order: Pick<PosOrder, 'syncStatus' | 'storeOrderId' | 'error' | 'storeSettlement'>): boolean {
  return isRequeueableOrder(order) && terminalRefusalText(order) === undefined;
}

// Sync flushes pending sales and only offers to requeue rejected sales the outbox can resend.
export function canSyncOrder(order: Pick<PosOrder, 'syncStatus' | 'storeOrderId' | 'error' | 'storeSettlement'>): boolean {
  return order.syncStatus === 'pending' || (order.syncStatus === 'rejected' && isRequeueableTillOrder(order));
}

export async function syncOrder(
  outbox: Pick<UseOrderOutboxResult, 'flush' | 'requeue'>, order: Pick<PosOrder, 'id' | 'syncStatus'>,
): Promise<void> {
  if (order.syncStatus === 'rejected') await outbox.requeue([order.id]);
  else if (order.syncStatus === 'pending') await outbox.flush();
}
