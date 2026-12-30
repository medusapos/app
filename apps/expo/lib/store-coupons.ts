import { ConnectorUnauthorizedError } from '@tallyui/core';
import { COUPON_LIST_PLUGIN_CONTRACT, COUPON_PAGE_PLUGIN_CONTRACT, COUPON_STATUS_PLUGIN_CONTRACT } from './plugin-contract';
import { authHeaders } from './pos-connector';
import type { Session } from './session';

export type StoreCoupon = {
  code: string; label: string | null; type: 'percentage' | 'fixed'; value: number; currency: string | null; endsAt: string | null;
};

export type CouponListing = StoreCoupon & {
  id: string | null; status: 'draft' | 'active' | 'inactive'; startsAt: string | null;
  usage: { used: number; limit: number | null } | null; usable: boolean;
};

function isCoupon(row: unknown): row is StoreCoupon {
  if (!row || typeof row !== 'object') return false;
  const coupon = row as Record<string, unknown>;
  return typeof coupon.code === 'string' && (coupon.label === null || typeof coupon.label === 'string') &&
    ((coupon.type === 'fixed' && typeof coupon.currency === 'string') || (coupon.type === 'percentage' && coupon.currency === null)) &&
    typeof coupon.value === 'number' && (coupon.endsAt === null || typeof coupon.endsAt === 'string');
}

export async function readStoreCoupons(session: Pick<Session, 'baseUrl' | 'token'>, pluginContract: number,
  currency?: string, fetchImpl = globalThis.fetch, timeoutMs = 5000): Promise<{ coupons: StoreCoupon[]; truncated: boolean } | null> {
  if (pluginContract < COUPON_LIST_PLUGIN_CONTRACT) return null;
  const query = () => currency === undefined ? '' : `?currency=${encodeURIComponent(currency)}`;
  return readCoupons(session, query, fetchImpl, timeoutMs, rows => rows.filter(isCoupon).map(({ code, label, type, value, currency, endsAt }) =>
    ({ code, label, type, value, currency, endsAt })));
}

export async function readCouponListing(session: Pick<Session, 'baseUrl' | 'token'>, pluginContract: number,
  fetchImpl = globalThis.fetch, timeoutMs = 5000): Promise<{ coupons: CouponListing[]; truncated: boolean } | null> {
  if (pluginContract < COUPON_STATUS_PLUGIN_CONTRACT) {
    const list = await readStoreCoupons(session, pluginContract, undefined, fetchImpl, timeoutMs);
    return list && { ...list, coupons: list.coupons.map(coupon => ({ ...coupon, id: null, status: 'active', startsAt: null, usage: null, usable: true })) };
  }
  return readCoupons(session, () => '?all=true', fetchImpl, timeoutMs, listingRows);
}

export async function readCouponPage(session: Pick<Session, 'baseUrl' | 'token'>, pluginContract: number,
  { q, offset }: { q: string; offset: number }, fetchImpl = globalThis.fetch, timeoutMs = 5000):
  Promise<{ coupons: CouponListing[]; count: number; offset: number; nextOffset: number; truncated: boolean } | null> {
  if (pluginContract < COUPON_PAGE_PLUGIN_CONTRACT) return null;
  const query = () => `?all=true&limit=100&offset=${offset}${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ''}`;
  const body = await readCouponEnvelope(session, query, fetchImpl, timeoutMs);
  if (!body || typeof body.count !== 'number' || !Number.isInteger(body.count) || body.count < 0 ||
    typeof body.offset !== 'number' || !Number.isInteger(body.offset) || body.offset < 0) return null;
  return { coupons: listingRows(body.coupons), count: body.count, offset: body.offset,
    nextOffset: body.offset + body.coupons.length, truncated: body.truncated };
}

function listingRows(rows: unknown[]): CouponListing[] {
  return rows.filter(isCoupon).flatMap(row => {
    const { code, label, type, value, currency, endsAt, id, status, startsAt, usage, usable } = row as CouponListing;
    if (typeof id !== 'string' || (status !== 'draft' && status !== 'active' && status !== 'inactive') ||
      (startsAt !== null && typeof startsAt !== 'string') || typeof usable !== 'boolean' ||
      (usage !== null && (typeof usage !== 'object' || !Number.isFinite(usage.used) || (usage.limit !== null && !Number.isFinite(usage.limit))))) return [];
    return [{ code, label, type, value, currency, endsAt, id, status, startsAt, usage: usage && { used: usage.used, limit: usage.limit }, usable }];
  });
}

async function readCoupons<T>(session: Pick<Session, 'baseUrl' | 'token'>, query: () => string, fetchImpl: typeof fetch,
  timeoutMs: number, select: (rows: unknown[]) => T[]): Promise<{ coupons: T[]; truncated: boolean } | null> {
  const body = await readCouponEnvelope(session, query, fetchImpl, timeoutMs);
  return body && { coupons: select(body.coupons), truncated: body.truncated };
}

async function readCouponEnvelope(session: Pick<Session, 'baseUrl' | 'token'>, query: () => string, fetchImpl: typeof fetch,
  timeoutMs: number): Promise<{ coupons: unknown[]; truncated: boolean; count?: number; offset?: number } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const controller = new AbortController();
    const body = await Promise.race([
      fetchImpl(`${session.baseUrl}/tally/v1/promotions${query()}`, { method: 'GET', headers: authHeaders(session.token), signal: controller.signal })
        .then(response => {
          if (response.status === 401) return new ConnectorUnauthorizedError("Couldn't load the store's coupons.", 401);
          return response.ok ? response.json() : null;
        }),
      new Promise<null>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null); }, timeoutMs); }),
    ]);
    if (body instanceof ConnectorUnauthorizedError) return Promise.reject(body);
    if (!body || typeof body !== 'object' || typeof body.limit !== 'number' || typeof body.truncated !== 'boolean' ||
      !Array.isArray(body.coupons)) return null;
    return body;
  } catch {
    return null;
  } finally { clearTimeout(timer); }
}
