import { ConnectorUnauthorizedError, CustomerServiceError, type TallyConnector } from '@tallyui/core';
import { limitFetch } from './limited-fetch';

export const RECEIPT_EMAIL_FAILED = "Couldn't send the receipt. Try again.";

/** `clientEmailId` names one press of Send: a receipt the store knows was sent isn't sent again for the same id. */
export type EmailReceiptRequest = (context: Parameters<NonNullable<TallyConnector['emailReceipt']>>[0], orderId: string, email: string,
  options?: { saveToBilling?: boolean; clientEmailId?: string }) => Promise<void>;

export const emailReceipt: EmailReceiptRequest = async (context, orderId, email, options) => {
  let response: Response;
  try {
    // A write, yet with the 30-second limit: the next try has the same clientEmailId, so the store doesn't send a sent receipt
    // again. More than one can arrive with an older plugin, when the store stopped half way, or when its provider took the receipt but reported an error: better than none, as in WCPOS v2.
    response = await limitFetch()(`${context.baseUrl.replace(/\/+$/, '')}/tally/v1/orders/${encodeURIComponent(orderId)}/receipt-email`, {
      method: 'POST',
      headers: { ...context.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, saveToBilling: options?.saveToBilling, clientEmailId: options?.clientEmailId }),
      signal: context.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw new CustomerServiceError('network', RECEIPT_EMAIL_FAILED);
  }
  if (response.ok) return;

  let message = RECEIPT_EMAIL_FAILED;
  try {
    const body: unknown = await response.json();
    if (typeof body === 'object' && body !== null && 'message' in body &&
      typeof body.message === 'string' && body.message.length > 0) message = body.message;
  } catch {
    // A non-JSON error response uses the same receipt-specific copy.
  }
  const status = response.status;
  if (status === 401 || status === 403) throw new ConnectorUnauthorizedError(message, status);
  throw new CustomerServiceError(status === 400 || status === 404 ? 'invalid' : 'server', message, { status });
};
