// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { formatClosureDate, type Closure } from '@tallyui/pos';
import { EarlierClosures } from '../components/earlier-closures';
import { closureContext } from '../components/register-close';
import { localDay } from '../lib/reports';
import { NO_POS_ACCESS_MESSAGE } from '../lib/session';

type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element) {
  const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!;
  const host = (node as unknown as Record<string, Fiber>)[key];
  for (let fiber = host.return; fiber && typeof fiber.type !== 'string'; fiber = fiber.return) {
    if (fiber.memoizedProps?.className) return fiber.memoizedProps.className.split(/\s+/);
  }
  return [];
}

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
// jsdom leaves the window width at 0, a phone; a row's Recount button needs a wide window.
vi.mock('react-native', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-native')>(),
  useWindowDimensions: () => ({ width: 1024, height: 768, scale: 1, fontScale: 1 }),
}));

const session = { baseUrl: 'https://shop.test', email: 'a@b.c', token: 't0k' };
const ctx = closureContext('EUR', { name: 'Test shop' });
const first = { closureId: 'c12', number: 12, businessDay: '2026-11-09',
  openedAt: '2026-11-09T09:00:00Z', closedAt: '2026-11-09T18:00:00Z', periodSalesTotalMinor: 4500,
  closedBy: 'user-1', counted: { cash: 4400 }, tillExpected: { cash: 4500 } };
const second = { closureId: 'c11', number: 11, openedAt: '2026-11-08T09:00:00Z',
  closedAt: '2026-11-08T18:00:00Z', periodSalesTotalMinor: 2000 };
const third = { ...second, closureId: 'c10', number: 10 };
const fetchImpl = vi.fn<typeof fetch>();
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const mount = (onMore?: (more: boolean) => void) => render(<EarlierClosures session={session} registerId="reg/1" today="2026-11-10" ctx={ctx}
  registerName="Register 1" cashierNames={{ 'user-1': 'Ana' }} onMore={onMore} />);
const rowIds = () => screen.getAllByTestId(/^earlier-closure-[^-]+$/).map((row) => row.getAttribute('data-testid'));

