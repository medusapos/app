import { describe, expect, it } from 'vitest';
import { formatDate, formatDayHeader, formatDayYear, formatOrderDate, formatReceiptDate, formatRecordAge, formatRefundAge, formatShortDay } from './format-date';

describe('formatDate', () => {
  it('formats a valid date in the local locale', () => {
    const value = '2026-09-24T12:30:00Z';
    expect(formatDate(value)).toBe(new Date(value).toLocaleString());
  });
  it('preserves an invalid value', () => {
    expect(formatDate('corrupt date')).toBe('corrupt date');
  });
  it.each([undefined, null, ''])('returns an empty string for %s', (value) => {
    expect(formatDate(value)).toBe('');
  });
});

describe('formatRefundAge', () => {
  const now = new Date(2026, 11, 21, 12);

  it.each([
    [20, 'less than a minute ago'],
    [-30, 'less than a minute ago'],
    [-60, 'less than a minute ago'],
    [60, '1 minute ago'],
    [59 * 60 + 59, '59 minutes ago'],
    [60 * 60, 'about 1 hour ago'],
    [89 * 60, 'about 1 hour ago'],
    [90 * 60, 'about 2 hours ago'],
    [23 * 3600 + 20 * 60, 'about 23 hours ago'],
  ] as const)('formats an age of %i seconds as %s', (seconds, expected) => {
    const stamp = new Date(now.getTime() - seconds * 1000);
    expect(formatRefundAge(stamp.toISOString(), now)).toBe(expected);
  });

  it.each([24 * 3600, 3 * 24 * 3600, -61])('shows only the long date at an age of %i seconds', (seconds) => {
    const stamp = new Date(now.getTime() - seconds * 1000);
    const result = formatRefundAge(stamp.toISOString(), now);
    expect(result).toBe(new Intl.DateTimeFormat(undefined, { dateStyle: 'long' }).format(stamp));
    expect(result).not.toContain(':');
  });

  it('preserves invalid input and reads empty for a missing stamp', () => {
    expect(formatRefundAge('', now)).toBe('');
    expect(formatRefundAge(null, now)).toBe('');
    expect(formatRefundAge(undefined, now)).toBe('');
    expect(formatRefundAge('not a date', now)).toBe('not a date');
  });
});

describe('formatRecordAge', () => {
  const now = new Date(2026, 11, 21, 12);

  it('shows recent ages in minutes or approximate hours', () => {
    const minutes = new Date(now.getTime() - 5 * 60_000);
    const hours = new Date(now.getTime() - 8 * 3_600_000);
    expect(formatRecordAge(minutes.toISOString(), now)).toBe('5 minutes ago');
    expect(formatRecordAge(hours.toISOString(), now)).toMatch(/^about .*hour/);
  });

  it('shows the long date with the year for older records', () => {
    const stamp = new Date(2025, 11, 21, 12);
    expect(formatRecordAge(stamp.toISOString(), now)).toBe(new Intl.DateTimeFormat(undefined, { dateStyle: 'long' }).format(stamp));
  });
});

const time = (date: Date) => new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(date);
const day = (date: Date) => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(date);

describe('formatReceiptDate', () => {
  it('reads the medium date and short time, never Today', () => {
    const date = new Date();
    const text = formatReceiptDate(date.toISOString());
    expect(text).toBe(new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date));
    expect(text).not.toContain('Today');
  });
  it.each([undefined, null, ''])('returns an empty string for %s', (value) => {
    expect(formatReceiptDate(value)).toBe('');
  });
  it('preserves an invalid value', () => {
    expect(formatReceiptDate('corrupt date')).toBe('corrupt date');
  });
});

