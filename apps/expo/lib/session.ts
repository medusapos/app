import { parseDisplayAdvertisement, parseLineTax, parseTaxRounding, SignInError, type ServerCapabilities, type SignInResult } from '@tallyui/core';
import { medusaAdminUserAuth } from '@tallyui/connector-medusa';
import { authHeaders } from './pos-connector';

/** `capabilities`: the store's `order.create` contract (ADR-062), absent until a read was conclusive. */
export type Session = { baseUrl: string; email: string; token: string; name?: string; tokenExpiresAt?: number; capabilities?: ServerCapabilities };
export type LoginStage = 'checking-access' | null;
export type LoginErrorCode = 'invalid_credentials' | 'unsupported_account' | 'unreachable' | 'server_error' | 'invalid_url' | 'insecure_url' | 'no_pos_access' | 'timeout';
// V2 allows 10 s for discovery; sign-in does more work, so allow 15 s.
export const SIGN_IN_TIMEOUT_MS = 15_000;
export const SIGN_IN_TIMEOUT_MESSAGE = 'The store took too long to respond. Check that it is running and try again.';
export const NO_POS_ACCESS_MESSAGE = "This account can't use the POS. Ask the store owner for POS access.";
export const SESSION_EXPIRED_MESSAGE = 'Session expired — sign in to reconnect to the store.';
export class LoginError extends Error {
  constructor(readonly code: LoginErrorCode, message: string) { super(message); }
}

// Refresh with six hours left: Medusa's default token lifetime is one day.
export const REFRESH_WINDOW_MS = 6 * 60 * 60 * 1000;
const STORAGE_KEY = 'medusapos.session';
/** This till's register id (`getDeviceId` from `@tallyui/pos`) lives under this key; unchanged, so every till keeps its id. */
export const REGISTER_ID_KEY = 'medusapos.register_id';
export type SessionStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isPrivateHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '[::1]') return true;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return false;
  const octets = hostname.split('.').map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  const [a, b] = octets;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function withDefaultScheme(input: string): string {
  const address = input.trim();
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `https://${address}`;
}

export function normalizeBaseUrl(input: string): string {
  const baseUrl = withDefaultScheme(input).replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch { throw new LoginError('invalid_url', "Enter your store's address, like mystore.com."); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new LoginError('invalid_url', "Enter your store's address, like mystore.com.");
  }
  if (url.protocol === 'http:' && !isPrivateHost(url.hostname)) {
    throw new LoginError('insecure_url', 'Use https://. Plain http:// is only allowed for localhost and private network addresses.');
  }
  return baseUrl;
}

export async function login(baseUrl: string, email: string, password: string, fetchImpl = globalThis.fetch,
  onStage?: (stage: LoginStage) => void): Promise<Session> {
  baseUrl = normalizeBaseUrl(baseUrl);
  let result: SignInResult;
  const controller = new AbortController();
  let signInTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The connector is configured with signIn; the app owns everything around the exchange itself.
    result = await Promise.race([
      medusaAdminUserAuth.signIn!(baseUrl, { email, password }, { fetch: fetchImpl, signal: controller.signal }),
      new Promise<never>((_, reject) => {
        signInTimer = setTimeout(() => {
          reject(new LoginError('timeout', SIGN_IN_TIMEOUT_MESSAGE));
          controller.abort();
        }, SIGN_IN_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    if (!(error instanceof SignInError)) throw error; // an abort passes through unchanged
    if (error.code === 'invalid_credentials') throw new LoginError('invalid_credentials', 'Incorrect email or password.');
    if (error.code === 'failed') throw new LoginError('unreachable', 'Could not reach the backend.');
    if (error.code === 'unsupported') throw new LoginError('unsupported_account', 'This account requires an unsupported sign-in flow.');
    if (error.status === undefined) throw new LoginError('server_error', 'The backend could not sign you in.');
    if (error.status >= 200 && error.status < 300) throw new LoginError('server_error', 'The backend returned no token.');
    throw new LoginError('server_error', `The backend could not sign you in (HTTP ${error.status}).`);
  } finally { clearTimeout(signInTimer); }
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  onStage?.('checking-access');
  try {
    const probeController = new AbortController();
    await Promise.race([
      fetchImpl(`${baseUrl}/tally/v1/info`, { method: 'GET', headers: authHeaders(result.token), signal: probeController.signal }).then((response) => {
        if (response.status === 403) throw new LoginError('no_pos_access', NO_POS_ACCESS_MESSAGE);
      }),
      new Promise<null>((resolve) => { probeTimer = setTimeout(() => { probeController.abort(); resolve(null); }, 3000); }),
    ]);
  } catch (error) {
    if (error instanceof LoginError && error.code === 'no_pos_access') throw error;
  } finally {
    clearTimeout(probeTimer);
    onStage?.(null);
  }
  const session: Session = { baseUrl, email, token: result.token };
  if (result.capabilities) session.capabilities = result.capabilities;
  const expiresAt = result.expiresAt !== undefined ? Date.parse(result.expiresAt) : NaN;
  if (!Number.isNaN(expiresAt)) session.tokenExpiresAt = expiresAt;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const profileController = new AbortController();
    const profile: unknown = await Promise.race([
      fetchImpl(`${baseUrl}/admin/users/me`, {
        method: 'GET', headers: authHeaders(session.token), signal: profileController.signal,
      }).then((response) => response.ok ? response.json() : null),
      new Promise((resolve) => { timer = setTimeout(() => { profileController.abort(); resolve(null); }, 3000); }),
    ]);
    if (profile) {
      if (isRecord(profile) && isRecord(profile.user)) {
        const name = [profile.user.first_name, profile.user.last_name]
          .filter((part) => typeof part === 'string').join(' ').trim();
        if (name) session.name = name;
      }
    }
  } catch { /* The cashier name is optional; keep the successful login. */ }
  finally { clearTimeout(timer); }
  return session;
}

export async function refreshSession(session: Session, fetchImpl = globalThis.fetch): Promise<Session> {
  let response: Response;
  try {
    response = await fetchImpl(`${session.baseUrl}/auth/token/refresh`, {
      method: 'POST', headers: authHeaders(session.token),
    });
  } catch { throw new LoginError('unreachable', 'Could not reach the backend.'); }
  if (response.status === 401) throw new LoginError('invalid_credentials', 'Please sign in again.');
  if (!response.ok) throw new LoginError('server_error', 'The backend could not refresh the session.');
  const body: unknown = await response.json().catch(() => null);
  if (!isRecord(body) || typeof body.token !== 'string') throw new LoginError('server_error', 'The backend returned no token.');
  // The refresh endpoint doesn't return a new expiry; clear the old one rather than keep a stale value.
  return { ...session, token: body.token, tokenExpiresAt: undefined };
}

export function tokenExpiresAt(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const value: unknown = JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, '=')));
    if (!isRecord(value)) return null;
    const { exp } = value;
    return typeof exp === 'number' && Number.isFinite(exp * 1000) ? exp * 1000 : null;
  } catch { return null; }
}