beforeEach(() => { fetchImpl.mockReset(); vi.stubGlobal('fetch', fetchImpl); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('skips history offline, loads from the start online, and keeps loaded rows offline', async () => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [first], more: true }));
  const onMore = vi.fn();
  const props = { session, registerId: 'reg/1', today: '2026-11-10', ctx, registerName: 'Till', cashierNames: {}, onMore };
  const view = render(<EarlierClosures {...props} online={false} />);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(screen.getByTestId('earlier-closures-offline').textContent).toBe('Unavailable offline');
  for (const id of ['retry', 'error', 'loading', 'empty', 'more']) expect(screen.queryByTestId(`earlier-closures-${id}`)).toBeNull();
  view.rerender(<EarlierClosures {...props} online />);
  await screen.findByTestId('earlier-closure-c12');
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(String(fetchImpl.mock.calls[0][0])).not.toContain('before=');
  expect(screen.queryByTestId('earlier-closures-offline')).toBeNull();
  expect(screen.getByTestId('earlier-closures-more')).toBeTruthy();
  expect(onMore).toHaveBeenLastCalledWith(true);
  view.rerender(<EarlierClosures {...props} online={false} />);
  expect(onMore).toHaveBeenLastCalledWith(false);
  expect(screen.getByTestId('earlier-closure-c12')).toBeTruthy();
  expect(screen.getByTestId('earlier-closures-offline').textContent).toBe('Unavailable offline');
  expect(screen.queryByTestId('earlier-closures-more')).toBeNull();
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it.each([
  { registerId: 'reg/2' }, { from: '2026-11-02' }, { to: '2026-11-08' }, { cashierId: 'user-1' },
])('offline history and totals follow the loaded selection when changing %o and back', async (change) => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [first], more: true }));
  const onRows = vi.fn(), onCount = vi.fn(), onCashiers = vi.fn();
  const props = { session, registerId: 'reg/1', today: '2026-11-10', ctx, registerName: 'Till', cashierNames: {},
    from: '2026-11-01', to: '2026-11-09', onRows, onCount, onCashiers };
  const { rerender } = render(<EarlierClosures {...props} />);
  await screen.findByTestId('earlier-closure-c12');
  await waitFor(() => expect(onCashiers).toHaveBeenLastCalledWith(['user-1']));
  onCashiers.mockClear();
  for (const changed of [false, true, false]) {
    const selection = changed ? { ...props, ...change } : props;
    rerender(<EarlierClosures {...selection} online={false} />);
    expect(screen.queryAllByTestId(/^earlier-closure-[^-]+$/)).toHaveLength(changed ? 0 : 1);
    if (!changed) expect(screen.getByTestId('earlier-closure-c12')).toBeTruthy();
    expect(onRows).toHaveBeenLastCalledWith(changed ? [] : [first]);
    expect(onCount).toHaveBeenLastCalledWith(changed ? 0 : 1);
    expect(screen.getByTestId('earlier-closures-offline').textContent).toBe('Unavailable offline');
    for (const id of ['retry', 'more', 'error']) expect(screen.queryByTestId(`earlier-closures-${id}`)).toBeNull();
    if (changed) {
      expect(onCashiers).not.toHaveBeenCalled();
      onRows.mockClear();
      onCount.mockClear();
      rerender(<EarlierClosures {...selection} online={false} />);
      expect(onRows).not.toHaveBeenCalled();
      expect(onCount).not.toHaveBeenCalled();
    }
  }
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it('shows the offline line even when quiet and does not fetch the cashier list', () => {
  render(<EarlierClosures session={session} registerId="reg/1" today="2026-11-10" ctx={ctx} registerName="Till" cashierNames={{}}
    online={false} quietWhenEmpty cashierId="user-1" onCashiers={vi.fn()} />);
  expect(screen.getByTestId('earlier-closures-offline').textContent).toBe('Unavailable offline');
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('reports counts for hidden rows and shows the larger of the list and panel counts', async () => {
  const closures = [{ ...first, correctionsCount: 1 }, { ...second, correctionsCount: 0 }, third,
    { ...first, closureId: 'hidden', correctionsCount: 2 }];
  fetchImpl.mockResolvedValueOnce(response({ closures, more: false }));
  const onCorrections = vi.fn();
  const props = { session, registerId: 'reg/1', today: '2026-11-10', ctx, registerName: 'Till', cashierNames: {}, hideIds: ['hidden'], onCorrections };
  const view = render(<EarlierClosures {...props} />);
  await screen.findByTestId('earlier-closure-c12-corrected');
  await waitFor(() => expect(onCorrections).toHaveBeenLastCalledWith({ c12: 1, c11: 0, hidden: 2 }, {}));
  for (const id of ['c11', 'c10']) expect(screen.queryByTestId(`earlier-closure-${id}-corrected`)).toBeNull();
  view.rerender(<EarlierClosures {...props} correctionCounts={{ c12: 0, c11: 1 }} />);
  for (const id of ['c12', 'c11']) expect(screen.getByTestId(`earlier-closure-${id}-corrected`).textContent).toBe('Corrected');
});

it('reports the corrections of hidden rows too and shows the longer of the list and panel corrections', async () => {
  const wire = (id: number, cash: number) => ({ id, correctionId: `k${id}`, type: 'recount', createdAt: `2026-11-09T19:0${id}:00.000Z`,
    actor: { id: 'user-1', name: 'Ana' }, approver: null, reason: 'Again', figures: { counted: { cash } } });
  const parsed = (id: number, cash: number) => ({ id, type: 'recount' as const, created_at: `2026-11-09T19:0${id}:00.000Z`,
    actor: { id: 'user-1', name: 'Ana' }, approver: null, reason: 'Again', figures: { counted: { cash } } });
  fetchImpl.mockResolvedValueOnce(response({ closures: [{ ...first, correctionsCount: 1, corrections: [wire(1, 4450)] }, second,
    { ...first, closureId: 'hidden', correctionsCount: 1, corrections: [wire(1, 4300)] }], more: false }));
  const onCorrections = vi.fn();
  const props = { session, registerId: 'reg/1', today: '2026-11-10', ctx, registerName: 'Till', cashierNames: {}, hideIds: ['hidden'], onCorrections };
  const view = render(<EarlierClosures {...props} />);
  await screen.findByTestId('earlier-closure-c12-corrected');
  const figures = () => ['counted', 'variance'].map((cell) => screen.getByTestId(`earlier-closure-c12-${cell}`).textContent);
  expect(figures()).toEqual([ctx.formatMoney('44.50'), `−${ctx.formatMoney('0.50')}`]);
  await waitFor(() => expect(onCorrections).toHaveBeenLastCalledWith({ c12: 1, hidden: 1 }, { c12: [parsed(1, 4450)], hidden: [parsed(1, 4300)] }));
  view.rerender(<EarlierClosures {...props} corrections={{ c12: [parsed(1, 4450), parsed(2, 4500)] }} />);
  expect(figures()).toEqual([ctx.formatMoney('45.00'), ctx.formatMoney('0.00')]);
  view.rerender(<EarlierClosures {...props} corrections={{ c12: [] }} />);
  expect(figures()).toEqual([ctx.formatMoney('44.50'), `−${ctx.formatMoney('0.50')}`]);
});

it('T1: recounts any fetched store id without opening the closure', async () => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [first, second], more: false }));
  const onRecount = vi.fn(), onOpen = vi.fn();
  render(<EarlierClosures session={session} registerId="reg/1" today="2026-11-10" ctx={ctx}
    registerName="Register 1" cashierNames={{}} onRecount={onRecount} onOpen={onOpen} />);
  for (const entry of [first, second]) {
    fireEvent.click(await screen.findByTestId(`earlier-closure-${entry.closureId}-recount`));
    expect(onRecount).toHaveBeenLastCalledWith(entry.closureId, expect.objectContaining({ closureId: entry.closureId }));
  }
  expect(onOpen).not.toHaveBeenCalled();
});

