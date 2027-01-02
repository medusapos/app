import { authHeaders } from './pos-connector';
import type { Session } from './session';

// The lowest plugin `pluginContract` (on /tally/v1/info) this app works with. Raise it together with the plugin's
// PLUGIN_CONTRACT (packages/medusa-plugin/src/api/tally/v1/versions.ts) when the app starts depending on something newer.
// 1: Reports' closures rely on the plugin filtering GET /tally/v1/registers/{id}/closures by `cashier` (#446).
export const MIN_PLUGIN_CONTRACT = 1;
// The plugin contract that adds POST /tally/v1/device-clear-approvals (#280); only Clear all local data needs it, so
// MIN_PLUGIN_CONTRACT stays 1 (raising it would lock every store on an older plugin out of the app).
export const DEVICE_CLEAR_PLUGIN_CONTRACT = 2;
// The plugin contract that prices and applies order.refund v1 (ADR 0026 decision 8); only Refund needs it.
export const REFUND_PLUGIN_CONTRACT = 5;
// The plugin contract that adds `region_id` and `terminal` on GET /tally/v1/payment-providers; only Card readers needs it.
export const CARD_READERS_PLUGIN_CONTRACT = 6;
// GET /tally/v1/orders returns each till refund's lines (#629).
export const REFUND_LINES_PLUGIN_CONTRACT = 6;
// The Orders sheet's Refund needs each line's sold figures and returned quantity (#636).
export const PARTIAL_REFUND_PLUGIN_CONTRACT = 7;
// GET /tally/v1/promotions lists coupon codes for the till's Coupon tab.
export const COUPON_LIST_PLUGIN_CONTRACT = 8;
// Reports › Closures' stat cards read each store closure's opening float.
export const CLOSURE_FLOAT_PLUGIN_CONTRACT = 9;
// An emptying order.refund v2 can return the sale's cash rounding.
export const CASH_ROUNDING_REFUND_PLUGIN_CONTRACT = 10;
// GET /tally/v1/permissions says whether the user may edit product prices (row 78).
export const PRODUCT_EDIT_PLUGIN_CONTRACT = 12;
// GET /tally/v1/closures/{id} and its recount route (AUDIT 17); only Reports' closure Recount needs it (PR B).
export const CLOSURE_RECOUNT_PLUGIN_CONTRACT = 16;
// GET /tally/v1/promotions?all=true lists every code with id, status, startsAt, usage and usable; the Coupons area's status, Usage and Admin link need it (row 104).
export const COUPON_STATUS_PLUGIN_CONTRACT = 17;
// Earlier closures show the store's stored expected and variance.
export const CLOSURE_STORED_FIGURES_PLUGIN_CONTRACT = 18;
// GET and POST /tally/v1/stock-levels read and set a variant's on-hand count at the till's location (AUDIT 30).
export const STOCK_EDIT_PLUGIN_CONTRACT = 19;
// order.refund refunds a same-channel web order to its own payment only, reported as ownPaymentMinor (ae13, #1033).
export const OWN_PAYMENT_REFUND_PLUGIN_CONTRACT = 20;
// The card method collects on the store's Stripe reader through /tally/v1/terminal/{collect,status,cancel,readers}, when
// /info also advertises `terminal` (ADR 0027). 22, not 21: refunds of those card legs (PR 3) arrived at 22, and a till
// never takes a card it cannot refund.
export const TERMINAL_PLUGIN_CONTRACT = 22;
// modifiedAfter on GET /tally/v1/orders lists older orders refunded since, so Reports counts a refund on its own day (AUDIT 17).
export const MODIFIED_AFTER_PLUGIN_CONTRACT = 23;
// The restart lookup (TallyUI#2466) asks the store for a card leg by clientPaymentId through /tally/v1/terminal/find,
// and reads amountMinor on authorized answers. 25 is the contract that added both.
export const FIND_PLUGIN_CONTRACT = 25;
// GET /tally/v1/refund-checks lists the till channel's card refunds a manager must settle (#1387).
export const REFUND_CHECKS_PLUGIN_CONTRACT = 26;
// POST /tally/v1/orders/{id}/refund-quote prices a refund selection without starting it (refund quote P2).
export const REFUND_QUOTE_PLUGIN_CONTRACT = 28;
// GET /tally/v1/permissions also answers editOrders (Medusa's order read and update), for the store order's Edit tab (AUDIT 18).
export const ORDER_EDIT_PLUGIN_CONTRACT = 31;
// GET /tally/v1/permissions also answers editVariants.
export const VARIANT_EDIT_PLUGIN_CONTRACT = 32;
// Contract 33: q, offset and limit on GET /tally/v1/promotions with an exact count (AUDIT 32)
export const COUPON_PAGE_PLUGIN_CONTRACT = 33;
// Contract 34: customerId=guest on GET /tally/v1/orders, orders with no customer (AUDIT 18)
export const GUEST_ORDERS_PLUGIN_CONTRACT = 34;
// GET and POST /tally/v1/orders/:id/note: the Edit tab's Note row.
export const ORDER_NOTE_PLUGIN_CONTRACT = 35;
// GET /tally/v1/permissions also answers editProductDetails.
export const PRODUCT_DETAILS_PLUGIN_CONTRACT = 36;
// POST /tally/v1/release-approvals checks a manager for a refund or card payment release.
export const RELEASE_APPROVAL_PLUGIN_CONTRACT = 37;
// A web order's refund goes to its oldest live payment (#2190), so the till names that one alone (#2263). Not in the list
// below: an older plugin only makes the till name every payment, which is no reason to call it out of date.
export const OLDEST_PAYMENT_REFUND_PLUGIN_CONTRACT = 41;
// GET /tally/v1/register-names: other tills' names in Orders. Not in the list below either: an older plugin only leaves
// the short id, which is no reason to call it out of date.
export const REGISTER_NAMES_PLUGIN_CONTRACT = 42;
// the newest contract any feature here uses; Settings › Health calls a plugin below it out of date.
// Add each new feature constant to this list.
export const CURRENT_PLUGIN_CONTRACT = Math.max(
  DEVICE_CLEAR_PLUGIN_CONTRACT, REFUND_PLUGIN_CONTRACT, CARD_READERS_PLUGIN_CONTRACT,
  REFUND_LINES_PLUGIN_CONTRACT, PARTIAL_REFUND_PLUGIN_CONTRACT, COUPON_LIST_PLUGIN_CONTRACT,
  CLOSURE_FLOAT_PLUGIN_CONTRACT, CASH_ROUNDING_REFUND_PLUGIN_CONTRACT, PRODUCT_EDIT_PLUGIN_CONTRACT,
  CLOSURE_RECOUNT_PLUGIN_CONTRACT, COUPON_STATUS_PLUGIN_CONTRACT, CLOSURE_STORED_FIGURES_PLUGIN_CONTRACT,
  STOCK_EDIT_PLUGIN_CONTRACT, OWN_PAYMENT_REFUND_PLUGIN_CONTRACT, TERMINAL_PLUGIN_CONTRACT,
  MODIFIED_AFTER_PLUGIN_CONTRACT,
  FIND_PLUGIN_CONTRACT,
  REFUND_CHECKS_PLUGIN_CONTRACT,
  REFUND_QUOTE_PLUGIN_CONTRACT,
  ORDER_EDIT_PLUGIN_CONTRACT,
  VARIANT_EDIT_PLUGIN_CONTRACT,
  COUPON_PAGE_PLUGIN_CONTRACT,
  GUEST_ORDERS_PLUGIN_CONTRACT,
  ORDER_NOTE_PLUGIN_CONTRACT,
  PRODUCT_DETAILS_PLUGIN_CONTRACT,
  RELEASE_APPROVAL_PLUGIN_CONTRACT,
);

