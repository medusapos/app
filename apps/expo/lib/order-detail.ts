import type { OrderDetailFeeLine, OrderDetailLineItem, OrderDetailTaxLine, OrderStatus } from '@tallyui/components';
import { formatMoney, type PaymentMethodDescriptor } from '@tallyui/core';
import {
  buildReceiptDataFromPosOrder, isRequeueableOrder, lineGrossMinor, type PosOrder, type PosOrderPayment, type ReceiptData, type UseOrderOutboxResult,
} from '@tallyui/pos';
import { medusaOrderStatus } from './order-filters';
import { isTimeRefusal } from './refused-register-updates';

// The sheet's badge uses the Orders filter's Medusa words; TallyUI's key for "canceled" is 'cancelled'.
export function orderStatusBadge(order: PosOrder, storeStatus?: string): OrderStatus {
  switch (medusaOrderStatus(order, storeStatus)) {
    case 'completed': return 'completed';
    case 'pending': return 'pending';
    case 'canceled': return 'cancelled';
  }
}

// Every figure comes from TallyUI's receipt builder; only shipping and fees are summed for their single rows.
export function receiptDetailFigures(receipt: ReceiptData, order?: PosOrder): {
  lineItems: OrderDetailLineItem[]; feeLines?: OrderDetailFeeLine[]; subtotal: string; tax?: string; total: string;
  discount?: string; shipping?: string; fees?: string; taxLines: OrderDetailTaxLine[];
} {
  const money = (amount: number) => formatMoney({ amount, currency: receipt.currency }) ?? '';
  // Till line totals use the order's tax mode, while display amounts use the receipt's.
  const canShowDiscount = receipt.totals.discountMinor > 0
    && (!order || order.pricesIncludeTax === receipt.totals.taxInclusive);
  const feesMinor = receipt.fees.reduce((sum, line) => sum + line.amountMinor, 0);
  // As in v2, each fee is also listed by name, and one without a name is called "Fees".
  const feeLines = receipt.fees.filter((fee) => fee.amountMinor !== 0)
    .map(({ name, amountMinor }) => ({ name: name.trim() ? name : 'Fees', amount: money(amountMinor) }));
  return {
    lineItems: receipt.lineItems.map(({ name, quantity, sku, lineTotalMinor, displayAmountMinor }, index) => {
      // In a till sale that mixes tax modes, rounding alone can put a line below its display amount, so the
      // stored line decides: its net is below price times quantity only after a discount or a coupon.
      const line = order?.lines[index];
      const reduced = !line || Math.abs(line.netMinor) < Math.abs(lineGrossMinor(line.unitPriceMinor, line.quantity));
      const discounted = canShowDiscount && reduced && quantity !== 0 && Math.abs(lineTotalMinor) < Math.abs(displayAmountMinor)
        && (lineTotalMinor === 0 || Math.sign(lineTotalMinor) === Math.sign(displayAmountMinor));
      const amount = discounted ? lineTotalMinor : displayAmountMinor;
      return {
        name, quantity, total: money(amount),
        ...(sku ? { sku } : {}),
        ...(quantity !== 0 ? { unitPrice: money(Math.round(Math.abs(amount / quantity))) } : {}),
        ...(discounted ? { originalUnitPrice: money(Math.round(Math.abs(displayAmountMinor / quantity))) } : {}),
      };
    }),
    ...(feeLines.length > 0 ? { feeLines } : {}),
    subtotal: money(receipt.totals.subtotalMinor),
    // v2 has no Tax row on an order without tax. A tax row below (exempt, or a 0% rate) keeps it.
    ...(receipt.totals.taxMinor !== 0 || receipt.totals.taxExempt || receipt.totals.taxLines.length > 0
      ? { tax: money(receipt.totals.taxMinor) } : {}),
    total: money(receipt.totals.totalMinor),
    ...(receipt.totals.discountMinor > 0 ? { discount: `−${money(receipt.totals.discountMinor)}` } : {}),
    ...(receipt.shipping.length > 0 ? { shipping: money(receipt.shipping.reduce((sum, line) => sum + line.amountMinor, 0)) } : {}),
    // v2 lists free shipping but no fees that come to nothing; a negative sum stays, so the rows still add up.
    ...(feesMinor !== 0 ? { fees: money(feesMinor) } : {}),
    // Match the receipt: one zero row for an untaxed exempt sale, otherwise mark included tax on each rate.
    taxLines: receipt.totals.taxExempt && receipt.totals.taxMinor === 0
      ? [{ label: 'Tax exempt', amount: money(0) }]
      : receipt.totals.taxLines.map((line) => ({
        label: (receipt.totals.taxInclusive ? 'incl. ' : '') + line.label,
        amount: money(line.amountMinor),
      })),
  };
}