it('T2: without the action no earlier row offers recount', async () => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [first], more: false }));
  mount();
  await screen.findByTestId('earlier-closure-c12');
  expect(screen.queryAllByTestId(/-recount$/)).toHaveLength(0);
});

it('lists earlier closures newest first and leaves out today', async () => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [first, second], more: false }));
  mount();
  const row = within(await screen.findByTestId('earlier-closure-c12'));
  expect(rowIds()).toEqual(['earlier-closure-c12', 'earlier-closure-c11']);
  const time = (value: string) => formatClosureDate(value, { timezone: ctx.timezone, locale: ctx.locale }).time;
  expect(row.getByTestId('earlier-closure-c12-title').textContent).toBe('Closure 12 · Register 1');
  expect(row.getByTestId('earlier-closure-c12-detail').textContent).toBe(`${time(first.openedAt)} → ${time(first.closedAt)} · Ana`);
  expect(row.getByTestId('earlier-closure-c12-cashier').textContent).toBe('Ana');
  expect(row.getByTestId('earlier-closure-c12-counted').textContent).toBe(ctx.formatMoney('44.00'));
  expect(row.getByTestId('earlier-closure-c12-variance').textContent).toBe(`−${ctx.formatMoney('1.00')}`);
  expect(screen.getByTestId('earlier-closure-c11-counted').textContent).toBe('—');
  expect(screen.getByTestId('earlier-closure-c11-variance').textContent).toBe('—');
  expect(screen.getByTestId('earlier-closure-c11-cashier').textContent).toBe('—');
  expect(fetchImpl.mock.calls[0][0]).toContain('to=2026-11-09');
  expect(screen.queryByTestId('earlier-closures-more')).toBeNull();
});

it('Load more appends the next page before the last number', async () => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [first, second], more: true }))
    .mockResolvedValueOnce(response({ closures: [third], more: false }));
  const onMore = vi.fn();
  mount(onMore);
  const more = await screen.findByTestId('earlier-closures-more');
  expect(onMore).toHaveBeenLastCalledWith(true);
  fireEvent.click(more);
  await screen.findByTestId('earlier-closure-c10');
  expect(onMore).toHaveBeenLastCalledWith(false);
  expect(rowIds()).toEqual(['earlier-closure-c12', 'earlier-closure-c11', 'earlier-closure-c10']);
  expect(fetchImpl.mock.calls[1][0]).toContain('before=11');
  expect(screen.queryByTestId('earlier-closures-more')).toBeNull();
});

it('says nothing more is waiting while the first page of a new choice loads', async () => {
  const onMore = vi.fn();
  const props = { session, registerId: 'reg/1', today: '2026-11-10', ctx, registerName: 'Till', cashierNames: {}, onMore };
  fetchImpl.mockResolvedValueOnce(response({ closures: [first], more: true })).mockReturnValueOnce(new Promise<Response>(() => {}));
  const view = render(<EarlierClosures {...props} />);
  await screen.findByTestId('earlier-closures-more');
  expect(onMore).toHaveBeenLastCalledWith(true);
  view.rerender(<EarlierClosures {...props} registerId="reg/2" />);
  expect(onMore).toHaveBeenLastCalledWith(false);
});

it('shows an empty state', async () => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [], more: false }));
  mount();
  expect((await screen.findByTestId('earlier-closures-empty')).textContent).toBe('No earlier closures');
});

