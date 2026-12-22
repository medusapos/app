export function formatDate(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function parse(value: string | null | undefined): Date | string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date;
}

/** The printed receipt: the locale's medium date and short time, never "Today" (paper outlives the day). */
export function formatReceiptDate(value: string | null | undefined): string {
  const date = parse(value);
  if (typeof date === 'string') return date;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

/** Refund ages as in v2's orders/view/sections/refunds.tsx and hooks/use-date-format.tsx. */
export function formatRefundAge(value: string | null | undefined, now: Date = new Date()): string {
  const date = parse(value);
  if (typeof date === 'string') return date;
  const diff = now.getTime() - date.getTime();
  if (diff < -60_000 || diff >= 24 * 3_600_000) {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'long' }).format(date);
  }
  if (diff < 60_000) return 'less than a minute ago';
  const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'always' });
  if (diff < 3_600_000) return relative.format(-Math.floor(diff / 60_000), 'minute');
  return `about ${relative.format(-Math.round(diff / 3_600_000), 'hour')}`;
}

/** Product record ages follow v2's useDateFormat. */
export const formatRecordAge = formatRefundAge;

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

function parseRelativeDay(value: string | null | undefined, now: Date): Date | string {
  const date = parse(value);
  if (typeof date === 'string') return date;
  if (sameDay(date, now)) return 'Today';
  // Built from the calendar fields, so a day of 23 or 25 hours (a DST change) is still one day back.
  if (sameDay(date, new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return 'Yesterday';
  return date;
}

/** An order's date in Orders, as v2: `Today · 10:28`, `Yesterday · 10:28`, else the short weekday date and time. */
export function formatOrderDate(value: string | null | undefined, now: Date = new Date()): string {
  const date = parse(value);
  if (typeof date === 'string') return date;
  return `${formatShortDay(value, now)} · ${new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(date)}`;
}

/** The Orders table's day header, as v2: `Today`, `Yesterday` (the previous local calendar day), else the full weekday and date. */
export function formatDayHeader(value: string | null | undefined, now: Date = new Date()): string {
  const day = parseRelativeDay(value, now);
  return typeof day === 'string' ? day : new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' }).format(day);
}

/** The short day label from v2's Customers table, with no time and no year. */
export function formatShortDay(value: string | null | undefined, now: Date = new Date()): string {
  const day = parseRelativeDay(value, now);
  return typeof day === 'string' ? day : new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' }).format(day);
}

export function formatDayYear(value: string | null | undefined): string {
  const date = parse(value);
  if (typeof date === 'string') return date;
  return new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' }).format(date);
}