export function orderDetailFigures(order: PosOrder, methods?: readonly PaymentMethodDescriptor[], taxLabels?: Record<number, string>) {
  return receiptDetailFigures(buildReceiptDataFromPosOrder(order, { storeName: '', paymentMethods: methods, taxLabels }), order);
}

// A tax row's label from a `taxLabels` map, else TallyUI's own words; the rate arrives in parts per million (10 000 ppm = 1%).
export const taxLabelFor = (taxLabels: Record<number, string>, ppm: number) => taxLabels[ppm] ?? `Tax ${ppm / 10000}%`;

// The words TallyUI's OrdersList uses for a payment.
export function paymentLabel(method: PosOrderPayment['method']): string {
  return method === 'cash' ? 'Cash' : 'Card terminal';
}

export const TERMINAL_REFUSAL_TEXT = "The store refused the payments on this sale, so it can't be sent again. Take it again as a new sale.";
export const LINES_REFUSAL_TEXT = "The store refused the lines on this sale, so it can't be sent again. Take it again as a new sale.";
export const SALE_BEFORE_2020_TEXT = "The date on this sale is before 2020, so the store refused it. Check this till's date and time, then send it again.";
export const SALE_AHEAD_TEXT = "The time on this sale is more than a day ahead of the store's clock, so the store refused it. Check this till's date and time, then send it again.";

// The app supplies the reason line; TallyUI's isRequeueableOrder decides whether to offer a resend.
const refusalTextByCode = new Map([
  ['tender_mismatch', TERMINAL_REFUSAL_TEXT], ['overpaid', TERMINAL_REFUSAL_TEXT], ['underpaid', TERMINAL_REFUSAL_TEXT],
  ['invalid_quantity', LINES_REFUSAL_TEXT],
]);

// The line the order sheet adds under TallyUI's generic refusal sentence for those codes, and for a sale time the store refuses.
export function terminalRefusalText(order: Pick<PosOrder, 'syncStatus' | 'error' | 'createdAt' | 'sendAt'>): string | undefined {
  if (order.syncStatus !== 'rejected') return undefined;
  // A resend after a time refusal carries `sendAt`, so the last refusal is about that time.
  if (isTimeRefusal(order.error)) return Date.parse(order.sendAt ?? order.createdAt) < Date.UTC(2020, 0, 1) ? SALE_BEFORE_2020_TEXT : SALE_AHEAD_TEXT;
  return refusalTextByCode.get(order.error?.code ?? '');
}

// Sync flushes pending sales and only offers to requeue rejected sales the outbox can resend.
export function canSyncOrder(order: Pick<PosOrder, 'syncStatus' | 'storeOrderId' | 'error' | 'storeSettlement'>): boolean {
  return order.syncStatus === 'pending' || (order.syncStatus === 'rejected' && isRequeueableOrder(order));
}

export async function syncOrder(
  outbox: Pick<UseOrderOutboxResult, 'flush' | 'requeue'>, order: Pick<PosOrder, 'id' | 'syncStatus'>,
): Promise<void> {
  if (order.syncStatus === 'rejected') await outbox.requeue([order.id]);
  else if (order.syncStatus === 'pending') await outbox.flush();
}
