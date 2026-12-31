import type { RefundFormValue } from '@tallyui/components';
import type { PaymentMethodKind, ServerCapabilities, StoreOrder, StoreOrderLine } from '@tallyui/core';
import {
  priceRefund, refundableLines, refundTaxOf, type EarlierRefund, type PosOrder, type PosRefundTax, type RefundQuoteLine, type RefundSelection,
} from '@tallyui/pos';
import { paymentLabel } from './order-detail';
import { storePaymentLabel } from './orders-table';
import { CASH_ROUNDING_REFUND_PLUGIN_CONTRACT, OLDEST_PAYMENT_REFUND_PLUGIN_CONTRACT, REFUND_QUOTE_PLUGIN_CONTRACT } from './plugin-contract';

/** The plugin refuses a longer reason (packages/medusa-plugin/src/workflows/tally-order-refund/payload-shape.ts). */
export const REFUND_REASON_MAX = 500;

const gross = (charge: { totalMinor: number; taxMinor: number }) => charge.totalMinor + charge.taxMinor;
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

export function refundVersion(capabilities?: ServerCapabilities): 1 | 2 {
  return (capabilities?.orderRefund ?? 0) >= 2 && (capabilities?.pluginContract ?? 0) >= CASH_ROUNDING_REFUND_PLUGIN_CONTRACT ? 2 : 1;
}

// The store's quote route accepts only v2 refund payloads.
export function refundQuoteOffered(capabilities?: ServerCapabilities): boolean {
  return (capabilities?.pluginContract ?? 0) >= REFUND_QUOTE_PLUGIN_CONTRACT && refundVersion(capabilities) === 2;
}

export type RefundFormInput =
  | { offered: true; lines: StoreOrderLine[]; refunds: EarlierRefund[]; tillRefunded: Map<string, number>; orderTotalMinor: number; refundedMinor: number;
      refundVersion: 1 | 2; saleRoundingMinor: number; quote: boolean;
      refundableShippingMinor: number; remainderShareMinor: number; originalMethod?: { title: string; available: true; only?: true }; ownPayment: boolean }
  | { offered: false; reason: 'canceled' | 'refunded' | 'no_payment' | 'money_drift' | 'lines_unknown' | 'sold_unknown' | 'rounding_unknown' | 'own_payment_remainder' };

// TallyUI#2026 (6.20.0): RefundForm's own-payment mode shows and sends the store's remainder share (`remainderShareMinor`).
// Desk ruling 2026-12-09 (Q1): a refund screen never shows a total other than the one refunded; without the input, refuse.
export const OWN_PAYMENT_REMAINDER_IN_FORM = true;

/** How an own-payment refund carries the emptying refund's remainder share: not at all (0), in the form, or refused. */
export function ownPaymentRemainderPlan(remainderShareMinor: number, inForm = OWN_PAYMENT_REMAINDER_IN_FORM):
  { kind: 'none' } | { kind: 'form'; remainderShareMinor: number } | { kind: 'refuse' } {
  if (remainderShareMinor === 0) return { kind: 'none' };
  return inForm ? { kind: 'form', remainderShareMinor } : { kind: 'refuse' };
}

// Another till's sale (row 84): one tender per store payment. The payment's own kind wins; without one it is cash only when
// it is the sale's single payment and the till recorded nothing but cash. Decides the refund form's destinations, no amount.
export function storeOrderTenders(order: StoreOrder, tillKinds?: readonly PaymentMethodKind[] | null): PosOrder['payments'] {
  const tillCash = !!order.clientOrderId && order.payments.length === 1 && tillKinds?.length === 1 && tillKinds[0] === 'cash';
  return order.payments.map((payment, index) => ({ id: payment.id ?? String(index),
    method: payment.kind ?? (tillCash ? 'cash' : 'external'), amountMinor: payment.amountMinor }));
}

/**
 * The payment a web order's refund goes to, named as the order sheet's payment row names it: the oldest, or every payment
 * when the plugin or the ids don't tell which. Medusa's ids are `pay_` + a ULID, so the smallest id is the oldest payment.
 */
