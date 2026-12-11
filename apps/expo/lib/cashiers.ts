import type { SalesOption } from '@tallyui/components';
import { inRange, type DayRange, type PosOrder } from '@tallyui/pos';
import type { Session, SessionStorage } from './session';

const PREFIX = 'medusapos.cashiers.'; // Emails and display names only, never a credential.
const MAX_CASHIERS = 50; // Keep the 50 most recently remembered cashiers per store.
const SIGN_INS = 'medusapos.cashier-signins.';
const MAX_SIGN_INS = 200; // Keep the newest 200 sign-ins per store.
const MAX_HAND_TO = 8; // v2 lists this device's accounts; eight keeps the sheet short.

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

// rememberCashierSignIn writes only toISOString(), and TallyUI's inRange throws on anything it cannot parse as UTC.
function isIsoInstant(at: unknown): at is string {
  if (typeof at !== 'string') return false;
  const date = new Date(at);
  return !Number.isNaN(date.getTime()) && date.toISOString() === at;
}

export function loadCashierSignIns(storage: SessionStorage | null, baseUrl: string): { email: string; at: string }[] {
  try {
    const value: unknown = JSON.parse(storage?.getItem(SIGN_INS + baseUrl) ?? 'null');
    return Array.isArray(value) ? value.filter((entry) => typeof entry?.email === 'string' && entry.email &&
      isIsoInstant(entry.at)) : [];
  } catch { return []; }
}

export function latestCashierSignIn(signIns: readonly { email: string; at: string }[], email: string): string | null {
  return signIns.reduce<string | null>((latest, entry) =>
    entry.email === email && (latest === null || entry.at > latest) ? entry.at : latest, null);
}

export function rememberCashierSignIn(storage: SessionStorage | null, baseUrl: string, email: string, at: Date = new Date()): void {
  if (!email) return;
  const next = [...loadCashierSignIns(storage, baseUrl), { email, at: at.toISOString() }].slice(-MAX_SIGN_INS);
  try { storage?.setItem(SIGN_INS + baseUrl, JSON.stringify(next)); } catch { return; }
}

/** An email's local part (the text before the first `@`); a ref with no `@` is its own label. */
const localPart = (ref: string) => ref.split('@').find((part) => part) ?? '';

export function handToCashiers(signIns: readonly { email: string; at: string }[], names: Record<string, string>, currentEmail: string): { email: string; name: string }[] {
  const emails = new Set([...signIns].sort((first, second) => second.at.localeCompare(first.at)).map(({ email }) => email));
  emails.delete(currentEmail);
  return [...emails].slice(0, MAX_HAND_TO).map((email) => {
    const name = names[email];
    return { email, name: localPart(typeof name === 'string' && name.trim() ? name.trim() : email) };
  });
}

export function reportCashierOptions(input: {
  sales: readonly Pick<PosOrder, 'cashierRef' | 'createdAt'>[];
  signIns: readonly { email: string; at: string }[];
  range: DayRange;
  today: string;
  session: Pick<Session, 'email' | 'name'>;
  selectedId: string | null;
  names: Record<string, string>;
}): SalesOption[] {
  const { sales, signIns, range, today, session, selectedId, names } = input;
  const refs = new Set<string>();
  for (const sale of sales) if (sale.cashierRef && inRange(sale.createdAt, range, 'device')) refs.add(sale.cashierRef);
  for (const { email, at } of signIns) if (inRange(at, range, 'device')) refs.add(email);
  if (range.from <= today && today <= range.to) refs.add(session.email);
  if (selectedId !== null) refs.add(selectedId);
  return [...refs].map((value) => {
    const name = names[value];
    const raw = value === session.email && session.name ? session.name : typeof name === 'string' && name.trim() ? name : value;
    return { value, label: localPart(raw) };
  }).sort((a, b) => a.label.localeCompare(b.label));
}
