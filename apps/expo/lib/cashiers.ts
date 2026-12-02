import type { SalesOption } from '@tallyui/components';
import type { PosOrder } from '@tallyui/pos';
import type { Session, SessionStorage } from './session';

const PREFIX = 'medusapos.cashiers.'; // Emails and display names only, never a credential.
const MAX_CASHIERS = 50; // Keep the 50 most recently remembered cashiers per store.

export function loadCashierNames(storage: SessionStorage | null, baseUrl: string): Record<string, string> {
  try {
    const value: unknown = JSON.parse(storage?.getItem(PREFIX + baseUrl) ?? 'null');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch { return {}; }
}

export function rememberCashierName(storage: SessionStorage | null, baseUrl: string, email: string, name: string): void {
  if (!email || !name.trim()) return;
  const others = Object.entries(loadCashierNames(storage, baseUrl)).filter(([key]) => key !== email);
  const next = Object.fromEntries([...others, [email, name.trim()]].slice(-MAX_CASHIERS));
  try { storage?.setItem(PREFIX + baseUrl, JSON.stringify(next)); } catch { /* Orders falls back to the ref. */ }
}

/** An email's local part (the text before the first `@`); a ref with no `@` is its own label. */
const localPart = (ref: string) => ref.split('@').find((part) => part) ?? ref;

/**
 * The Reports cashier menu, built from the till's own sales (no server route): each distinct `cashierRef` the
 * screen holds, the signed-in user, and the selected cashier so a choice survives a date-range change. Values are
 * the `cashierRef` exactly, as `lib/reports.ts` filters on it; labels never show the email's `@` part.
 */
export function reportCashierOptions(
  sales: readonly Pick<PosOrder, 'cashierRef'>[],
  session: Pick<Session, 'email' | 'name'>,
  selectedId: string | null,
): SalesOption[] {
  const options = new Map<string, SalesOption>();
  options.set(session.email, { value: session.email, label: localPart(session.name || session.email) });
  const refs = sales.map((sale) => sale.cashierRef);
  if (selectedId) refs.push(selectedId);
  for (const ref of refs) if (ref && !options.has(ref)) options.set(ref, { value: ref, label: localPart(ref) });
  return [...options.values()].sort((a, b) => a.label.localeCompare(b.label));
}