describe('formatShortDay', () => {
  const now = new Date(2026, 10, 25, 0, 1);

  it.each([now, new Date(2026, 10, 24, 12), new Date(2026, 10, 24, 23, 59), new Date(2026, 10, 23), new Date(2025, 10, 25)])('formatOrderDate for %s', (date) => {
    expect(formatOrderDate(date.toISOString(), now)).toBe(`${formatShortDay(date.toISOString(), now)} · ${time(date)}`);
  });
  it('reads Today just after midnight when seen late the same local day', () => {
    expect(formatShortDay(now.toISOString(), new Date(2026, 10, 25, 23, 59))).toBe('Today');
  });
  it('reads Yesterday at 00:01 for a customer created at 23:59 the previous day', () => {
    expect(formatShortDay(new Date(2026, 10, 24, 23, 59).toISOString(), now)).toBe('Yesterday');
  });
  it.each([new Date(2026, 10, 23), new Date(2025, 10, 25)])('reads the locale short day without a year for %s', (date) => {
    const text = formatShortDay(date.toISOString(), now);
    expect(text).toBe(new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' }).format(date));
    expect(text).not.toMatch(/Today|Yesterday/);
    expect(text).not.toContain(String(date.getFullYear()));
  });
  it.each([undefined, null, ''])('returns an empty string for %s', (value) => {
    expect(formatShortDay(value, now)).toBe('');
    expect(formatOrderDate(value, now)).toBe('');
  });
  it('preserves an invalid value', () => {
    expect(formatShortDay('corrupt date', now)).toBe('corrupt date');
    expect(formatOrderDate('corrupt date', now)).toBe('corrupt date');
  });
});

describe('formatDayYear', () => {
  it('shows the current date with its year instead of Today', () => {
    const date = new Date();
    const text = formatDayYear(date.toISOString());
    expect(text).toBe(new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' }).format(date));
    expect(text).not.toBe('Today');
  });
  it('reads empty for a missing date and preserves an invalid value', () => {
    expect(formatDayYear(null)).toBe('');
    expect(formatDayYear('corrupt date')).toBe('corrupt date');
  });
});

describe('formatDayHeader', () => {
  const day = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' }).format;
  it('reads Today for any time of the local day', () => {
    const now = new Date(2026, 10, 25, 15, 0);
    expect(formatDayHeader(new Date(2026, 10, 25, 0, 0).toISOString(), now)).toBe('Today');
    expect(formatDayHeader(new Date(2026, 10, 25, 23, 59).toISOString(), now)).toBe('Today');
  });
  it('reads Yesterday for the previous local calendar day, at both its ends', () => {
    const now = new Date(2026, 10, 25, 0, 1);
    expect(formatDayHeader(new Date(2026, 10, 24, 23, 59).toISOString(), now)).toBe('Yesterday');
    expect(formatDayHeader(new Date(2026, 10, 24, 0, 0).toISOString(), now)).toBe('Yesterday');
  });
  it('reads the full weekday and date two days back', () => {
    const order = new Date(2026, 10, 23, 23, 59);
    expect(formatDayHeader(order.toISOString(), new Date(2026, 10, 25, 0, 1))).toBe(day(order));
  });
  it('reads Yesterday across a month and a year end', () => {
    expect(formatDayHeader(new Date(2026, 9, 31, 12, 0).toISOString(), new Date(2026, 10, 1, 9, 0))).toBe('Yesterday');
    expect(formatDayHeader(new Date(2025, 11, 31, 22, 0).toISOString(), new Date(2026, 0, 1, 1, 0))).toBe('Yesterday');
    expect(formatDayHeader(new Date(2026, 1, 28, 12, 0).toISOString(), new Date(2026, 2, 1, 9, 0))).toBe('Yesterday');
  });
  it('reads Yesterday on the morning after a DST change (the local calendar, not 24 hours)', () => {
    // Whatever the test machine's zone, each pair is one calendar day apart; in a DST zone one of them is 23 or 25 hours.
    for (const [then, now] of [[new Date(2026, 2, 28, 23, 30), new Date(2026, 2, 29, 23, 0)],
      [new Date(2026, 9, 24, 23, 30), new Date(2026, 9, 25, 0, 30)], [new Date(2026, 2, 29, 0, 30), new Date(2026, 2, 30, 0, 10)]]) {
      expect(formatDayHeader(then.toISOString(), now)).toBe('Yesterday');
    }
  });
  it('does not read Today or Yesterday for the same days a year earlier', () => {
    const now = new Date(2026, 10, 25, 15, 0);
    for (const order of [new Date(2025, 10, 25, 9, 0), new Date(2025, 10, 24, 9, 0)]) {
      expect(formatDayHeader(order.toISOString(), now)).toBe(day(order));
    }
  });
  it('reads a future day as its date', () => {
    const order = new Date(2026, 10, 26, 9, 0);
    expect(formatDayHeader(order.toISOString(), new Date(2026, 10, 25, 15, 0))).toBe(day(order));
  });
  it('preserves an invalid value and reads empty for none', () => {
    expect(formatDayHeader('corrupt date')).toBe('corrupt date');
    expect(formatDayHeader(undefined)).toBe('');
    expect(formatDayHeader('')).toBe('');
  });
});