/** The store's terminal set-up from /info: its provider and the currencies (lower case) it takes card in. */
export type PluginTerminal = { provider: string; currency: string[] };

/**
 * The one flag for card on the store's reader (ADR 0027), read by the till and by Settings › Card readers alike: the plugin
 * is new enough, /info advertises a Stripe terminal, and it takes the till's currency.
 */
export function terminalOn({ contract, terminal, currency }:
  { contract: number | null; terminal: PluginTerminal | null; currency: string }): boolean {
  return contract !== null && contract >= TERMINAL_PLUGIN_CONTRACT && terminal?.provider === 'stripe'
    && terminal.currency.includes(currency.toLowerCase());
}

/** `unknown`: the read was inconclusive (offline, a timeout, a non-2xx, not an info body) and never latches. */
export type PluginContractStatus = 'ok' | 'too_old' | 'unknown';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** An info body (it has a `contracts` object) is `ok` at or above the minimum, else `too_old` (a plugin from before the field). */
export function pluginContractStatus(body: unknown): PluginContractStatus {
  if (!isRecord(body) || !isRecord(body.contracts)) return 'unknown';
  const contract = body.pluginContract;
  return typeof contract === 'number' && Number.isSafeInteger(contract) && contract >= MIN_PLUGIN_CONTRACT ? 'ok' : 'too_old';
}

