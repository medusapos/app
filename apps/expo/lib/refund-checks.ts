import { useEffect, useState } from 'react';
import { REFUND_CHECKS_PLUGIN_CONTRACT } from './plugin-contract';
import { authHeaders } from './pos-connector';
import type { Session } from './session';

export type RefundCheck = { orderId: string; reference: string; paymentId: string; kind: 'stripe_more' | 'stripe_less';
  stripeMinor: number; medusaMinor: number; currency: string; checkedAt: string };

export function parseRefundChecks(body: unknown): RefundCheck[] {
  if (!body || typeof body !== 'object' || !('checks' in body) || !Array.isArray(body.checks)) return [];
  return body.checks.filter(row => row !== null && typeof row === 'object' && typeof row.orderId === 'string' &&
    typeof row.reference === 'string' && typeof row.paymentId === 'string' && (row.kind === 'stripe_more' || row.kind === 'stripe_less') &&
    Number.isFinite(row.stripeMinor) && Number.isFinite(row.medusaMinor) && typeof row.currency === 'string' && typeof row.checkedAt === 'string');
}

// The store's refund sweep runs every 15 minutes; a till re-reads well inside that.
export const REFUND_CHECKS_POLL_MS = 5 * 60_000;
export function useRefundChecks(session: Session | null, refreshKey: unknown = 0): RefundCheck[] {
  const [checks, setChecks] = useState<RefundCheck[]>([]);
  const contract = session?.capabilities?.pluginContract ?? 0;
  useEffect(() => {
    if (!session || contract < REFUND_CHECKS_PLUGIN_CONTRACT) return;
    const controller = new AbortController();
    const read = () => fetch(`${session.baseUrl}/tally/v1/refund-checks`, { headers: authHeaders(session.token), signal: controller.signal })
      .then(async response => {
        if (!response.ok) return;
        const body = await response.json();
        if (!controller.signal.aborted) setChecks(parseRefundChecks(body));
      }).catch(() => {});
    void read();
    const timer = setInterval(read, REFUND_CHECKS_POLL_MS);
    return () => { controller.abort(); clearInterval(timer); };
  }, [refreshKey, session?.baseUrl, session?.token, contract]);
  return contract >= REFUND_CHECKS_PLUGIN_CONTRACT ? checks : [];
}
