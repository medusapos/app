import { REOPENABLE_CODES, type PosOrder, type ReopenRefusal } from '@tallyui/pos';

export type TillReopenFailure = { reason: ReopenRefusal | 'not_ready' | 'switch_refused' | 'checking_catalogue' | 'catalogue_unchecked'; message?: string; toCollectMinor?: number; toGiveBackMinor?: number };
type Handler = {
  reopen(order: PosOrder, options?: { withoutCoupons: true }): Promise<void>;
  resume(orderId: string): Promise<void>;
};
let current: Handler | undefined;

export function registerTillReopen(handler: Handler): () => void {
  current = handler;
  return () => { if (current === handler) current = undefined; };
}
export async function requestTillReopen(order: PosOrder, options?: { withoutCoupons: true }) {
  if (!current) throw { reason: 'not_ready' };
  await current.reopen(order, options);
}
export async function resumeTillSale(orderId: string) {
  if (!current) throw { reason: 'not_ready' };
  await current.resume(orderId);
}

export function unknownVariantIds(message: string | undefined): string[] | null {
  const prefix = 'Unknown variants: ';
  return message?.startsWith(prefix) ? message.slice(prefix.length).split(', ') : null;
}
export function tillVariantGone({ refusedIds, sells, synced }: { refusedIds: string[] | null; sells: (id: string) => boolean; synced: boolean }) {
  return (productId: string, variantId?: string) => {
    const id = variantId ?? productId;
    return (refusedIds === null ? synced : refusedIds.includes(id)) && !sells(id);
  };
}
// useSale's variantGone lookup, the opposite of tillVariantGone: false only when the loaded catalogue sells the id, true when unsure.
export function saleVariantGone({ loaded, sells }: { loaded: boolean; sells: (id: string) => boolean }) {
  if (!loaded) return undefined;
  return (productId: string, variantId?: string) => !sells(variantId ?? productId);
}
export function refusedStillSold(order: PosOrder, sells: (id: string) => boolean): string[] {
  return order.error?.code === 'unknown_variant' ? unknownVariantIds(order.error.message)?.filter(sells) ?? [] : [];
}
export function retriesReopen(reason: TillReopenFailure['reason']): boolean {
  return reason === 'not_ready' || reason === 'checking_catalogue' || reason === 'catalogue_unchecked';
}

// @tallyui/components/src/sale/orders-list.tsx:52-65 (not exported).
const refusalText: Record<ReopenRefusal, string> = {
  not_found: 'This sale is no longer on this device.',
  store_order: "The online store already has this order, so it can't be reopened here.",
  not_rejected: 'The online store no longer refuses this sale, so there is nothing to reopen.',
  code_not_reopenable: "Reopening can't fix what the online store refused here.",
  paid_back: "Money was already paid back on this sale, so it can't be reopened. Ask a manager to settle it.",
  already_replaced: 'This sale was already reopened as another sale.',
  discarded_draft: 'This sale was parked and then discarded with a manager approval. It stays on the register report; start a new sale instead.',
  session_closed: "This sale's register session is no longer open, so a manager settles it in Needs attention.",
  carried_draft_exists: "A parked sale already carries this sale's coupons. Resume it, or discard it and reopen without the coupon.",
  coupon_carry_inexact: "This sale's coupons can't be carried exactly, so it can't be reopened here.",
  open_in_cart: 'This sale is already open in the cart. Finish it there.',
  returned_line: "This sale holds a returned item, so it can't be reopened here.",
};
export function tillReopenText(failure: TillReopenFailure): string {
  if (failure.reason === 'checking_catalogue') return "The till is checking the store's catalogue for the item it refused. Try again in a moment.";
  if (failure.reason === 'catalogue_unchecked') return "The till still sells an item the store refused. Reconnect so the till can check the store's catalogue, then try again.";
  if (failure.reason === 'not_ready') return 'The till is still loading its catalogue. Try again in a moment.';
  if (failure.reason === 'switch_refused' && failure.message) return failure.message;
  return Object.hasOwn(refusalText, failure.reason) ? refusalText[failure.reason as ReopenRefusal] : "This sale can't be reopened here.";
}
export function reopensWithoutCoupons(order: PosOrder): boolean {
  return (order.error?.code === 'unknown_variant' && !!order.coupons?.length) || order.error?.code === 'coupon_invalid';
}
export function tillReopenable(order: PosOrder): boolean {
  return order.syncStatus === 'rejected' && REOPENABLE_CODES.includes(order.error?.code ?? '')
    && order.storeOrderId === undefined && order.reopenedAt === undefined;
}