export function ownPaymentTitle(order: StoreOrder, pluginContract = 0): string {
  const ordered = pluginContract >= OLDEST_PAYMENT_REFUND_PLUGIN_CONTRACT && order.payments.every(({ id }) => id?.startsWith('pay_'));
  const payments = ordered && order.payments.length > 1
    ? [order.payments.reduce((oldest, payment) => payment.id! < oldest.id! ? payment : oldest)] : order.payments;
  return [...new Set(payments.map((payment) => storePaymentLabel(payment)))].join(', ') || 'its payment';
}

export function refundFormInput(order: StoreOrder, tenders: PosOrder['payments'],
  options?: { refundVersion: 1 | 2; cashRoundings?: PosOrder['cashRoundings']; roundingUnknown?: boolean; ownPayment?: boolean; quote?: boolean; pluginContract?: number }): RefundFormInput {
  // A web order on the till's channel (ae13): Medusa's item lines, its own fees, no till rounding, its own payment only.
  const ownPayment = options?.ownPayment === true;
  const quote = options?.quote === true;
  if (order.status === 'canceled') return { offered: false, reason: 'canceled' };
  const paidMinor = sum(order.payments.map((payment) => payment.amountMinor));
  if (order.paymentRecordUnreadable || order.needsPayment === true || paidMinor === 0) return { offered: false, reason: 'no_payment' };
  // The plugin takes R = 0 on a rounded sale, so a guessed R would refund the wrong money without a refusal.
  if (!ownPayment && options?.roundingUnknown && !Number.isSafeInteger(order.cashRoundingMinor)) return { offered: false, reason: 'rounding_unknown' };
  if (order.refunds.some((refund) => refund.lines === undefined)) return { offered: false, reason: 'lines_unknown' };
  const refundedMinor = sum(order.refunds.map((refund) => refund.amountMinor));
  if (!quote && paidMinor - refundedMinor <= 0) return { offered: false, reason: 'refunded' };

  const lines = order.lines.filter((line) => (ownPayment || line.clientLineId) && line.quantity > 0);
  if (lines.some((line) => line.soldTotalMinor === undefined || line.soldTaxMinor === undefined)) return { offered: false, reason: 'sold_unknown' };
  const tillRefunds = order.refunds.map((refund) => ({ lines: refund.lines! }));
  const tillRefunded = new Map<string, number>();
  for (const refund of tillRefunds) for (const { orderLineId, quantity } of refund.lines) {
    tillRefunded.set(orderLineId, (tillRefunded.get(orderLineId) ?? 0) + quantity);
  }
  const excess = lines.flatMap((line) => {
    const quantity = Math.min(line.quantity, line.returnedQuantity ?? 0) - (tillRefunded.get(line.id) ?? 0);
    return quantity > 0 ? [{ orderLineId: line.id, quantity }] : [];
  });
  const refunds = excess.length ? [...tillRefunds, { lines: excess }] : tillRefunds;
  const available = refundableLines(lines, refunds);
  if (quote && paidMinor - refundedMinor <= 0 && !available.some((line) => line.refundableQuantity > 0)) return { offered: false, reason: 'refunded' };
  const earlierLineMoney = tillRefunds.map((refund) => sum(refund.lines.map((line) => line.netMinor + line.taxMinor)));
  const shippingMinor = sum(order.shipping.map(gross));
  // Earlier shipping is an upper estimate: the store does not return each refund's shipping.
  const earlierShippingMinor = sum(order.refunds.map((refund, index) => Math.max(0, refund.amountMinor - earlierLineMoney[index])));
  const refundableShippingMinor = Math.max(0, shippingMinor - earlierShippingMinor);
  let remainderShareMinor = 0;
  // Mirror the plugin's ADR 0026 rulings B/N1: a negative difference needs a covering net or the largest gross line's tax.
  if (!quote) {
    const fees = ownPayment ? order.fees : [...order.lines.filter((line) => !line.clientLineId), ...order.fees];
    const remainderMinor = paidMinor - shippingMinor - sum(fees.map(gross)) - sum(earlierLineMoney);
    const request = available.map(({ orderLineId, refundableQuantity }) =>
      ({ orderLineId, quantity: refundableQuantity, restock: false }));
    const { priced, totalMinor } = priceRefund(lines, refunds, request);
    if (!excess.length && priced.length) {
      const difference = remainderMinor - totalMinor;
      if (Math.abs(difference) > lines.length) return { offered: false, reason: 'money_drift' };
      const largest = priced.reduce((best, line) => line.totalMinor >= best.totalMinor ? line : best);
      if (difference >= 0 || priced.some((line) => line.netMinor >= -difference) || largest.taxMinor + difference >= 0) {
        remainderShareMinor = difference;
      }
    }
  }
  // Without TallyUI#2026 the emptying refund's share cannot be shown, so the whole own-payment refund is refused.
  if (ownPayment && ownPaymentRemainderPlan(remainderShareMinor).kind === 'refuse') return { offered: false, reason: 'own_payment_remainder' };
  const labels = [...new Set(tenders.filter((tender) => tender.method !== 'cash').map((tender) => paymentLabel(tender.method)))];
  const version = options?.refundVersion ?? 1;
  const saleRoundingMinor = ownPayment || version === 1 || excess.length ? 0 : Number.isSafeInteger(order.cashRoundingMinor)
    ? order.cashRoundingMinor! : sum((options?.cashRoundings ?? []).map(({ minor }) => minor));
  return {
    offered: true, lines, refunds, tillRefunded, refundVersion: version, saleRoundingMinor, refundedMinor, refundableShippingMinor, remainderShareMinor,
    orderTotalMinor: paidMinor + Math.max(0, saleRoundingMinor), ownPayment, quote,
    ...(ownPayment ? { originalMethod: { title: ownPaymentTitle(order, options?.pluginContract), available: true as const, only: true as const } }
      : labels.length ? { originalMethod: { title: labels.join(', '), available: true as const } } : {}),
  };
}