it('hideIds leaves those rows out of the table and onRows but Load more pages from the last fetched row', async () => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [first, second], more: true }))
    .mockResolvedValueOnce(response({ closures: [third], more: false }));
  const onRows = vi.fn(), onCount = vi.fn();
  render(<EarlierClosures session={session} registerId="reg/1" today="2026-11-10" ctx={ctx} registerName="Register 1"
    cashierNames={{}} hideIds={[second.closureId]} onRows={onRows} onCount={onCount} />);
  await screen.findByTestId('earlier-closure-c12');
  expect(rowIds()).toEqual(['earlier-closure-c12']);
  // onRows and onCount come from an effect that can run after the row renders (as onCashiers does, #492).
  await vi.waitFor(() => expect(onRows).toHaveBeenLastCalledWith([first]));
  await waitFor(() => expect(onCount).toHaveBeenLastCalledWith(1));
  fireEvent.click(screen.getByTestId('earlier-closures-more'));
  await screen.findByTestId('earlier-closure-c10');
  expect(fetchImpl.mock.calls[1][0]).toContain(`before=${second.number}`);
});

it('quietWhenEmpty renders nothing for an empty list but still shows an error', async () => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [], more: false })).mockResolvedValueOnce(response({}, 500));
  const quiet = <EarlierClosures session={session} registerId="reg/1" today="2026-11-10" ctx={ctx}
    registerName="Register 1" cashierNames={{}} quietWhenEmpty />;
  await act(async () => { render(quiet); });
  for (const id of ['heading', 'empty', 'loading']) expect(screen.queryByTestId(`earlier-closures-${id}`)).toBeNull();
  cleanup();
  render(quiet);
  expect((await screen.findByTestId('earlier-closures-error')).textContent).toBe('Could not load closures');
  expect(screen.getByTestId('earlier-closures-retry').textContent).toBe('Retry');
});

it('a failed load says why and Retry loads again', async () => {
  fetchImpl.mockResolvedValueOnce(response({}, 401))
    .mockResolvedValueOnce(response({ closures: [first], more: false }));
  mount();
  expect((await screen.findByTestId('earlier-closures-error')).textContent).toBe('Please sign in again.');
  expect(screen.queryAllByTestId(/^earlier-closure-[^-]+$/)).toHaveLength(0);
  fireEvent.click(screen.getByTestId('earlier-closures-retry'));
  await screen.findByTestId('earlier-closure-c12');
  expect(screen.queryByTestId('earlier-closures-error')).toBeNull();
});

it.each(['first', 'further'])('a 403 on the %s page leaves only the denial and any loaded rows', async (page) => {
  if (page === 'further') fetchImpl.mockResolvedValueOnce(response({ closures: [first], more: true }));
  fetchImpl.mockResolvedValueOnce(response({}, 403));
  const onMore = vi.fn();
  mount(onMore);
  if (page === 'further') fireEvent.click(await screen.findByTestId('earlier-closures-more'));
  expect((await screen.findByTestId('earlier-closures-error')).textContent).toBe(NO_POS_ACCESS_MESSAGE);
  expect(onMore).toHaveBeenLastCalledWith(false);
  if (page === 'further') expect(rowIds()).toEqual(['earlier-closure-c12']);
  else expect(screen.queryAllByTestId(/^earlier-closure-[^-]+$/)).toHaveLength(0);
  for (const id of ['retry', 'more', 'offline', 'empty']) expect(screen.queryByTestId(`earlier-closures-${id}`)).toBeNull();
});

it.each([true, false])('a failed Load more keeps the rows shown and Retry succeeds with more=%s', async (hasMore) => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [first], more: true }))
    .mockResolvedValueOnce(response({}, 500))
    .mockResolvedValueOnce(response({ closures: [second], more: hasMore }));
  mount();
  const more = await screen.findByTestId('earlier-closures-more');
  const moreClasses = classes(more);
  fireEvent.click(more);
  expect((await screen.findByTestId('earlier-closures-error')).textContent).toBe('Could not load closures');
  const retryClasses = classes(screen.getByTestId('earlier-closures-retry'));
  expect(screen.getByTestId('earlier-closures-retry').textContent).toBe('Retry');
  expect(screen.queryByTestId('earlier-closures-more')).toBeNull();
  expect(retryClasses).toEqual(expect.arrayContaining(['border', 'border-border', 'rounded-md', 'min-h-11']));
  expect(retryClasses).toEqual(moreClasses);
  expect(screen.getByTestId('earlier-closure-c12')).toBeTruthy();

  fireEvent.click(screen.getByTestId('earlier-closures-retry'));
  await screen.findByTestId('earlier-closure-c11');
  expect(rowIds()).toEqual(['earlier-closure-c12', 'earlier-closure-c11']);
  expect(fetchedUrls().slice(1).map((url) => new URL(url).searchParams.get('before'))).toEqual(['12', '12']);
  expect(screen.queryByTestId('earlier-closures-error')).toBeNull();
  expect(screen.queryByTestId('earlier-closures-retry')).toBeNull();
  if (hasMore) expect(screen.getByTestId('earlier-closures-more').textContent).toBe('Load more');
  else expect(screen.queryByTestId('earlier-closures-more')).toBeNull();
});