export function shouldRefresh(token: string, now: number, expiresAt?: number): boolean {
  const expiry = expiresAt ?? tokenExpiresAt(token);
  return expiry === null || expiry === undefined || expiry <= now + REFRESH_WINDOW_MS;
}

export function defaultStorage(): SessionStorage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

/**
 * The store's `registerApproval` (ADR-082 d3): `thresholdMinor` a non-negative safe integer, or `undefined`. A local
 * copy of the check in `@tallyui/core`'s `parseInfoCapabilities`, because core doesn't export its parser.
 */
export function parseRegisterApproval(value: unknown): { thresholdMinor: number } | undefined {
  const thresholdMinor = isRecord(value) && !Array.isArray(value) ? value.thresholdMinor : undefined;
  return typeof thresholdMinor === 'number' && Number.isSafeInteger(thresholdMinor) && thresholdMinor >= 0 ? { thresholdMinor } : undefined;
}

/** A stored contract version: a safe integer ≥ 1, or `undefined`. */
function positiveVersion(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

export function loadSession(storage: SessionStorage | null): Session | null {
  try {
    const value: unknown = JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null');
    if (!isRecord(value) || typeof value.baseUrl !== 'string' || typeof value.email !== 'string' || typeof value.token !== 'string') return null;
    const stored = isRecord(value.capabilities) ? value.capabilities : {};
    const versions = (['register', 'orderRefund', 'orderReopen', 'orderUpdate', 'receiptEmail', 'paymentOutcomes', 'pluginContract'] as const)
      .flatMap((key) => positiveVersion(stored[key]) === undefined ? [] : [[key, stored[key]]]);
    const flags = (['coupons', 'multiplePayments', 'cashRounding', 'chargeTaxMode'] as const).flatMap((key) => typeof stored[key] === 'boolean' ? [[key, stored[key]]] : []);
    // Use core's wire parser so restore and a fresh read share one validation and return the same shape.
    const display = stored.customerDisplay;
    const customerDisplay = isRecord(display) && !Array.isArray(display)
      ? parseDisplayAdvertisement({ v: 1, iceServers: display.iceServers, snapshot: display.snapshot === true ? 1 : 0 }) : undefined;
    return { baseUrl: value.baseUrl, email: value.email, token: value.token,
      name: typeof value.name === 'string' ? value.name : undefined,
      tokenExpiresAt: typeof value.tokenExpiresAt === 'number' ? value.tokenExpiresAt : undefined,
      capabilities: typeof stored.orderCreate === 'number'
        ? { orderCreate: stored.orderCreate, ...Object.fromEntries(versions), ...Object.fromEntries(flags),
          ...(customerDisplay ? { customerDisplay } : {}),
          ...(parseTaxRounding(stored.taxRounding) ? { taxRounding: parseTaxRounding(stored.taxRounding) } : {}),
          ...(parseLineTax(stored.lineTax) ? { lineTax: parseLineTax(stored.lineTax) } : {}),
          ...(parseRegisterApproval(stored.registerApproval) ? { registerApproval: parseRegisterApproval(stored.registerApproval) } : {}),
        } : undefined };
  } catch { return null; }
}

export function saveSession(storage: SessionStorage | null, session: Session): void {
  try {
    const { baseUrl, email, token, name, tokenExpiresAt, capabilities } = session;
    storage?.setItem(STORAGE_KEY, JSON.stringify({ baseUrl, email, token, name, tokenExpiresAt, capabilities }));
  } catch { /* Keep the in-memory session when web storage is unavailable. */ }
}

export function clearSession(storage: SessionStorage | null): void {
  try { storage?.removeItem(STORAGE_KEY); } catch { /* Web storage may be unavailable. */ }
}
