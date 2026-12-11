import { useEffect, useState } from 'react';
import type { StoreOrder } from '@tallyui/core';
import { authHeaders } from './pos-connector';
import type { Session } from './session';

const rows = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter(row => row && typeof row === 'object') : [];
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';

export function refundStampsFromOrder(body: unknown) {
  const stamps = new Map<string, { createdAt: string; createdBy?: string }>();
  const order = (body as { order?: { payment_collections?: unknown } } | null)?.order;
  for (const collection of rows(order?.payment_collections)) for (const payment of rows(collection.payments)) {
    for (const refund of rows(payment.refunds)) {
      const id = text(refund.id), createdAt = text(refund.created_at), createdBy = text(refund.created_by);
      if (id && Number.isFinite(Date.parse(createdAt))) stamps.set(id, { createdAt, ...(createdBy ? { createdBy } : {}) });
    }
  }
  return stamps;
}

export function userNamesFromUsers(body: unknown) {
  const names = new Map<string, string>();
  for (const user of rows((body as { users?: unknown } | null)?.users)) {
    const id = text(user.id), name = `${text(user.first_name)} ${text(user.last_name)}`.trim() || text(user.email);
    if (id && name) names.set(id, name);
  }
  return names;
}

export function useStoreRefundStamps(session: Session | null | undefined, order: StoreOrder | null | undefined) {
  const baseUrl = session?.baseUrl, token = session?.token, id = order?.id;
  const refundIds = order?.refunds?.length ? JSON.stringify(order.refunds.map(refund => refund.id)) : '';
  const [stamps, setStamps] = useState<ReadonlyMap<string, { createdAt: string; by?: string }>>(() => new Map());
  useEffect(() => {
    setStamps(new Map());
    if (!baseUrl || !token || !id || !refundIds) return;
    const controller = new AbortController();
    const read = async (path: string) => {
      try {
        const response = await globalThis.fetch(`${baseUrl}/admin/${path}`, { headers: authHeaders(token), signal: controller.signal });
        return response.ok ? await response.json() : null;
      } catch { return null; }
    };
    void (async () => {
      const fields = ['id', ...['id', 'created_at', 'created_by'].map(field => `payment_collections.payments.refunds.${field}`)];
      const refunds = refundStampsFromOrder(await read(`orders/${encodeURIComponent(id)}?fields=${fields.join(',')}`));
      if (controller.signal.aborted) return;
      const ids = [...new Set(Array.from(refunds.values()).flatMap(stamp => stamp.createdBy ? [stamp.createdBy] : []))];
      const query = ids.map(userId => `id[]=${encodeURIComponent(userId)}`).join('&');
      const names = userNamesFromUsers(ids.length ? await read(`users?${query}&fields=id,first_name,last_name,email&limit=${ids.length}`) : null);
      if (!controller.signal.aborted) setStamps(new Map(Array.from(refunds, ([refundId, { createdAt, createdBy }]) => {
        const by = createdBy && names.get(createdBy);
        return [refundId, by ? { createdAt, by } : { createdAt }];
      })));
    })();
    return () => controller.abort();
  }, [baseUrl, token, id, refundIds]);
  return stamps;
}