const mountOpenable = (onOpen: (opened: { closure: Closure; frozen: boolean }) => void, localClosures?: Closure[]) =>
  render(<EarlierClosures session={session} registerId="reg/1" today="2026-11-10" ctx={ctx}
    registerName="Register 1" cashierNames={{ 'user-1': 'Ana' }} onOpen={onOpen} localClosures={localClosures} />);

it('groups rows by day under a header with the day\'s totals', async () => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [first, second], more: false }));
  mount();
  expect((await screen.findByTestId('earlier-closures-table-day-2026-11-09-label')).textContent).toBe('Yesterday');
  expect(screen.getByTestId('earlier-closures-table-day-2026-11-09-total').textContent)
    .toBe(`${ctx.formatMoney('44.00')} counted · ${ctx.formatMoney('1.00')} short`);
  expect(screen.getByTestId(`earlier-closures-table-day-${localDay(new Date(second.closedAt))}`)).toBeTruthy();
});

it('a row with store figures opens a closure built from them', async () => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [first, second], more: false }));
  const onOpen = vi.fn();
  mountOpenable(onOpen);
  fireEvent.click(await screen.findByTestId('earlier-closure-c12-open'));
  expect(onOpen).toHaveBeenCalledOnce();
  expect(onOpen.mock.calls[0][0]).toMatchObject({ frozen: false,
    closure: { number: 12, counted: { cash: 4400 }, expected: { cash: 4500 }, variance: { cash: -100 } } });
  expect(screen.getByTestId('earlier-closure-c11')).toBeTruthy();
  expect(screen.queryByTestId('earlier-closure-c11-open')).toBeNull();
});

const own: Closure = {
  id: 'local-12', session_id: 's', register_id: 'reg/1', business_day: '2026-11-09', number: 12,
  opened_at: first.openedAt, closed_at: first.closedAt, till_expected: { cash: 4500 }, expected: { cash: 4500 },
  counted: { cash: 4400 }, variance: { cash: -100 }, period_sales_total_minor: 4500, period_refunds_total_minor: 0,
  perpetual_sales_total_minor: 4500, perpetual_refunds_total_minor: 0, unsynced_count: 0, unsynced_total_minor: 0,
  software_version: 'test', breakdowns: {}, order_ids: [], movement_ids: [], server_closure_id: 'c12', print_count: 0,
};

it('opens every store row, passing a local closure only for the row the device holds', async () => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [first, second], more: false }));
  const onOpenStore = vi.fn(), onOpen = vi.fn();
  render(<EarlierClosures session={session} registerId="reg/1" today="2026-11-10" ctx={ctx}
    registerName="Register 1" cashierNames={{}} localClosures={[own]} onOpenStore={onOpenStore} onOpen={onOpen} />);
  fireEvent.click(await screen.findByTestId('earlier-closure-c11-open'));
  fireEvent.click(screen.getByTestId('earlier-closure-c12-open'));
  expect(onOpenStore.mock.calls).toEqual([['c11', second, null], ['c12', first, own]]);
  expect(onOpen).not.toHaveBeenCalled();
});

it('a row the device closed opens the device\'s own closure', async () => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [first], more: false }));
  const onOpen = vi.fn();
  mountOpenable(onOpen, [own]);
  fireEvent.click(await screen.findByTestId('earlier-closure-c12-open'));
  expect(onOpen).toHaveBeenCalledOnce();
  expect(onOpen).toHaveBeenCalledWith({ closure: own, frozen: true });
});

it('from and to reach the query', async () => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [], more: false }));
  render(<EarlierClosures session={session} registerId="reg/1" today="2026-11-10" ctx={ctx}
    registerName="Register 1" cashierNames={{}} from="2026-11-01" to="2026-11-05" />);
  await screen.findByTestId('earlier-closures-empty');
  expect(fetchImpl.mock.calls[0][0]).toContain('from=2026-11-01');
  expect(fetchImpl.mock.calls[0][0]).toContain('to=2026-11-05');
});

const byUrl = (unfiltered: unknown, narrowed: unknown) => fetchImpl.mockImplementation(async (url) =>
  response(String(url).includes('cashier=') ? narrowed : unfiltered));
