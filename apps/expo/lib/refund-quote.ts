import { useCallback, useEffect, useRef, useState } from 'react';
import type { PosRefundTax, RefundQuote, RefundQuoteLine, RefundSelection } from '@tallyui/pos';
import { REFUND_QUOTE_PLUGIN_CONTRACT } from './plugin-contract';
import { authHeaders } from './pos-connector';
import type { Session } from './session';

// Wait for the cashier to finish changing the selection before asking the store.
export const REFUND_QUOTE_DEBOUNCE_MS = 250;
// Bound the wait for a store answer, including reading its body.
export const REFUND_QUOTE_TIMEOUT_MS = 10_000;
export const REFUND_QUOTE_DENIED = "You don't have permission to refund orders. An administrator can grant it in Medusa Admin.";

export type RefundQuoteBase = { clientRefundId: string; clientOrderId?: string; registerId: string; sessionId: string };
type TaxOf = (lines: RefundQuoteLine[], selection: RefundSelection) => PosRefundTax | undefined;

export function parseRefundQuote(body: unknown, selectionKey: string, taxOf?: (lines: RefundQuoteLine[]) => PosRefundTax | undefined): RefundQuote {
  const failed: RefundQuote = { selectionKey, status: 'failed' };
  if (!body || typeof body !== 'object' || !('ok' in body)) return failed;
  if (body.ok === false && 'message' in body && typeof body.message === 'string') {
    return { selectionKey, status: 'refused', message: body.message };
  }
  if (body.ok !== true || !('totalMinor' in body) || typeof body.totalMinor !== 'number' ||
    !Number.isSafeInteger(body.totalMinor) || body.totalMinor < 0 || !('lines' in body) || !Array.isArray(body.lines)) return failed;

  const lines: RefundQuoteLine[] = [];
  for (const line of body.lines) {
    if (!line || typeof line !== 'object') return failed;
    const { orderLineId, quantity, netMinor, taxMinor, stockOnly } = line;
    if (typeof orderLineId !== 'string' || !Number.isSafeInteger(quantity) || !Number.isSafeInteger(netMinor) ||
      netMinor < 0 || !Number.isSafeInteger(taxMinor) || taxMinor < 0 || typeof stockOnly !== 'boolean') return failed;
    lines.push({ orderLineId, quantity, netMinor, taxMinor, stockOnly });
  }
  const tax = taxOf?.(lines);
  return { selectionKey, status: 'ready', lines, totalMinor: body.totalMinor, ...(tax && { tax }) };
}

export function useRefundQuote({ session, orderId, base, resetKey, taxOf }: {
  session: Session | null; orderId: string; base: RefundQuoteBase | null; resetKey?: unknown; taxOf?: TaxOf;
}) {
  const [quote, setQuote] = useState<RefundQuote>();
  const taxOfRef = useRef(taxOf);
  taxOfRef.current = taxOf;
  const cache = useRef(new Map<string, RefundQuote>());
  const latest = useRef<RefundSelection | null>(null);
  // Only one phase is active at a time: waiting to send, then waiting for the answer.
  const cancel = useRef<(() => void) | null>(null);
  const contract = session?.capabilities?.pluginContract ?? 0;
  const enabled = contract >= REFUND_QUOTE_PLUGIN_CONTRACT && base !== null;
  const baseUrl = session?.baseUrl;
  const token = session?.token;
  const { clientRefundId, clientOrderId, registerId, sessionId } = base ?? {};

  // Reset during render so the form never receives a previous order's quote before effects run.
  const [scope, setScope] = useState({ enabled, resetKey, orderId, baseUrl, token });
  const generation = useRef(0);
  const changed = scope.enabled !== enabled || !Object.is(scope.resetKey, resetKey) || scope.orderId !== orderId ||
    scope.baseUrl !== baseUrl || scope.token !== token;
  if (changed) {
    generation.current++;
    setScope({ enabled, resetKey, orderId, baseUrl, token });
    setQuote(undefined);
  }
  useEffect(() => () => {
    cancel.current?.();
    cancel.current = null;
    cache.current.clear();
  }, [scope]);
  useEffect(() => () => { latest.current = null; }, [orderId, resetKey]);

  const request = useCallback((selection: RefundSelection, retry: boolean) => {
    latest.current = selection;
    cancel.current?.();
    cancel.current = null;
    const { selectionKey, lines, shippingMinor, adjustmentMinor, cashRoundingMinor, destination } = selection;
    if (!enabled || token === undefined || (!lines.length && shippingMinor === 0 && adjustmentMinor === 0)) {
      setQuote(undefined);
      return;
    }
    if (retry) cache.current.delete(selectionKey);
    const cached = cache.current.get(selectionKey);
    if (cached) {
      setQuote(cached);
      return;
    }
    setQuote({ selectionKey, status: 'loading' });

    const requestGeneration = generation.current;
    const send = async () => {
      if (requestGeneration !== generation.current) return;
      const controller = new AbortController();
      const { signal } = controller;
      const failed: RefundQuote = { selectionKey, status: 'failed' };
      const timeout = setTimeout(() => {
        if (requestGeneration !== generation.current) return;
        controller.abort();
        cancel.current = null;
        if (latest.current?.selectionKey === selectionKey) setQuote(failed);
      }, REFUND_QUOTE_TIMEOUT_MS);
      cancel.current = () => { clearTimeout(timeout); controller.abort(); };

      let answer = failed;
      let cacheable = true;
      try {
        const response = await fetch(`${baseUrl}/tally/v1/orders/${encodeURIComponent(orderId)}/refund-quote`, {
          method: 'POST', headers: { ...authHeaders(token), 'content-type': 'application/json' }, signal,
          body: JSON.stringify({
            clientRefundId, orderId, clientOrderId, registerId, sessionId, lines, shippingMinor, adjustmentMinor,
            cashRoundingMinor: cashRoundingMinor || undefined, totalMinor: 0, destination,
            reason: 'Refund quote', createdAt: new Date().toISOString(),
          }),
        });
        if (response.status === 403) {
          answer = { selectionKey, status: 'refused', message: REFUND_QUOTE_DENIED };
          cacheable = false;
        } else if (response.status === 200 || response.status === 400) {
          const body = await response.json();
          if (!signal.aborted) answer = parseRefundQuote(body, selectionKey, (lines) => taxOfRef.current?.(lines, selection));
        }
      } catch {
        answer = failed;
      }
      clearTimeout(timeout);
      if (requestGeneration !== generation.current || signal.aborted || latest.current?.selectionKey !== selectionKey) return;
      cancel.current = null;
      if (cacheable && (answer.status === 'ready' || answer.status === 'refused')) cache.current.set(selectionKey, answer);
      setQuote(answer);
    };

    if (retry) void send();
    else {
      const timer = setTimeout(send, REFUND_QUOTE_DEBOUNCE_MS);
      cancel.current = () => clearTimeout(timer);
    }
  }, [enabled, baseUrl, token, orderId, clientRefundId, clientOrderId, registerId, sessionId]);

  useEffect(() => {
    if (latest.current) request(latest.current, false);
  }, [scope]);

  const onSelectionChange = useCallback((selection: RefundSelection) => request(selection, false), [request]);
  const onRetry = useCallback(() => {
    if (latest.current) request(latest.current, true);
  }, [request]);
  return { quote: changed ? undefined : quote, onSelectionChange, onRetry };
}
