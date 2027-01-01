import type { ApprovalNeeded } from '@tallyui/pos';
import { authHeaders } from './pos-connector';
import { login, LoginError, type SessionStorage } from './session';

/**
 * A close over this count variance, in minor units, needs a manager's approval (ADR 0018): €5.00 for the EUR
 * stores the app serves today. The fallback for a store that sends no registerApproval setting.
 */
export const VARIANCE_THRESHOLD_MINOR = 500;

/**
 * How long an approval (the sign-in and `/admin/users/me`) may take before it gives up as offline (#89 review): a
 * network that never answers must not hold the count's dialog on "Checking…".
 */
export const APPROVAL_TIMEOUT_MS = 15000;

export type Approval = { approvedBy: string; approvedByName: string };
export class ApprovalError extends Error {
  constructor(readonly code: 'invalid' | 'offline' | 'failed' | 'cancelled' | 'unsupported', message: string) { super(message); }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * A second Medusa admin login for a close over the threshold (ADR 0018, option b): signs in with the approver's
 * email and password without saving or replacing the cashier's session, reads `/admin/users/me` with that token,
 * then drops the token. Nothing here stores, logs or returns the password or the token.
 *
 * `signal` (the dialog's Cancel) aborts both requests and rejects with `cancelled`; after `timeoutMs` they are
 * aborted and it rejects as `offline`. Either way it settles then, even if a request ignores its signal.
 */
export function requestApproval(baseUrl: string, email: string, password: string, options: ApprovalOptions = {}): Promise<Approval> {
  return settleApproval((fetchWith) => approve(baseUrl, email, password, fetchWith), options);
}

type ApprovalOptions = { signal?: AbortSignal; fetchImpl?: typeof fetch; timeoutMs?: number };
export type StoreApproval = Approval & { approval: string; expiresAt?: string };
export type StoreApprovalRequest = Pick<ApprovalNeeded, 'sessionId' | 'variance' | 'refundIds' | 'heldPayments'> & { email: string; password: string };
const APPROVE_FAILED = "Couldn't check the approval. Try again.";
// The route's refusals whose own `message` the dialog shows (ADR 0023, `POST /tally/v1/register-approvals`).
const STORE_REFUSALS = ['approval_mfa_unsupported', 'approval_forbidden', 'approval_session_unknown', 'approval_session_closed',
  'approval_rate_limited'];

/**
 * The store-verified approval (ADR 0023): posts the session, its variance and the manager's credentials to the
 * plugin's route with the cashier's token, and resolves the store's opaque proof and the approver. As in
 * `requestApproval`, the password goes only in the POST body and nothing here stores, logs or returns it.
 */
export function requestStoreApproval(baseUrl: string, token: string, request: StoreApprovalRequest,
  options: ApprovalOptions = {}): Promise<StoreApproval> {
  return settleApproval(async (fetchWith) => {
    const answer = await postApproval(fetchWith, baseUrl, 'register-approvals', token, request);
    const { approval, approvedBy, approvedByName, expiresAt } = answer;
    if (typeof approval !== 'string' || !approval || typeof approvedBy !== 'string' || !approvedBy) throw new ApprovalError('failed', APPROVE_FAILED);
    return { approval, approvedBy, approvedByName: typeof approvedByName === 'string' && approvedByName ? approvedByName : request.email,
      ...(typeof expiresAt === 'string' ? { expiresAt } : {}) };
  }, options);
}

// The device-clear route's refusals whose own `message` the dialog shows (#280, `POST /tally/v1/device-clear-approvals`).
const DEVICE_CLEAR_REFUSALS = ['invalid_payload', 'approval_mfa_unsupported', 'approval_forbidden', 'approval_rate_limited'];

/**
 * A manager's approval to clear this device while it has unsent data (#280): posts the manager's credentials to the
 * plugin's route with the cashier's token. A plugin without the route (404) rejects as `unsupported`. As in
 * `requestStoreApproval`, the password goes only in the POST body and nothing here stores, logs or returns it.
 */
export function requestDeviceClearApproval(baseUrl: string, token: string, { email, password }: { email: string; password: string },
  options: ApprovalOptions = {}): Promise<Approval & { expiresAt?: string }> {
  return settleApproval(async (fetchWith) => {
    const answer = await postApproval(fetchWith, baseUrl, 'device-clear-approvals', token, { email, password }, DEVICE_CLEAR_REFUSALS,
      "This store's MedusaPOS plugin can't approve clearing a device yet. Update the plugin on the store.");
    const { approvedBy, approvedByName, expiresAt } = answer;
    if (typeof approvedBy !== 'string' || !approvedBy) throw new ApprovalError('failed', APPROVE_FAILED);
    return { approvedBy, approvedByName: typeof approvedByName === 'string' && approvedByName ? approvedByName : email,
      ...(typeof expiresAt === 'string' ? { expiresAt } : {}) };
  }, options);
}

export function requestReleaseApproval(baseUrl: string, token: string, { email, password }: { email: string; password: string },
  options: ApprovalOptions = {}): Promise<Approval> {
  return settleApproval(async (fetchWith) => {
    const { approvedBy, approvedByName } = await postApproval(fetchWith, baseUrl, 'release-approvals', token,
      { email, password }, DEVICE_CLEAR_REFUSALS, "This store's MedusaPOS plugin can't approve a release yet. Update the plugin on the store.");
    if (typeof approvedBy !== 'string' || !approvedBy) throw new ApprovalError('failed', APPROVE_FAILED);
    return { approvedBy, approvedByName: typeof approvedByName === 'string' && approvedByName ? approvedByName : email };
  }, options);
}

// The plugin approval routes' POST and refusals: the body of a 2xx answer, else the refusal as an ApprovalError. With
// `missing`, a 404 (a plugin without the route) rejects as `unsupported` with that message.
async function postApproval(fetchWith: typeof fetch, baseUrl: string, route: string, token: string, payload: Record<string, unknown>,
  refusals = STORE_REFUSALS, missing?: string): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchWith(`${baseUrl.trim().replace(/\/+$/, '')}/tally/v1/${route}`, { method: 'POST',
      headers: { ...authHeaders(token), 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  } catch { throw new ApprovalError('offline', 'Could not reach the backend.'); }
  const body: unknown = await response.json().catch(() => null);
  const answer = isRecord(body) ? body : {};
  if (!response.ok) {
    if (missing && response.status === 404) throw new ApprovalError('unsupported', missing);
    if (response.status === 401 && answer.code === 'approval_invalid_credentials') throw new ApprovalError('invalid', "That email and password didn't work.");
    const own = refusals.includes(answer.code as string) && typeof answer.message === 'string' ? answer.message : '';
    throw new ApprovalError('failed', own || APPROVE_FAILED);
  }
  return answer;
}

// A request's signal: the approval's, or one that follows both it and the request's own. By hand, as `limitFetch`.
function eitherSignal(approval: AbortSignal, own?: AbortSignal | null): AbortSignal {
  if (!own) return approval;
  const controller = new AbortController();
  const onApproval = () => controller.abort(approval.reason);
  const onOwn = () => { approval.removeEventListener('abort', onApproval); controller.abort(own.reason); };
  if (approval.aborted) onApproval(); else approval.addEventListener('abort', onApproval, { once: true });
  if (own.aborted) onOwn(); else own.addEventListener('abort', onOwn, { once: true });
  return controller.signal;
}

// Both approvals' abort, timeout and Cancel, as `requestApproval` describes them.
async function settleApproval<T>(run: (fetchWith: typeof fetch) => Promise<T>, { signal, fetchImpl = globalThis.fetch,
  timeoutMs = APPROVAL_TIMEOUT_MS }: ApprovalOptions): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) controller.abort();
  const aborted = new Promise<never>((_, reject) => {
    const stop = () => reject(timedOut ? new ApprovalError('offline', 'Could not reach the backend.')
      : new ApprovalError('cancelled', 'The approval was cancelled.'));
    if (controller.signal.aborted) stop(); else controller.signal.addEventListener('abort', stop, { once: true });
  });
  aborted.catch(() => {}); // Settled by the race below, or not at all once the request has won it.
  const fetchWith = ((input, init) => fetchImpl(input, { ...init, signal: eitherSignal(controller.signal, init?.signal) })) as typeof fetch;
  try {
    return await Promise.race([run(fetchWith), aborted]);
  } catch (error) {
    if (controller.signal.aborted) throw await aborted.catch((reason: unknown) => reason);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

async function approve(baseUrl: string, email: string, password: string, fetchImpl: typeof fetch): Promise<Approval> {
  let token: string;
  try {
    ({ token } = await login(baseUrl, email, password, fetchImpl));
  } catch (error) {
    if (error instanceof LoginError && error.code === 'unreachable') throw new ApprovalError('offline', error.message);
    if (error instanceof LoginError && (error.code === 'invalid_credentials' || error.code === 'unsupported_account')) {
      throw new ApprovalError('invalid', "That email and password didn't work.");
    }
    if (error instanceof TypeError) throw new ApprovalError('offline', 'Could not reach the backend.');
    throw new ApprovalError('failed', APPROVE_FAILED);
  }
  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl.trim().replace(/\/+$/, '')}/admin/users/me`, { method: 'GET', headers: authHeaders(token) });
  } catch { throw new ApprovalError('offline', 'Could not reach the backend.'); }
  const body: unknown = response.ok ? await response.json().catch(() => null) : null;
  const user = isRecord(body) && isRecord(body.user) ? body.user : null;
  if (!user || typeof user.id !== 'string' || !user.id) throw new ApprovalError('failed', "Couldn't check the approval. Try again.");
  const name = [user.first_name, user.last_name].filter((part) => typeof part === 'string').join(' ').trim();
  return { approvedBy: user.id, approvedByName: name || (typeof user.email === 'string' && user.email ? user.email : email) };
}

// Approvers' names by user id, per backend (like ADR 0016's device settings): a close resumed after a restart has
// no approver name on its session, so the closure's name comes from here. Ids and names only, never a credential.
const PREFIX = 'medusapos.approvers.';
// Plenty for a store's managers; the oldest entries go first.
const MAX_APPROVERS = 50;

export function loadApprovers(storage: SessionStorage | null, baseUrl: string): Record<string, string> {
  try {
    const value: unknown = JSON.parse(storage?.getItem(PREFIX + baseUrl) ?? 'null');
    if (!isRecord(value) || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch { return {}; }
}

export function rememberApprover(storage: SessionStorage | null, baseUrl: string, id: string, name: string): void {
  const others = Object.entries(loadApprovers(storage, baseUrl)).filter(([key]) => key !== id);
  const next = Object.fromEntries([...others, [id, name]].slice(-MAX_APPROVERS));
  try { storage?.setItem(PREFIX + baseUrl, JSON.stringify(next)); } catch { /* The name then falls back to the id. */ }
}