export function quoteTaxOf(input: Extract<RefundFormInput, { offered: true }>, order: StoreOrder):
  (lines: RefundQuoteLine[], selection: RefundSelection) => PosRefundTax | undefined {
  return (lines, selection) => {
    // The store can change a line's net while keeping its tax.
    const { priced } = priceRefund(input.lines, input.refunds, selection.lines);
    const unmatched = new Map(priced.map((line) => [line.orderLineId, line]));
    for (const { orderLineId, netMinor, taxMinor, stockOnly } of lines) {
      const line = unmatched.get(orderLineId);
      if (!line && stockOnly && netMinor === 0 && taxMinor === 0) continue;
      if (!line || line.netMinor !== netMinor || line.taxMinor !== taxMinor) return undefined;
      unmatched.delete(orderLineId);
    }
    if (unmatched.size) return undefined;
    return refundTaxOf({
      lines: input.lines, refunds: input.refunds, request: selection.lines, orderTaxLines: order.taxLines,
      shipping: selection.shippingMinor > 0 ? { lines: order.shipping, refundableMinor: input.refundableShippingMinor,
        amountMinor: selection.shippingMinor } : undefined,
    });
  };
}

export function refundEmptiesLines(value: RefundFormValue, input: Extract<RefundFormInput, { offered: true }>): boolean {
  return value.lines.length > 0 && input.lines.every(({ id, quantity }) => (input.tillRefunded.get(id) ?? 0)
    + (value.lines.find((line) => line.orderLineId === id)?.quantity ?? 0) >= quantity);
}

export function refundRequest(value: RefundFormValue, input: Extract<RefundFormInput, { offered: true }>): RefundFormValue {
  if (input.quote) return value;
  // The own-payment form already shows and sends the store's total (remainder share included); nothing is added behind it.
  if (input.ownPayment) return value;
  const emptiesLines = refundEmptiesLines(value, input);
  // ADR 0026 decision 9: the plugin prices the line remainder; only the sale's rounding goes back separately in v2.
  if (input.refundVersion === 2) {
    const { cashRoundingMinor: _formShare, ...request } = value;
    return emptiesLines && input.saleRoundingMinor !== 0 ? { ...request, cashRoundingMinor: input.saleRoundingMinor } : request;
  }
  return emptiesLines && input.remainderShareMinor !== 0 ? { ...value, adjustmentMinor: value.adjustmentMinor - input.remainderShareMinor } : value;
}
