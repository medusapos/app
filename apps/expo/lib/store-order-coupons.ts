import { useEffect, useState } from 'react';
import type { StoreOrder } from '@tallyui/core';
import { STORE_ORDER_COUPONS_PLUGIN_CONTRACT } from './plugin-contract';
import { authHeaders } from './pos-connector';
import type { Session } from './session';

// Stopgap (desk ruling D6, 2026-12-11): TallyUI's Medusa connector reads store orders with `coupons: []` (TallyUI#1674),
// so the store-order sheet reads the codes from our plugin's GET /tally/v1/orders instead. Display only: just the `code`
// strings, never an amount. Remove this file when the connector reads coupons.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The coupon codes of order `orderId` in a StoreOrderPage body, in the route's order; [] for anything malformed. */
export function couponCodesFromOrdersPage(body: unknown, orderId: string): string[] {
  const orders = isRecord(body) && Array.isArray(body.orders) ? body.orders : [];
  const match: unknown = orders.find((order) => isRecord(order) && order.id === orderId);
  const coupons = isRecord(match) && Array.isArray(match.coupons) ? match.coupons : [];
  return coupons.flatMap((coupon) => isRecord(coupon) && typeof coupon.code === 'string' && coupon.code ? [coupon.code] : []);
}

/** The Discount chip's text for a store order: its own codes, else (contract 3+) the plugin's, read once per order id. */
export function useStoreOrderCouponCodes(session: Session | null | undefined, order: StoreOrder | null): string | undefined {
  const own = order?.coupons?.map((coupon) => coupon.code).join(', ') || undefined;
  const baseUrl = session?.baseUrl;
  const token = session?.token;
  const read = !own && order && baseUrl && token
    && (session?.capabilities?.pluginContract ?? 0) >= STORE_ORDER_COUPONS_PLUGIN_CONTRACT ? order.id : null;
  const [fetched, setFetched] = useState<{ id: string; codes: string } | null>(null);
  useEffect(() => {
    if (!read || !baseUrl || !token) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ ids: read, page: '1', perPage: '1', allChannels: 'true' });
    globalThis.fetch(`${baseUrl}/tally/v1/orders?${query}`, { method: 'GET', headers: authHeaders(token), signal: controller.signal })
      .then((response) => response.ok ? response.json() : null)
      .then((body: unknown) => {
        if (controller.signal.aborted) return;
        setFetched({ id: read, codes: couponCodesFromOrdersPage(body, read).map((code) => code.toUpperCase()).join(', ') });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [read, baseUrl, token]);
  return own ?? ((read && fetched?.id === read && fetched.codes) || undefined);
}
