import { beforeEach, describe, expect, it } from 'vitest';
import { handToCashiers, latestCashierSignIn, loadCashierNames, loadCashierSignIns, rememberCashierName, rememberCashierSignIn, reportCashierOptions } from './cashiers';

describe('device cashier names and sign-ins', () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
  const baseUrl = 'https://store.test';
  const email = 'Ann@store.test';
  beforeEach(() => { data.clear(); });

  it('remembers a display name by exact email, separately for each backend', () => {
    rememberCashierName(storage, baseUrl, email, 'Ann Archer');
    rememberCashierName(storage, 'https://other.test', email, 'Annie');
    expect(loadCashierNames(storage, baseUrl)).toEqual({ [email]: 'Ann Archer' });
    expect(loadCashierNames(storage, 'https://other.test')).toEqual({ [email]: 'Annie' });
  });

  it('keeps the newest 50, moving a re-remembered cashier to the newest end', () => {
    for (let index = 0; index < 50; index++) rememberCashierName(storage, baseUrl, `${index}@store.test`, `Cashier ${index}`);
    rememberCashierName(storage, baseUrl, '0@store.test', 'Updated');
    expect(Object.keys(loadCashierNames(storage, baseUrl)).at(-1)).toBe('0@store.test');
    rememberCashierName(storage, baseUrl, email, 'Ann Archer');
    const names = loadCashierNames(storage, baseUrl);
    expect(Object.keys(names)).toHaveLength(50);
    expect(names['0@store.test']).toBe('Updated');
    expect(names['1@store.test']).toBeUndefined();
    expect(names[email]).toBe('Ann Archer');
  });

  it('ignores an empty email or blank name', () => {
    rememberCashierName(storage, baseUrl, '', 'Ann Archer');
    rememberCashierName(storage, baseUrl, email, '  ');
    expect(data.size).toBe(0);
  });

  it('reads an unreadable map as empty and skips non-string entries', () => {
    storage.setItem('medusapos.cashiers.' + baseUrl, 'not JSON');
    expect(loadCashierNames(storage, baseUrl)).toEqual({});
    storage.setItem('medusapos.cashiers.' + baseUrl, JSON.stringify({ [email]: 'Ann Archer', other: 1 }));
    expect(loadCashierNames(storage, baseUrl)).toEqual({ [email]: 'Ann Archer' });
  });

  it('records sign-ins in order, separately per backend', () => {
    const first = new Date(1), second = new Date(2);
    rememberCashierSignIn(storage, baseUrl, email, first);
    rememberCashierSignIn(storage, baseUrl, email, second);
    rememberCashierSignIn(storage, 'https://other.test', 'other', second);
    expect(loadCashierSignIns(storage, baseUrl)).toEqual([
      { email, at: first.toISOString() }, { email, at: second.toISOString() },
    ]);
    expect(loadCashierSignIns(storage, 'https://other.test')).toEqual([{ email: 'other', at: second.toISOString() }]);
  });

  it('returns null when the email has no recorded sign-in', () => {
    expect(latestCashierSignIn([{ email: 'other', at: new Date(1).toISOString() }], email)).toBeNull();
  });

  it('finds the latest matching sign-in regardless of record order', () => {
    const entries = [1, 3, 2].map((time) => ({ email, at: new Date(time).toISOString() }));
    expect(latestCashierSignIn(entries, email)).toBe(new Date(3).toISOString());
  });

  it('ignores a later sign-in by another cashier', () => {
    const own = { email, at: new Date(1).toISOString() };
    expect(latestCashierSignIn([own, { email: 'other', at: new Date(2).toISOString() }], email)).toBe(own.at);
  });

  it('keeps only the newest 200 sign-ins', () => {
    const entries = Array.from({ length: 201 }, (_, index) => {
      const at = new Date(index);
      rememberCashierSignIn(storage, baseUrl, email, at);
      return { email, at: at.toISOString() };
    });
    expect(loadCashierSignIns(storage, baseUrl)).toEqual(entries.slice(1));
  });

  it('ignores a sign-in with an empty email', () => {
    rememberCashierSignIn(storage, baseUrl, '');
    expect(data.size).toBe(0);
  });

  it('reads missing, unreadable or non-array sign-ins as empty and skips malformed entries', () => {
    const key = 'medusapos.cashier-signins.' + baseUrl;
    expect(loadCashierSignIns(storage, baseUrl)).toEqual([]);
    for (const raw of ['not JSON', '{}']) {
      storage.setItem(key, raw);
      expect(loadCashierSignIns(storage, baseUrl)).toEqual([]);
    }
    const valid = { email, at: new Date(1).toISOString() };
    storage.setItem(key, JSON.stringify([null, {}, { ...valid, email: '' }, { ...valid, at: '' },
      { ...valid, email: 1 }, { ...valid, at: 1 }, valid]));
    expect(loadCashierSignIns(storage, baseUrl)).toEqual([valid]);
  });

  it('drops a sign-in with an unparseable date but keeps the next valid sign-in', () => {
    const ben = { email: 'ben@x', at: new Date(1).toISOString() };
    storage.setItem('medusapos.cashier-signins.' + baseUrl, JSON.stringify([
      { email: 'ana@x', at: 'yesterday' }, { email: 'ana@x', at: '2026-12-02T12:00:00+10:00' },
      { email: 'ana@x', at: 'Wed, 02 Dec 2026 12:00:00 GMT' }, { email: 'ana@x', at: '2026-12-02' }, ben,
    ]));
    expect(loadCashierSignIns(storage, baseUrl)).toEqual([ben]);
  });

  it('lists today’s signed-in cashier in Reports despite a stored sign-in with a bad date', () => {
    const ben = { email: 'ben@x', at: new Date(`${today}T12:00:00`).toISOString() };
    storage.setItem('medusapos.cashier-signins.' + baseUrl, JSON.stringify([{ email: 'ana@x', at: 'yesterday' }, ben]));
    expect(reportCashierOptions({ ...input, signIns: loadCashierSignIns(storage, baseUrl) }))
      .toContainEqual({ value: 'ben@x', label: 'ben' });
  });

  it('lists the cashiers in Reports despite a stored sign-in with a time-zone offset', () => {
    const ben = { email: 'ben@x', at: new Date(`${today}T12:00:00`).toISOString() };
    storage.setItem('medusapos.cashier-signins.' + baseUrl, JSON.stringify([{ email: 'ana@x', at: '2026-12-02T12:00:00+10:00' }, ben]));
    expect(reportCashierOptions({ ...input, signIns: loadCashierSignIns(storage, baseUrl) }))
      .toContainEqual({ value: 'ben@x', label: 'ben' });
  });
});