const fetchedUrls = () => fetchImpl.mock.calls.map(([url]) => String(url));
const otherCashier = { ...second, closedBy: 'user-2' };
const mountCashier = (cashierId: string | null, onCashiers: (ids: string[]) => void) =>
  <EarlierClosures session={session} registerId="reg/1" today="2026-11-10" ctx={ctx}
    registerName="Register 1" cashierNames={{ 'user-1': 'Ana' }} cashierId={cashierId} onCashiers={onCashiers} />;

it('a cashier asks the store for that cashier\'s rows and onCashiers gets the unfiltered page\'s cashiers', async () => {
  byUrl({ closures: [first, otherCashier], more: false }, { closures: [first], more: false });
  const onCashiers = vi.fn();
  render(mountCashier('user-1', onCashiers));
  await screen.findByTestId('earlier-closure-c12');
  expect(rowIds()).toEqual(['earlier-closure-c12']);
  await vi.waitFor(() => expect(onCashiers).toHaveBeenLastCalledWith(['user-1', 'user-2']));
  expect(fetchedUrls().filter((url) => url.includes('cashier=user-1'))).toHaveLength(1);
  expect(fetchedUrls().filter((url) => !url.includes('cashier='))).toHaveLength(1);
  await waitFor(() => expect(onCashiers).not.toHaveBeenCalledWith(['user-1']));
});

it('choosing a cashier after an unfiltered load refetches for that cashier and keeps the full cashier list', async () => {
  byUrl({ closures: [first, otherCashier], more: false }, { closures: [first], more: false });
  const onCashiers = vi.fn();
  const { rerender } = render(mountCashier(null, onCashiers));
  await screen.findByTestId('earlier-closure-c11');
  await vi.waitFor(() => expect(onCashiers).toHaveBeenLastCalledWith(['user-1', 'user-2']));
  rerender(mountCashier('user-1', onCashiers));
  await vi.waitFor(() => expect(screen.queryByTestId('earlier-closure-c11')).toBeNull());
  await screen.findByTestId('earlier-closure-c12');
  expect(rowIds()).toEqual(['earlier-closure-c12']);
  expect(fetchedUrls()).toHaveLength(2);
  expect(fetchedUrls()[1]).toContain('cashier=user-1');
  await waitFor(() => expect(onCashiers).toHaveBeenLastCalledWith(['user-1', 'user-2']));
  await waitFor(() => expect(onCashiers).not.toHaveBeenCalledWith(['user-1']));
});

it('Load more with a cashier sends the cashier and the last number', async () => {
  const older = { ...first, closureId: 'c9', number: 9 };
  fetchImpl.mockImplementation(async (url) => response(!String(url).includes('cashier=')
    ? { closures: [first, otherCashier], more: false }
    : String(url).includes('before=') ? { closures: [older], more: false } : { closures: [first], more: true }));
  render(mountCashier('user-1', vi.fn()));
  fireEvent.click(await screen.findByTestId('earlier-closures-more'));
  await screen.findByTestId('earlier-closure-c9');
  expect(rowIds()).toEqual(['earlier-closure-c12', 'earlier-closure-c9']);
  const more = fetchedUrls().filter((url) => url.includes('before='));
  expect(more).toHaveLength(1);
  expect(more[0]).toContain('cashier=user-1');
  expect(more[0]).toContain('before=12');
});

it('without a heading the empty text names the period', async () => {
  fetchImpl.mockResolvedValueOnce(response({ closures: [], more: false }));
  render(<EarlierClosures session={session} registerId="reg/1" today="2026-11-10" ctx={ctx}
    registerName="Register 1" cashierNames={{}} heading={null} />);
  expect((await screen.findByTestId('earlier-closures-empty')).textContent).toBe('No closures in this period');
  expect(screen.queryByTestId('earlier-closures-heading')).toBeNull();
});