/** One read of the store's /info; never throws. */
export async function readPluginContract(session: Pick<Session, 'baseUrl' | 'token'>, fetchImpl = globalThis.fetch,
  timeoutMs = 5000): Promise<PluginContractStatus> {
  const body = await readInfo(session, fetchImpl, timeoutMs);
  return body === undefined ? 'unknown' : pluginContractStatus(body);
}

/**
 * One read of the store's /info, never throws: an info body's `pluginContract` (0 for a plugin from before the field),
 * or null when the read was inconclusive (offline, a timeout, a non-2xx, not an info body).
 */
export async function readPluginContractVersion(session: Pick<Session, 'baseUrl' | 'token'>, fetchImpl = globalThis.fetch,
  timeoutMs = 5000): Promise<number | null> {
  return (await readPluginInfoSummary(session, fetchImpl, timeoutMs)).contract;
}

/** Reads the facts from one /info response. A missing `pluginVersion` or `medusaVersion` means a plugin from before the field. */
export async function readPluginInfoSummary(session: Pick<Session, 'baseUrl' | 'token'>, fetchImpl = globalThis.fetch,
  timeoutMs = 5000): Promise<{ contract: number | null; version: string | null; medusaVersion: string | null }> {
  const body = await readInfo(session, fetchImpl, timeoutMs);
  if (!isRecord(body) || !isRecord(body.contracts)) return { contract: null, version: null, medusaVersion: null };
  return {
    contract: typeof body.pluginContract === 'number' && Number.isSafeInteger(body.pluginContract) ? body.pluginContract : 0,
    version: typeof body.pluginVersion === 'string' ? body.pluginVersion.trim() || null : null,
    medusaVersion: typeof body.medusaVersion === 'string' ? body.medusaVersion.trim() || null : null,
  };
}

/**
 * One read of the store's /info for the terminal flag, never throws: the contract as readPluginContractVersion gives it,
 * and `terminal` (null when absent or malformed; a plugin advertises it only once the store set the terminal up).
 */
export async function readPluginTerminal(session: Pick<Session, 'baseUrl' | 'token'>, fetchImpl = globalThis.fetch,
  timeoutMs = 5000): Promise<{ contract: number | null; terminal: PluginTerminal | null }> {
  const body = await readInfo(session, fetchImpl, timeoutMs);
  if (!isRecord(body) || !isRecord(body.contracts)) return { contract: null, terminal: null };
  const contract = typeof body.pluginContract === 'number' && Number.isSafeInteger(body.pluginContract) ? body.pluginContract : 0;
  const terminal = body.terminal;
  if (!isRecord(terminal) || typeof terminal.provider !== 'string' || !Array.isArray(terminal.currency)) return { contract, terminal: null };
  const currency = terminal.currency.filter((code): code is string => typeof code === 'string').map((code) => code.toLowerCase());
  return { contract, terminal: { provider: terminal.provider, currency } };
}

// The /info body of a 2xx answer, or undefined when the read failed or timed out.
async function readInfo(session: Pick<Session, 'baseUrl' | 'token'>, fetchImpl: typeof fetch, timeoutMs: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const controller = new AbortController();
    const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => { controller.abort(); resolve(undefined); }, timeoutMs); });
    const response = await Promise.race([
      fetchImpl(`${session.baseUrl}/tally/v1/info`, { method: 'GET', headers: authHeaders(session.token), signal: controller.signal }),
      timeout,
    ]);
    if (!response || !response.ok) return undefined;
    return await Promise.race([response.json(), timeout]);
  } catch {
    return undefined;
  } finally { clearTimeout(timer); }
}