describe('handToCashiers', () => {
  it('orders other cashiers by their latest sign-in and uses a local part without a remembered name', () => {
    const signIns = [
      { email: 'ana@test', at: '2026-12-01T10:00:00.000Z' }, { email: 'ben@test', at: '2026-12-01T11:00:00.000Z' },
      { email: 'admin@test', at: '2026-12-01T12:00:00.000Z' }, { email: 'ana@test', at: '2026-12-01T13:00:00.000Z' },
    ];
    expect(handToCashiers(signIns, { 'ana@test': ' Ana Silva ', 'ben@test': ' ' }, 'admin@test')).toEqual([
      { email: 'ana@test', name: 'Ana Silva' }, { email: 'ben@test', name: 'ben' },
    ]);
  });

  it('lists all nine other cashiers, latest sign-in first', () => {
    const signIns = Array.from({ length: 10 }, (_, index) => ({ email: `${index}@test`, at: new Date(index).toISOString() }));
    expect(handToCashiers(signIns, {}, '9@test').map(({ name }) => name)).toEqual(['8', '7', '6', '5', '4', '3', '2', '1', '0']);
  });
});

const today = '2026-12-02';
const yesterday = '2026-12-01';
const sale = (cashierRef?: string, day = today) => ({ cashierRef, createdAt: new Date(`${day}T12:00:00`).toISOString() });
const input = { sales: [], signIns: [], range: { from: today, to: today }, today,
  session: { email: 'admin@store.test', name: 'Dana Cole' }, selectedId: null, names: {} };