// The first page of the loaded selection read again: the connection came back, or Retry after that read failed.
const deferred = () => {
  let answer!: (value: Response) => void;
  fetchImpl.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
  return (body: unknown, status?: number) => act(async () => { answer(response(body, status)); });
};
const listed = () => screen.queryAllByTestId(/^earlier-closure-[^-]+$/).map((row) => row.getAttribute('data-testid')!.slice('earlier-closure-'.length));
const fourth = { ...second, closureId: 'c9', number: 9 };
const newest = { ...first, closureId: 'c13', number: 13 };
async function loadedPages(...pages: { closures: { closureId: string; correctionsCount?: number }[]; more: boolean }[]) {
  const spies = { onRows: vi.fn(), onCount: vi.fn(), onCashiers: vi.fn(), onMore: vi.fn(), onCorrections: vi.fn() };
  const element = (props: object) => <EarlierClosures session={session} registerId="reg/1" today="2026-11-10" ctx={ctx}
    registerName="Till" cashierNames={{ 'user-1': 'Ana', 'user-2': 'Ben' }} from="2026-11-01" to="2026-11-09" {...spies} {...props} />;
  for (const page of pages) fetchImpl.mockResolvedValueOnce(response(page));
  const view = render(element({}));
  for (const [index, page] of pages.entries()) {
    if (index > 0) fireEvent.click(screen.getByTestId('earlier-closures-more'));
    await screen.findByTestId(`earlier-closure-${page.closures.at(-1)!.closureId}`);
  }
  const show = (props: object) => act(async () => { view.rerender(element(props)); });
  return { spies, show, reconnect: async () => {
    await show({ online: false });
    Object.values(spies).forEach((spy) => spy.mockClear());
    await show({ online: true });
  } };
}

it('keeps the loaded rows on screen while the first page is read again after reconnecting', async () => {
  const { spies, reconnect } = await loadedPages({ closures: [{ ...first, correctionsCount: 1 }], more: true });
  const answer = deferred();
  await reconnect();
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(fetchedUrls()[1]).not.toContain('before=');
  expect(listed()).toEqual(['c12']);
  expect(screen.queryByTestId('earlier-closures-loading')).toBeNull();
  for (const spy of [spies.onRows, spies.onCount, spies.onCashiers, spies.onCorrections]) expect(spy).not.toHaveBeenCalled();
  const more = screen.getByTestId('earlier-closures-more');
  expect(more.textContent).toBe('Loading…');
  expect(more.getAttribute('aria-disabled')).toBe('true');
  await answer({ closures: [newest, first], more: true });
  expect(listed()).toEqual(['c13', 'c12']);
  expect(screen.getByTestId('earlier-closures-more').textContent).toBe('Load more');
  expect(spies.onRows.mock.calls).toEqual([[[newest, first]]]);
  expect(spies.onCount.mock.calls).toEqual([[2]]);
  expect(spies.onCashiers).not.toHaveBeenCalledWith([]);
  expect(spies.onMore.mock.calls).toEqual([[true]]);
});

it.each([
  [true, false], [false, true],
])('puts the new first page before the older rows and keeps Load more=%s when the answer says %s', async (before, answered) => {
  const { reconnect } = await loadedPages({ closures: [first, second], more: true }, { closures: [third, fourth], more: before });
  const answer = deferred();
  await reconnect();
  expect(!!screen.queryByTestId('earlier-closures-more')).toBe(before);
  await answer({ closures: [newest, first], more: answered });
  // c11 was on the old first page and is pushed to the next one: it stays, and nothing shows twice.
  expect(listed()).toEqual(['c13', 'c12', 'c11', 'c10', 'c9']);
  expect(!!screen.queryByTestId('earlier-closures-more')).toBe(before);
});

it('drops a loaded row between shared rows that the new page no longer has', async () => {
  const { reconnect } = await loadedPages({ closures: [first, second, third, fourth], more: false });
  const answer = deferred();
  await reconnect();
  await answer({ closures: [first, third], more: true });
  expect(listed()).toEqual(['c12', 'c10', 'c9']);
  expect(screen.queryByTestId('earlier-closures-more')).toBeNull();
});

it.each([true, false])('takes more=%s from an answer that covers every loaded row', async (more) => {
  const { reconnect } = await loadedPages({ closures: [first], more: !more });
  const answer = deferred();
  await reconnect();
  await answer({ closures: [first], more });
  expect(listed()).toEqual(['c12']);
  expect(!!screen.queryByTestId('earlier-closures-more')).toBe(more);
});

it.each([true, false])('an answer that shares no row replaces the list and gives more=%s', async (more) => {
  const { reconnect } = await loadedPages({ closures: [third, fourth], more: !more });
  const answer = deferred();
  await reconnect();
  await answer({ closures: [newest, first], more });
  expect(listed()).toEqual(['c13', 'c12']);
  expect(!!screen.queryByTestId('earlier-closures-more')).toBe(more);
});

it('an empty answer after reconnecting empties the list', async () => {
  const { spies, reconnect } = await loadedPages({ closures: [first, second], more: true });
  const answer = deferred();
  await reconnect();
  await answer({ closures: [], more: false });
  expect(screen.getByTestId('earlier-closures-empty')).toBeTruthy();
  expect(listed()).toEqual([]);
  expect(screen.queryByTestId('earlier-closures-more')).toBeNull();
  expect(spies.onRows).toHaveBeenLastCalledWith([]);
});

it('a failed read after reconnecting keeps the rows, and so does its Retry', async () => {
  const { spies, reconnect } = await loadedPages({ closures: [first, second], more: true });
  fetchImpl.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await reconnect();
  expect((await screen.findByTestId('earlier-closures-error')).textContent).toBe('Could not load closures');
  expect(listed()).toEqual(['c12', 'c11']);
  expect(screen.queryByTestId('earlier-closures-more')).toBeNull();
  const answer = deferred();
  await act(async () => { fireEvent.click(screen.getByTestId('earlier-closures-retry')); });
  expect(fetchedUrls()[2]).not.toContain('before=');
  expect(listed()).toEqual(['c12', 'c11']);
  expect(screen.queryByTestId('earlier-closures-error')).toBeNull();
  expect(screen.queryByTestId('earlier-closures-loading')).toBeNull();
  expect(spies.onRows).not.toHaveBeenCalled();
  expect(spies.onCount).not.toHaveBeenCalled();
  await answer({ closures: [newest, first], more: false });
  expect(listed()).toEqual(['c13', 'c12', 'c11']);
  expect(screen.queryByTestId('earlier-closures-error')).toBeNull();
  expect(screen.getByTestId('earlier-closures-more').textContent).toBe('Load more');
});

it('a 403 after reconnecting takes the rows away', async () => {
  const { spies, reconnect } = await loadedPages({ closures: [first, second], more: true });
  const answer = deferred();
  await reconnect();
  expect(listed()).toEqual(['c12', 'c11']);
  await answer({}, 403);
  expect(screen.getByTestId('earlier-closures-error').textContent).toBe(NO_POS_ACCESS_MESSAGE);
  expect(listed()).toEqual([]);
  expect(spies.onRows).toHaveBeenLastCalledWith([]);
  expect(spies.onMore).toHaveBeenLastCalledWith(false);
  for (const id of ['retry', 'more']) expect(screen.queryByTestId(`earlier-closures-${id}`)).toBeNull();
});

it('a row that changed in the store shows the new values', async () => {
  const { reconnect } = await loadedPages({ closures: [first, second], more: false });
  expect(screen.queryByTestId('earlier-closure-c12-corrected')).toBeNull();
  const answer = deferred();
  await reconnect();
  await answer({ closures: [{ ...first, closedBy: 'user-2', correctionsCount: 1 }], more: false });
  expect(screen.getByTestId('earlier-closure-c12-cashier').textContent).toBe('Ben');
  expect(screen.getByTestId('earlier-closure-c12-corrected')).toBeTruthy();
  expect(listed()).toEqual(['c12', 'c11']);
});

it.each([{ from: '2026-11-02' }, { cashierId: 'user-1' }, { registerId: 'reg/2' }])('a change to %o empties the rows at once', async (change) => {
  const { spies, show } = await loadedPages({ closures: [first], more: true });
  fetchImpl.mockReturnValue(new Promise<Response>(() => {}));
  await show(change);
  expect(listed()).toEqual([]);
  expect(screen.getByTestId('earlier-closures-loading')).toBeTruthy();
  expect(screen.queryByTestId('earlier-closures-more')).toBeNull();
  expect(spies.onRows).toHaveBeenLastCalledWith([]);
});

it('readAgain reads the first page again when it changes, not at its first value, and drops the answer under way', async () => {
  const answers: ((body: unknown) => void)[] = [];
  fetchImpl.mockImplementation(() => new Promise((resolve) => { answers.push((body) => resolve(response(body))); }));
  const settle = (index: number, body: unknown) => act(async () => { answers[index](body); await new Promise((resolve) => setTimeout(resolve, 0)); });
  const props = { session, registerId: 'reg/1', today: '2026-11-10', ctx, registerName: 'Till', cashierNames: {} };
  const view = render(<EarlierClosures {...props} readAgain={3} />);
  await settle(0, { closures: [first], more: false });
  view.rerender(<EarlierClosures {...props} readAgain={3} />);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  view.rerender(<EarlierClosures {...props} readAgain={4} />);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(rowIds()).toEqual(['earlier-closure-c12']);
  view.rerender(<EarlierClosures {...props} readAgain={5} />);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  await settle(1, { closures: [second], more: false });
  expect(rowIds()).toEqual(['earlier-closure-c12']);
  await settle(2, { closures: [third], more: false });
  expect(rowIds()).toEqual(['earlier-closure-c10']);
});