describe('reportCashierOptions', () => {
  it('lists each cashier found in the sales once, valued by the exact cashierRef', () => {
    expect(reportCashierOptions({ ...input, sales: [sale('ben@store.test'), sale('ana@store.test'), sale('ben@store.test')] }))
      .toEqual([
        { value: 'ana@store.test', label: 'ana' }, { value: 'ben@store.test', label: 'ben' },
        { value: 'admin@store.test', label: 'Dana Cole' },
      ]);
  });

  it('lists the signed-in user with no sales, by name or else by their email\'s local part', () => {
    expect(reportCashierOptions(input)).toEqual([{ value: 'admin@store.test', label: 'Dana Cole' }]);
    expect(reportCashierOptions({ ...input, session: { email: 'admin@store.test' } })).toEqual([{ value: 'admin@store.test', label: 'admin' }]);
    expect(reportCashierOptions({ ...input, session: { email: 'admin@store.test', name: '' } })).toEqual([{ value: 'admin@store.test', label: 'admin' }]);
  });

  it('labels the signed-in user by name even when their own sales are listed, and lists them once', () => {
    expect(reportCashierOptions({ ...input, sales: [sale('admin@store.test'), sale('admin@store.test')],
      names: { 'admin@store.test': 'Remembered Admin' } }))
      .toEqual([{ value: 'admin@store.test', label: 'Dana Cole' }]);
  });

  it('keeps the selected cashier when no sale in the range has them', () => {
    expect(reportCashierOptions({ ...input, sales: [sale('ana@store.test'), sale('ben@store.test', yesterday)], selectedId: 'ben@store.test' })).toEqual([
      { value: 'ana@store.test', label: 'ana' }, { value: 'ben@store.test', label: 'ben' },
      { value: 'admin@store.test', label: 'Dana Cole' },
    ]);
    expect(reportCashierOptions({ ...input, sales: [sale('ana@store.test')], selectedId: 'ana@store.test' }).map((option) => option.value))
      .toEqual(['ana@store.test', 'admin@store.test']);
  });

  it('skips sales with an empty or missing cashierRef', () => {
    expect(reportCashierOptions({ ...input, sales: [sale(''), sale(undefined), sale('ana@store.test')], session: { email: 'admin@store.test' } }))
      .toEqual([{ value: 'admin@store.test', label: 'admin' }, { value: 'ana@store.test', label: 'ana' }]);
  });

  it('labels a ref with no @ by itself', () => {
    expect(reportCashierOptions({ ...input, sales: [sale('till-7')] })).toContainEqual({ value: 'till-7', label: 'till-7' });
  });

  it('sorts by label', () => {
    expect(reportCashierOptions({ ...input, sales: [sale('zoe@store.test'), sale('Ben@store.test'), sale('ana@store.test')] })
      .map((option) => option.label)).toEqual(['ana', 'Ben', 'Dana Cole', 'zoe']);
  });

  it('never shows an @ in a label', () => {
    const options = reportCashierOptions({ ...input, sales: [sale('ana@store.test'), sale('ben.ito@shop.example'), sale('till-7'), sale('@odd'), sale('@@')],
      session: { email: 'admin@store.test', name: 'boss@store.test' }, selectedId: 'cat@store.test' });
    expect(options).toHaveLength(7);
    expect(options).toContainEqual({ value: 'admin@store.test', label: 'boss' });
    for (const option of options) expect(option.label).not.toContain('@');
  });

  it('lists only in-range sales and sign-ins in a past period, with their remembered names', () => {
    const priorDay = '2026-11-30';
    const at = new Date(`${yesterday}T12:00:00`).toISOString();
    expect(reportCashierOptions({ ...input, range: { from: yesterday, to: yesterday },
      sales: [sale('ana@store.test', yesterday), sale('ben@store.test', priorDay)],
      signIns: [{ email: 'cy@store.test', at }, { email: 'ana@store.test', at },
        { email: 'dan@store.test', at: new Date(`${priorDay}T12:00:00`).toISOString() }],
      names: { 'ana@store.test': 'Ana Archer', 'cy@store.test': 'Young@store.test' },
    })).toEqual([{ value: 'ana@store.test', label: 'Ana Archer' }, { value: 'cy@store.test', label: 'Young' }]);
  });

  it.each([
    ['the day it was sent again', '2027-01-02', true],
    ['the day the wrong clock gave it', '2027-01-03', false],
  ])('a sale sent again after a clock fix, asked for %s: its cashier is offered only where it counts', (_, day, offered) => {
    const resent = { ...sale('ben@store.test', '2027-01-03'), sendAt: new Date('2027-01-02T12:00:00').toISOString() };
    const values = reportCashierOptions({ ...input, sales: [resent], range: { from: day, to: day }, today: '2027-01-03' }).map(({ value }) => value);
    expect(values.includes('ben@store.test')).toBe(offered);
  });
});
