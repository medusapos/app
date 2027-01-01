// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PortalHost } from '@tallyui/primitives';
import type { Closure } from '@tallyui/pos';
import { ClosuresView } from '../components/closures-view';
import { closureContext, printClosure } from '../components/register-close';
import { dayBefore } from '../lib/closure-history';
import { openOrderStore, closeOrderStores, registerCollections } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import type { RegisterContextValue } from '../lib/register-context';
import { downloadCsv, localDay } from '../lib/reports';
import { SessionProvider } from '../lib/session-context';
import { useNetworkOnline } from '../lib/use-network-online';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
// jsdom leaves the window width at 0, a phone; a row's Recount button needs a wide window.
const viewport = vi.hoisted(() => ({ width: 1024 }));
vi.mock('react-native', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-native')>(),
  useWindowDimensions: () => ({ width: viewport.width, height: 768, scale: 1, fontScale: 1 }),
}));
vi.mock('expo-router', () => ({ router: { push: vi.fn() }, usePathname: () => '/reports' }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn() }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: vi.fn() }));
vi.mock('../lib/reports', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/reports')>(), downloadCsv: vi.fn(),
}));
vi.mock('../components/register-close', async () => ({
  ...await vi.importActual<typeof import('../components/register-close')>('../components/register-close'),
  printClosure: vi.fn().mockResolvedValue(undefined),
}));

afterEach(async () => { cleanup(); await closeOrderStores(); vi.unstubAllGlobals(); viewport.width = 1024; });

/** The panel's line for a closure of today, 08:05 to 17:30 on this till's clock. */
function panelLine(who: string) {
  const now = new Date(), part = (options: Intl.DateTimeFormatOptions) => now.toLocaleDateString('en-GB', options);
  return `Shop · Till · ${part({ weekday: 'short' })} ${now.getDate()} ${part({ month: 'short' })} 08:05–17:30 · ${who}`;
}

async function mount(pluginContract: number, online = true, syncStatus?: 'applied' | 'pending', historyDelayMs = 0, alreadyCorrected = true, ownsEarlier = false, storeTill?: Record<string, number>) {
  const session = { baseUrl: 'https://recount.test', email: 'admin@store.test', token: 'token', capabilities: { pluginContract, orderCreate: 1 } };
  const store = await openOrderStore(session.baseUrl);
  // Closing a store keeps its rows in memory: without this, a row an earlier test wrote shows up in the next one.
  const { closures, commands } = registerCollections(store.orders);
  await closures.find().remove();
  await commands.find().remove();
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders } as ReturnType<typeof useOutboxContext>);
  vi.mocked(useNetworkOnline).mockReturnValue(online);
  const today = localDay(new Date()), timestamp = new Date().toISOString();
  const openedAt = new Date(`${today}T08:05:00`).toISOString(), closedAt = new Date(`${today}T17:30:00`).toISOString();
  localStorage.setItem(`medusapos.cashiers.${session.baseUrl}`, JSON.stringify({ 'ana@store.test': 'Ana', 'user-1': 'Ben' }));
  const local: Closure = { id: 'local', session_id: 'session', register_id: 'reg', store_key: session.baseUrl, business_day: today,
    number: 2, opened_at: openedAt, closed_at: closedAt, closed_by: 'ana@store.test', counted: { cash: 1000 }, till_expected: { cash: 1000 },
    expected: { cash: 1000 }, variance: { cash: 0 }, period_sales_total_minor: 0, period_refunds_total_minor: 0,
    perpetual_sales_total_minor: 0, perpetual_refunds_total_minor: 0, unsynced_count: 0, unsynced_total_minor: 0,
    software_version: 'test', breakdowns: { closed_by_name: 'ana@store.test' }, order_ids: [], movement_ids: [], print_count: 0 };
  await registerCollections(store.orders).closures.bulkUpsert([{ ...local, server_closure_id: 'stored' }, { ...local, id: 'pending', number: 3 }]);
  const businessDay = ownsEarlier ? dayBefore(today) : today;
  if (ownsEarlier) await registerCollections(store.orders).closures.bulkUpsert([{ ...local, id: 'local-earlier', number: 5,
    business_day: businessDay, server_closure_id: 'earlier' }]);
  if (syncStatus) {
    await registerCollections(store.orders).closures.bulkUpsert([{ ...local, id: 'applied', number: 4 }]);
    await registerCollections(store.orders).commands.bulkUpsert([{ key: 'closure.submit:applied', registerId: 'reg', seq: 1,
      commandId: 'close-applied', type: 'register.closure.submit', version: 1, payload: { closureId: 'applied' },
      createdAt: timestamp, updatedAt: timestamp, syncStatus }]);
  }
  const earlier = { closureId: 'earlier', sessionId: 'session', registerId: 'reg', number: 1, openedAt, closedAt, closedBy: 'user-1',
    businessDay, periodSalesTotalMinor: 0, tillExpected: storeTill ?? { cash: 1000 }, counted: { cash: 1000 }, unsyncedCount: 0 };
  const yesterday = dayBefore(today);
  const held = { ...earlier, closureId: 'past-store', businessDay: yesterday, openedAt: `${yesterday}T09:00:00Z`, closedAt: `${yesterday}T18:00:00Z` };
  await registerCollections(store.orders).closures.bulkUpsert([{ ...local, id: 'past-local', server_closure_id: held.closureId,
    business_day: yesterday, number: held.number, opened_at: held.openedAt, closed_at: held.closedAt }]);
  const firstCorrection = { id: 1, correctionId: 'first', type: 'recount', createdAt: timestamp, actor: { id: 'admin', name: 'Admin' },
    approver: null, reason: 'First count', figures: { counted: { cash: 1000 }, variance: { cash: 0 } } };
  const corrections = alreadyCorrected ? [firstCorrection] : [];
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).startsWith(`${session.baseUrl}/tally/v1/registers/reg/closures?`)) {
      if (historyDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, historyDelayMs));
      return Response.json({ closures: [earlier, held], more: false });
    }
    const root = `${session.baseUrl}/tally/v1/closures/`;
    const closureId = String(url).slice(root.length).split('/')[0];
    if (!['stored', 'applied', 'earlier', held.closureId].includes(closureId)) return Response.json({}, { status: 404 });
    if (String(url) === `${root}${closureId}/recount` && init?.method === 'POST') {
      const { counted, reason, correctionId } = JSON.parse(String(init.body));
      corrections.push({ ...firstCorrection, id: corrections.length + 1, correctionId, reason, figures: { counted, variance: { cash: 125 } } });
    } else if (String(url) !== `${root}${closureId}`) return Response.json({}, { status: 404 });
    return Response.json({ closure: { ...(closureId === held.closureId ? held : earlier), closureId, number: closureId === 'applied' ? 4 : closureId === 'stored' ? 2 : 1,
      correctionsCount: corrections.length, corrections } });
  });
  vi.stubGlobal('fetch', fetchImpl);
  const register = { session: null, expected: {}, salesCount: 0, blind: true } as RegisterContextValue['register'];
  const tree = () => <SessionProvider><ClosuresView session={session} registers={[{ id: 'reg', name: 'Till' }]} register={register}
    boundRegisterId="reg" ctx={closureContext('EUR', { name: 'Shop' })} currency="EUR" storeName="Shop" today={today} onBack={vi.fn()} />
    <PortalHost /></SessionProvider>;
  const view = render(tree());
  await screen.findByTestId('closure-row-local');
  await screen.findByTestId('closure-row-pending');
  await screen.findByTestId(online ? 'earlier-closure-earlier' : 'earlier-closures-offline');
  return { fetchImpl, rerender: () => view.rerender(tree()) };
}

/** Three recounts of a closure filed at €10.00: €11.25, €12.00, then €13.00. */
const recounts = [1125, 1200, 1300].map((cash, index) => ({ id: index + 1, correctionId: `count-${index}`, type: 'recount',
  createdAt: `2026-11-10T13:0${index}:00.000Z`, actor: { id: 'admin', name: 'Admin' }, approver: null, reason: 'Again', figures: { counted: { cash } } }));

/** What the page says of one closure: its row, the discrepancy card and its line in the file. */
function shown(row: string) {
  fireEvent.click(screen.getByTestId('closures-export'));
  const [head, ...lines] = vi.mocked(downloadCsv).mock.lastCall![1].split('\r\n').map((line) => line.slice(1, -1).split('","'));
  return {
    row: ['expected', 'counted', 'variance'].map((cell) => screen.getByTestId(`${row}-${cell}`).textContent),
    chip: screen.queryByTestId(`${row}-corrected`)?.textContent,
    card: screen.getByTestId('closures-stat-discrepancy-value').textContent,
    // Only this closure is corrected, so its line is the one with that Status.
    file: lines.filter((cells) => cells[head.indexOf('Status')] === 'Corrected')
      .map((cells) => ['Expected (cash)', 'Counted (cash)', 'Variance (cash)'].map((name) => cells[head.indexOf(name)])),
  };
}

it('V1: contract 15 offers no row recounts', async () => {
  await mount(15);
  expect(screen.queryAllByTestId(/-recount$/)).toHaveLength(0);
});

it('V2: contract 16 offers recount only for closures held by the store', async () => {
  await mount(16);
  expect(screen.getByTestId('closure-row-local-recount')).toBeTruthy();
  expect(screen.getByTestId('earlier-closure-earlier-recount')).toBeTruthy();
  expect(screen.queryByTestId('closure-row-pending-recount')).toBeNull();
  expect(screen.getAllByTestId(/^closure-row-.*-unsynced$/).map((badge) => badge.getAttribute('data-testid'))).toEqual(['closure-row-pending-unsynced']);
});

it.each(['closure-row-local', 'earlier-closure-earlier'])('on a phone %s has no Recount: its press opens the panel, which has it', async (row) => {
  viewport.width = 390;
  await mount(16);
  expect(screen.queryAllByTestId(/-recount$/)).toHaveLength(0);
  fireEvent.click(screen.getByTestId(`${row}-open`));
  await screen.findByTestId('closure-panel-figures');
  fireEvent.click(screen.getByTestId('closure-panel-recount'));
  expect(await screen.findByTestId('recount-sheet')).toBeTruthy();
});

it('opens the same stored row in the local sheet on contract 15 and the printable store panel on contract 16', async () => {
  await mount(15);
  fireEvent.click(screen.getByTestId('closure-row-local-open'));
  expect(await screen.findByTestId('closure-sheet')).toBeTruthy();
  expect(screen.queryByTestId('closure-panel')).toBeNull();
  cleanup();
  await mount(16);
  fireEvent.click(screen.getByTestId('closure-row-local-open'));
  expect(await screen.findByTestId('closure-panel')).toBeTruthy();
  expect(screen.queryByTestId('closure-sheet')).toBeNull();
  expect(screen.getByTestId('closure-panel-scope').textContent).toBe(panelLine('Ana'));
  await screen.findByTestId('closure-panel-figures');
  fireEvent.click(screen.getByTestId('closure-panel-print'));
  expect(printClosure).toHaveBeenCalledTimes(1);
  expect(printClosure).toHaveBeenCalledWith(expect.objectContaining({ id: 'local' }), 'EUR', { name: 'Shop', address: undefined }, true);
});

it("offline, a held row opens the till's own sheet", async () => {
  await mount(16, false);
  fireEvent.click(screen.getByTestId('closure-row-local-open'));
  expect(await screen.findByTestId('closure-sheet')).toBeTruthy();
  expect(screen.queryByTestId('closure-panel')).toBeNull();
});

it('opens an earlier row by its store id and offers Print only for a locally held closure', async () => {
  const { fetchImpl } = await mount(16);
  fireEvent.click(screen.getByTestId('earlier-closure-earlier-open'));
  expect(await screen.findByTestId('closure-panel')).toBeTruthy();
  await screen.findByTestId('closure-panel-figures');
  expect(fetchImpl.mock.calls.map(([url]) => url)).toContain('https://recount.test/tally/v1/closures/earlier');
  expect(screen.getByTestId('closure-panel-scope').textContent).toBe(panelLine('Ben'));
  expect(screen.queryByTestId('closure-sheet')).toBeNull();
  expect(screen.queryByTestId('closure-panel-print')).toBeNull();
  fireEvent.click(screen.getByTestId('closure-panel-close'));
  fireEvent.click(screen.getByTestId('earlier-closure-past-store-open'));
  await screen.findByTestId('closure-panel-figures');
  fireEvent.click(screen.getByTestId('closure-panel-print'));
  expect(printClosure).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'past-local' }), 'EUR', { name: 'Shop', address: undefined }, true);
});

it('an uncounted card tender in a store closure reads Not counted, with no shortfall', async () => {
  await mount(16, true, undefined, 0, false, false, { cash: 1000, external: 531 });
  fireEvent.click(screen.getByTestId('earlier-closure-earlier-open'));
  await screen.findByTestId('closure-panel');
  await screen.findByTestId('closure-panel-figures');
  expect(screen.getByTestId('closure-panel-counted-external').textContent).toBe('Not counted');
  expect(screen.getByTestId('closure-panel-expected-external').textContent).toContain('€5.31');
  expect(screen.queryByTestId('closure-panel-variance-external')).toBeNull();
  expect(screen.getByTestId('closure-panel-counted-cash').textContent).toContain('€10.00');
});

it('offline, pressing the locally held earlier row opens the frozen sheet instead', async () => {
  const { rerender } = await mount(16);
  vi.mocked(useNetworkOnline).mockReturnValue(false);
  rerender();
  fireEvent.click(screen.getByTestId('earlier-closure-past-store-open'));
  expect(await screen.findByTestId('closure-sheet')).toBeTruthy();
  expect(screen.queryByTestId('closure-panel')).toBeNull();
});

it('uses the store panel for a held row but the local sheet for the row whose close command is still pending (fixture id applied)', async () => {
  await mount(16, true, 'pending');
  fireEvent.click(screen.getByTestId('closure-row-local-open'));
  await screen.findByTestId('closure-panel');
  fireEvent.click(screen.getByTestId('closure-panel-close'));
  fireEvent.click(await screen.findByTestId('closure-row-applied-open'));
  expect(await screen.findByTestId('closure-sheet')).toBeTruthy();
  expect(screen.queryByTestId('closure-panel')).toBeNull();
});

it('V3: Recount offers Print on today’s row but shows the earlier row’s correction without Print', async () => {
  await mount(16);
  fireEvent.click(screen.getByTestId('closure-row-local-recount'));
  expect(await screen.findByTestId('closure-panel-print')).toBeTruthy();
  expect(screen.getByTestId('closure-panel-scope').textContent).toBe(panelLine('Ana'));
  fireEvent.click(screen.getByTestId('closure-panel-close'));
  fireEvent.click(screen.getByTestId('earlier-closure-earlier-recount'));
  expect(await screen.findByTestId('closure-panel')).toBeTruthy();
  expect(screen.getByTestId('closure-panel-scope').textContent).toBe(panelLine('Ben'));
  expect((await screen.findByTestId('closure-panel-correction-1')).textContent).toContain('First count');
  expect(screen.queryByTestId('closure-panel-print')).toBeNull();
});

it('V4: the panel explains that recount needs a connection', async () => {
  await mount(16, false);
  fireEvent.click(screen.getByTestId('closure-row-local-recount'));
  expect(await screen.findByTestId('closure-panel-recount-offline')).toBeTruthy();
});

it('V5: saves counted minor units and refetches the new correction', async () => {
  const { fetchImpl } = await mount(16);
  fireEvent.click(screen.getByTestId('closure-row-local-recount'));
  await screen.findByTestId('closure-panel-correction-1');
  fireEvent.click(screen.getByTestId('closure-panel-recount'));
  await screen.findByTestId('recount-sheet');
  fireEvent.change(screen.getByTestId('recount-tender-cash'), { target: { value: '11.25' } });
  fireEvent.change(screen.getByTestId('recount-reason'), { target: { value: 'Second count' } });
  fireEvent.click(screen.getByTestId('recount-save'));
  expect((await screen.findByTestId('closure-panel-correction-2')).textContent).toContain('Second count');
  const calls = fetchImpl.mock.calls.filter(([url]) => String(url).includes('/closures/stored'));
  expect(calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'POST', 'GET']);
  expect(JSON.parse(String(calls[1][1]?.body))).toEqual({ counted: { cash: 1125 }, reason: 'Second count', correctionId: expect.any(String), afterRecount: 1 });
});

it('sends zero for the first recount and the newest saved id for each one after it', async () => {
  const { fetchImpl } = await mount(16, true, undefined, 0, false);
  fireEvent.click(screen.getByTestId('closure-row-local-recount'));
  await screen.findByTestId('closure-panel-figures');
  for (const id of [1, 2, 3]) {
    fireEvent.click(screen.getByTestId('closure-panel-recount'));
    fireEvent.change(await screen.findByTestId('recount-tender-cash'), { target: { value: `1${id}.00` } });
    fireEvent.change(screen.getByTestId('recount-reason'), { target: { value: `Count ${id}` } });
    fireEvent.click(screen.getByTestId('recount-save'));
    await screen.findByTestId(`closure-panel-correction-${id}`);
    await waitFor(() => expect(screen.queryByTestId('recount-sheet')).toBeNull());
  }
  const saves = fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(saves.map(([, init]) => JSON.parse(String(init?.body)).afterRecount)).toEqual([0, 1, 2]);
});

it('uses the recount before a late sale and does not reread after approval_invalid', async () => {
  const { fetchImpl } = await mount(16);
  const answer = fetchImpl.getMockImplementation()!;
  fetchImpl.mockImplementationOnce(async (url, init) => {
    const { closure } = await (await answer(url, init)).json();
    const sale = { ...recounts[0], type: 'late_sale', figures: { expected_delta: { cash: 100 }, sales_delta: 100 } };
    return Response.json({ closure: { ...closure, correctionsCount: 3, corrections: [
      { ...sale, id: 1 }, recounts[1], { ...sale, id: 3 },
    ] } });
  });
  fireEvent.click(screen.getByTestId('closure-row-local-recount'));
  await screen.findByTestId('closure-panel-correction-3');
  fireEvent.click(screen.getByTestId('closure-panel-recount'));
  fireEvent.change(await screen.findByTestId('recount-tender-cash'), { target: { value: '13.00' } });
  fireEvent.change(screen.getByTestId('recount-reason'), { target: { value: 'Again' } });
  fetchImpl.mockResolvedValueOnce(Response.json({ code: 'approval_invalid' }, { status: 401 }));
  fireEvent.click(screen.getByTestId('recount-save'));
  await screen.findByTestId('recount-error');
  const calls = fetchImpl.mock.calls.filter(([url]) => String(url).includes('/closures/stored'));
  expect(calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'POST']);
  expect(JSON.parse(String(calls[1][1]?.body)).afterRecount).toBe(2);
});

it('shows the newer recount after a refusal and records against it on the next press in the same sheet', async () => {
  const { fetchImpl } = await mount(16);
  const answer = fetchImpl.getMockImplementation()!;
  fetchImpl.mockImplementationOnce(async (url, init) => {
    const { closure } = await (await answer(url, init)).json();
    return Response.json({ closure: { ...closure, correctionsCount: 0, corrections: [] } });
  });
  fireEvent.click(screen.getByTestId('closure-row-local-recount'));
  await screen.findByTestId('closure-panel-figures');
  fireEvent.click(screen.getByTestId('closure-panel-recount'));
  fireEvent.change(await screen.findByTestId('recount-tender-cash'), { target: { value: '11.25' } });
  fireEvent.change(screen.getByTestId('recount-reason'), { target: { value: 'My count' } });
  fetchImpl.mockResolvedValueOnce(Response.json({ code: 'newer_recount' }, { status: 409 }));
  fireEvent.click(screen.getByTestId('recount-save'));
  expect((await screen.findByTestId('recount-error')).textContent).toBe('The store refused this recount. Try again.');
  expect((await screen.findByTestId('closure-panel-correction-1')).textContent).toContain('First count');
  const calls = () => fetchImpl.mock.calls.filter(([url]) => String(url).includes('/closures/stored'));
  expect(calls().map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'POST', 'GET']);
  fireEvent.click(screen.getByTestId('recount-save'));
  expect((await screen.findByTestId('closure-panel-correction-2')).textContent).toContain('My count');
  expect(calls().filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(String(init?.body)).afterRecount)).toEqual([0, 1]);
});

it('V5a: a recount the store never answers fails after 30 seconds, and Save again sends the same id', async () => {
  const { fetchImpl } = await mount(16);
  const answer = fetchImpl.getMockImplementation()!;
  fireEvent.click(screen.getByTestId('closure-row-local-recount'));
  await screen.findByTestId('closure-panel-correction-1');
  fireEvent.click(screen.getByTestId('closure-panel-recount'));
  await screen.findByTestId('recount-sheet');
  fireEvent.change(screen.getByTestId('recount-tender-cash'), { target: { value: '11.25' } });
  fireEvent.change(screen.getByTestId('recount-reason'), { target: { value: 'Second count' } });
  fetchImpl.mockImplementation(() => new Promise(() => {}));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    fireEvent.click(screen.getByTestId('recount-save'));
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const sheet = () => [...['recount-tender-cash', 'recount-reason'].map((id) => screen.getByTestId<HTMLInputElement>(id).value),
      screen.getByTestId<HTMLButtonElement>('recount-save').disabled];
    await wait(29_999);
    expect(screen.queryByTestId('recount-error')).toBeNull();
    expect(sheet()).toEqual(['11.25', 'Second count', true]);
    await wait(1);
    expect(screen.getByTestId('recount-error').textContent).toBe('Recount failed. Try again.');
    expect(sheet()).toEqual(['11.25', 'Second count', false]);
    expect(screen.queryByTestId('closure-panel-error')).toBeNull();
    await wait(30_000); // The read after the failed save ends too.
    expect(screen.getByTestId('closure-panel-error')).toBeTruthy();
    expect(sheet()).toEqual(['11.25', 'Second count', false]);
  } finally { vi.useRealTimers(); }
  fetchImpl.mockImplementation(answer);
  fireEvent.click(screen.getByTestId('recount-save'));
  expect((await screen.findByTestId('closure-panel-correction-2')).textContent).toContain('Second count');
  await waitFor(() => expect(screen.queryByTestId('recount-sheet')).toBeNull());
  const ids = fetchImpl.mock.calls.flatMap(([, init]) => init?.method === 'POST' ? [JSON.parse(String(init.body)).correctionId] : []);
  expect(ids).toEqual([expect.any(String), ids[0]]);
});

it('V6: an applied close command opens the store panel with the local closure id', async () => {
  const { fetchImpl } = await mount(16, true, 'applied');
  fireEvent.click(await screen.findByTestId('closure-row-applied-recount'));
  await screen.findByTestId('closure-panel-correction-1');
  const calls = fetchImpl.mock.calls.filter(([url]) => String(url) === 'https://recount.test/tally/v1/closures/applied');
  expect(calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET']);
});

it('marks today’s local row on the first saved recount without refetching the list', async () => {
  const { fetchImpl } = await mount(16, true, undefined, 0, false);
  const table = within(screen.getByTestId('closures-table'));
  fireEvent.click(table.getByTestId('closure-row-local-recount'));
  await screen.findByTestId('closure-panel-figures');
  fireEvent.click(screen.getByTestId('closure-panel-recount'));
  fireEvent.change(await screen.findByTestId('recount-tender-cash'), { target: { value: '11.25' } });
  fireEvent.change(screen.getByTestId('recount-reason'), { target: { value: 'First recount' } });
  expect(table.queryByTestId('closure-row-local-corrected')).toBeNull();
  fireEvent.click(screen.getByTestId('recount-save'));
  expect((await table.findByTestId('closure-row-local-corrected')).textContent).toBe('Corrected');
  expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes('/registers/reg/closures?'))).toHaveLength(1);
});

it.each([
  { kind: 'own', row: 'closure-row-local', storeId: 'stored', localId: 'local' },
  { kind: 'store', row: 'earlier-closure-earlier', storeId: 'earlier', localId: 'local-earlier' },
])('a recount in the panel corrects the $kind row, the cards and the file at once, and an older answer does not undo it', async ({ row, storeId, localId }) => {
  const { fetchImpl, rerender } = await mount(16, true, undefined, 0, true, true);
  const filed = async () => (await registerCollections(useOutboxContext().orders!).closures.findOne(localId).exec())!.toJSON();
  const before = await filed();
  const texts = (...ids: string[]) => ids.map((id) => screen.getByTestId(id).textContent);
  const figures = () => texts(`${row}-expected`, `${row}-counted`, `${row}-variance`, 'closures-stat-discrepancy-value');
  expect(figures()).toEqual(['€10.00', '€10.00', '€0.00', '—']);
  const cashAtClose = () => Number(screen.getByTestId('closures-stat-cash-close-value').textContent!.slice(1));
  const cashBefore = cashAtClose();
  fireEvent.click(screen.getByTestId(`${row}-recount`));
  await screen.findByTestId('closure-panel-figures');
  fireEvent.click(screen.getByTestId('closure-panel-recount'));
  fireEvent.change(await screen.findByTestId('recount-tender-cash'), { target: { value: '11.25' } });
  fireEvent.change(screen.getByTestId('recount-reason'), { target: { value: 'Second count' } });
  fireEvent.click(screen.getByTestId('recount-save'));
  const corrected = ['€10.00', '€11.25', '+€1.25', '+€1.25'];
  await waitFor(() => expect(figures()).toEqual(corrected));
  expect(cashAtClose() - cashBefore).toBeCloseTo(1.25);
  expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes('/registers/reg/closures?'))).toHaveLength(1);

  // The button gets the new figures just after the row shows them.
  await waitFor(() => {
    fireEvent.click(screen.getByTestId('closures-export'));
    const [head, ...lines] = vi.mocked(downloadCsv).mock.lastCall![1].split('\r\n').map((line) => line.slice(1, -1).split('","'));
    const inFile = lines.filter((cells) => cells[head.indexOf('Status')] === 'Corrected');
    expect(inFile.map((cells) => ['Expected (cash)', 'Counted (cash)', 'Variance (cash)'].map((name) => cells[head.indexOf(name)])))
      .toEqual([['10.00', '11.25', '1.25 over']]);
  });
  fireEvent.click(screen.getByTestId('closure-panel-print'));
  expect(vi.mocked(printClosure).mock.lastCall![0]).toMatchObject({ id: localId, expected: { cash: 1000 }, counted: { cash: 1000 }, variance: { cash: 0 } });
  expect(await filed()).toEqual(before);

  // The list is read again after reconnecting, and its answer knows the first correction only.
  fireEvent.click(screen.getByTestId('closure-panel-close'));
  const answer = fetchImpl.getMockImplementation()!;
  fetchImpl.mockImplementation(async (url, init) => {
    const response = await answer(url, init);
    if (!String(url).includes('/registers/reg/closures?')) return response;
    const { closures } = await response.json(), [earlier] = closures;
    const first = { id: 1, correctionId: 'first', type: 'recount', createdAt: earlier.closedAt, actor: { id: 'admin', name: 'Admin' },
      approver: null, reason: 'First count', figures: { counted: { cash: 1000 }, variance: { cash: 0 } } };
    const stale = { ...earlier, closureId: storeId, correctionsCount: 1, corrections: [first] };
    return Response.json({ closures: [{ ...earlier, closureId: 'newer', number: 9 }, stale, ...closures.filter((entry: { closureId: string }) => entry.closureId !== storeId)], more: false });
  });
  for (const online of [false, true]) { vi.mocked(useNetworkOnline).mockReturnValue(online); rerender(); }
  await screen.findByTestId('earlier-closure-newer');
  rerender(); // The answer's corrections arrive in an effect: this lets it run.
  expect(figures()).toEqual(corrected);
});

it.each([
  { kind: 'own closure of today', row: 'closure-row-local', storeId: 'stored' },
  { kind: 'closure only the store holds', row: 'earlier-closure-earlier', storeId: 'earlier' },
  { kind: 'earlier closure both hold', row: 'earlier-closure-past-store', storeId: 'past-store' },
])('contract 40: a list that counts more corrections than the panel brought gives the filed figures back ($kind)', async ({ row, storeId }) => {
  const { fetchImpl } = await mount(40);
  let held = 1;
  const answer = fetchImpl.getMockImplementation()!;
  fetchImpl.mockImplementation(async (url, init) => {
    const response = await answer(url, init);
    if (!response.ok) return response;
    const body = await response.json();
    if (body.closure) return Response.json({ closure: { ...body.closure, correctionsCount: held, corrections: recounts.slice(0, held) } });
    const others = body.closures.filter((entry: { closureId: string }) => entry.closureId !== storeId);
    const listed = body.closures.find((entry: { closureId: string }) => entry.closureId === storeId) ?? { ...body.closures[0], closureId: storeId };
    return Response.json({ closures: [{ ...listed, correctionsCount: held }, ...others], more: false });
  });
  const readPanel = async () => {
    fireEvent.click(screen.getByTestId(`${row}-open`));
    await screen.findByTestId(`closure-panel-correction-${held}`);
    fireEvent.click(screen.getByTestId('closure-panel-close'));
  };
  await readPanel();
  await waitFor(() => expect(shown(row)).toEqual({ row: ['€10.00', '€11.25', '+€1.25'], chip: 'Corrected', card: '+€1.25', file: [['10.00', '11.25', '1.25 over']] }));

  held = 2; // Another till recounts it. The list is read again, and says how many there are but not which.
  for (const period of ['yesterday', 'today']) {
    const reads = fetchImpl.mock.calls.length;
    fireEvent.click(screen.getByTestId('closures-period'));
    fireEvent.click(await screen.findByTestId(`closures-period-${period}`));
    await waitFor(() => expect(fetchImpl.mock.calls.length).toBeGreaterThan(reads));
    await screen.findByTestId('earlier-closure-past-store');
  }
  await screen.findByTestId(row);
  await waitFor(() => expect(shown(row)).toEqual({ row: ['€10.00', '€10.00', '€0.00'], chip: 'Corrected', card: '—', file: [['10.00', '10.00', '0.00 Exact']] }));

  await readPanel();
  await waitFor(() => expect(shown(row)).toEqual({ row: ['€10.00', '€12.00', '+€2.00'], chip: 'Corrected', card: '+€2.00', file: [['10.00', '12.00', '2.00 over']] }));
});

const filedFigures = { row: ['€10.00', '€10.00', '€0.00'], chip: 'Corrected', card: '—', file: [['10.00', '10.00', '0.00 Exact']] };
const firstCount = { row: ['€10.00', '€11.25', '+€1.25'], chip: 'Corrected', card: '+€1.25', file: [['10.00', '11.25', '1.25 over']] };
const secondCount = { row: ['€10.00', '€12.00', '+€2.00'], chip: 'Corrected', card: '+€2.00', file: [['10.00', '12.00', '2.00 over']] };
const thirdCount = { row: ['€10.00', '€13.00', '+€3.00'], chip: 'Corrected', card: '+€3.00', file: [['10.00', '13.00', '3.00 over']] };
it.each([
  { kind: 'own', row: 'closure-row-local', storeId: 'stored' },
  { kind: 'store', row: 'earlier-closure-earlier', storeId: 'earlier' },
].flatMap((closure) => [
  { ...closure, before: 1, answer: 'both corrections', brings: 'all', opened: firstCount, saved: secondCount, readAgain: secondCount },
  { ...closure, before: 1, answer: 'a closure with an empty list and no count', brings: 'empty', opened: firstCount, saved: filedFigures, readAgain: secondCount },
  { ...closure, before: 1, answer: 'a closure with a count and no list', brings: 'count', opened: firstCount, saved: filedFigures, readAgain: secondCount },
  { ...closure, before: 1, answer: 'no closure', brings: 'nothing', opened: firstCount, saved: filedFigures, readAgain: secondCount },
  { ...closure, before: 0, answer: 'no closure', brings: 'nothing', opened: { ...filedFigures, chip: undefined, file: [] }, saved: filedFigures, readAgain: firstCount },
]))('a saved recount counts when the closure cannot be read again ($kind row, $before before, the save answers $answer)', async ({ row, storeId, before, brings, opened, saved, readAgain }) => {
  const { fetchImpl } = await mount(16);
  let held = before, readFails = false;
  const answer = fetchImpl.getMockImplementation()!;
  fetchImpl.mockImplementation(async (url, init) => {
    const response = await answer(url, init);
    if (!String(url).includes(`/tally/v1/closures/${storeId}`)) return response;
    const { closure } = await response.json();
    if (init?.method === 'POST') {
      held += 1;
      readFails = true; // The one read right after the save.
      if (brings === 'nothing') return Response.json({});
      if (brings !== 'all') return Response.json({ closure: { ...closure, ...(brings === 'empty' ? { correctionsCount: undefined, corrections: [] } : { correctionsCount: held, corrections: undefined }) } });
    } else if (readFails) {
      readFails = false;
      return Response.json({}, { status: 500 });
    }
    return Response.json({ closure: { ...closure, correctionsCount: held, corrections: recounts.slice(0, held) } });
  });
  const openPanel = async () => {
    fireEvent.click(screen.getByTestId(`${row}-open`));
    await screen.findByTestId('closure-panel-figures');
  };
  await openPanel();
  await waitFor(() => expect(shown(row)).toEqual(opened));
  await waitFor(() => {
    fireEvent.click(screen.getByTestId('closure-panel-recount'));
    expect(screen.getByTestId('recount-sheet')).toBeTruthy();
  });
  fireEvent.change(screen.getByTestId('recount-tender-cash'), { target: { value: (recounts[before].figures.counted.cash / 100).toFixed(2) } });
  fireEvent.change(screen.getByTestId('recount-reason'), { target: { value: 'Again' } });
  await waitFor(() => {
    fireEvent.click(screen.getByTestId('recount-save'));
    expect(held).toBe(before + 1);
  });
  await screen.findByTestId('closure-panel-error');
  await waitFor(() => expect(screen.queryByTestId('recount-sheet')).toBeNull());
  await waitFor(() => expect(shown(row)).toEqual(saved));

  fireEvent.click(screen.getByTestId('closure-panel-close'));
  await openPanel();
  await waitFor(() => expect(shown(row)).toEqual(readAgain));
});

it.each([
  { kind: 'own', row: 'closure-row-local', storeId: 'stored' },
  { kind: 'store', row: 'earlier-closure-earlier', storeId: 'earlier' },
].flatMap((closure) => [
  { ...closure, answer: 'a closure with a count and no list', brings: 'count', readAfter: 'fails' },
  { ...closure, answer: 'no closure', brings: 'nothing', readAfter: 'fails' },
  { ...closure, answer: 'a closure with an empty list and no count', brings: 'empty', readAfter: 'fails' },
  { ...closure, answer: 'no closure', brings: 'nothing', readAfter: 'works' },
]))('a saved recount counts when the list knew more than the open panel ($kind row, the save answers $answer, the read after it $readAfter)', async ({ row, storeId, brings, readAfter }) => {
  const { fetchImpl } = await mount(41);
  let held = 1, readFails = false;
  const answer = fetchImpl.getMockImplementation()!;
  fetchImpl.mockImplementation(async (url, init) => {
    const response = await answer(url, init);
    if (!response.ok) return response;
    const body = await response.json(), corrected = { correctionsCount: held, corrections: recounts.slice(0, held) };
    if (body.closures) {
      if (readFails) return Response.json({}, { status: 500 }); // The list is read again after the save too.
      const others = body.closures.filter((entry: { closureId: string }) => entry.closureId !== storeId);
      const listed = body.closures.find((entry: { closureId: string }) => entry.closureId === storeId) ?? { ...body.closures[0], closureId: storeId };
      return Response.json({ closures: [{ ...listed, ...corrected }, ...others], more: false });
    }
    if (init?.method === 'POST') {
      held += 1;
      readFails = readAfter === 'fails'; // The read right after the save.
      if (brings === 'nothing') return Response.json({});
      return Response.json({ closure: { ...body.closure, correctionsCount: brings === 'count' ? held : undefined, corrections: brings === 'empty' ? [] : undefined } });
    }
    return readFails ? Response.json({}, { status: 500 }) : Response.json({ closure: { ...body.closure, ...corrected } });
  });
  fireEvent.click(screen.getByTestId(`${row}-open`));
  await screen.findByTestId('closure-panel-correction-1');
  await waitFor(() => expect(shown(row)).toEqual(firstCount));

  held = 2; // Another till recounts it, and only the list is read again: the panel still knows one.
  for (const period of ['yesterday', 'today']) {
    const reads = fetchImpl.mock.calls.length;
    fireEvent.click(screen.getByTestId('closures-period'));
    fireEvent.click(await screen.findByTestId(`closures-period-${period}`));
    await waitFor(() => expect(fetchImpl.mock.calls.length).toBeGreaterThan(reads));
    await screen.findByTestId('earlier-closure-past-store');
  }
  await screen.findByTestId(row);
  await waitFor(() => expect(shown(row)).toEqual(secondCount));
  expect(screen.queryByTestId('closure-panel-correction-2')).toBeNull();

  await waitFor(() => {
    fireEvent.click(screen.getByTestId('closure-panel-recount'));
    expect(screen.getByTestId('recount-sheet')).toBeTruthy();
  });
  fireEvent.change(screen.getByTestId('recount-tender-cash'), { target: { value: '13.00' } });
  fireEvent.change(screen.getByTestId('recount-reason'), { target: { value: 'Again' } });
  await waitFor(() => {
    fireEvent.click(screen.getByTestId('recount-save'));
    expect(held).toBe(3);
  });
  if (readAfter === 'fails') {
    await screen.findByTestId('closure-panel-error');
    // The store holds three and the page has two of them, so neither count is shown.
    await waitFor(() => expect(shown(row)).toEqual(filedFigures));
    readFails = false;
    await waitFor(() => expect(screen.queryByTestId('recount-sheet')).toBeNull());
    fireEvent.click(screen.getByTestId('closure-panel-close'));
    fireEvent.click(screen.getByTestId(`${row}-open`));
  }
  await screen.findByTestId('closure-panel-correction-3');
  await waitFor(() => expect(shown(row)).toEqual(thirdCount));
});

it('a recount of one closure keeps the Corrected chip another one has from the list', async () => {
  const { fetchImpl } = await mount(18);
  const answer = fetchImpl.getMockImplementation()!;
  let saved = false;
  fetchImpl.mockImplementation(async (url, init) => {
    if (init?.method === 'POST') { saved = true; return Response.json({}); }
    const response = await answer(url, init);
    if (!String(url).includes('/registers/reg/closures?')) return response;
    const { closures } = await response.json();
    return Response.json({ closures: [{ ...closures[0], closureId: 'stored', correctionsCount: 1, corrections: undefined }, ...closures], more: false });
  });
  for (const period of ['yesterday', 'today']) {
    const reads = fetchImpl.mock.calls.length;
    fireEvent.click(screen.getByTestId('closures-period'));
    fireEvent.click(await screen.findByTestId(`closures-period-${period}`));
    await waitFor(() => expect(fetchImpl.mock.calls.length).toBeGreaterThan(reads));
  }
  await screen.findByTestId('closure-row-local-corrected');
  fireEvent.click(await screen.findByTestId('earlier-closure-earlier-recount'));
  await screen.findByTestId('closure-panel-figures');
  await waitFor(() => {
    fireEvent.click(screen.getByTestId('closure-panel-recount'));
    expect(screen.getByTestId('recount-sheet')).toBeTruthy();
  });
  fireEvent.change(screen.getByTestId('recount-tender-cash'), { target: { value: '13.00' } });
  fireEvent.change(screen.getByTestId('recount-reason'), { target: { value: 'Again' } });
  await waitFor(() => {
    fireEvent.click(screen.getByTestId('recount-save'));
    expect(saved).toBe(true);
  });
  await waitFor(() => expect(screen.queryByTestId('recount-sheet')).toBeNull());
  expect(screen.getByTestId('closure-row-local-corrected')).toBeTruthy();
});

it('V7: a pending close command offers no recount', async () => {
  await mount(16, true, 'pending');
  await screen.findByTestId('closure-row-applied');
  expect(screen.queryByTestId('closure-row-applied-recount')).toBeNull();
});

it('V8: closing the store panel removes it', async () => {
  await mount(16);
  fireEvent.click(screen.getByTestId('earlier-closure-earlier-recount'));
  await screen.findByTestId('closure-panel');
  fireEvent.click(screen.getByTestId('closure-panel-close'));
  expect(screen.queryByTestId('closure-panel')).toBeNull();
});

it('the file marks an earlier row Corrected when only its panel has read the correction', async () => {
  await mount(16);
  const inFile = () => {
    fireEvent.click(screen.getByTestId('closures-export'));
    const [head, ...rows] = vi.mocked(downloadCsv).mock.lastCall![1].split('\r\n').map((line) => line.slice(1, -1).split('","'));
    return rows.filter((cells) => cells[head.indexOf('Status')] === 'Corrected').map((cells) => cells[head.indexOf('Closure')]);
  };
  expect(screen.queryByTestId('earlier-closure-earlier-corrected')).toBeNull();
  expect(inFile()).toEqual([]);
  fireEvent.click(screen.getByTestId('earlier-closure-earlier-open'));
  await screen.findByTestId('earlier-closure-earlier-corrected');
  // The button takes its new press handler in an effect, after the row is drawn.
  await waitFor(() => expect(inFile()).toEqual(['1']));
});

it('V9: an earlier row that renders last still opens the store panel when pressed at once', async () => {
  await mount(16, true, undefined, 300);
  fireEvent.click(screen.getByTestId('earlier-closure-earlier-recount'));
  expect(await screen.findByTestId('closure-panel')).toBeTruthy();
  expect(screen.getByTestId('closure-panel-scope').textContent).toBe(panelLine('Ben'));
});

it('V10: Recount on an earlier row this device closed prints its frozen local closure', async () => {
  vi.mocked(printClosure).mockClear();
  await mount(16, true, undefined, 0, true, true);
  fireEvent.click(screen.getByTestId('earlier-closure-earlier-recount'));
  await screen.findByTestId('closure-panel-figures');
  fireEvent.click(await screen.findByTestId('closure-panel-print'));
  expect(printClosure).toHaveBeenCalledTimes(1);
  expect(printClosure).toHaveBeenCalledWith(expect.objectContaining({ id: 'local-earlier' }), 'EUR', { name: 'Shop', address: undefined }, true);
});

/** #2217. Own closure of today: the till expected €100.00, the store €105.00. `past` is an earlier one both hold, `unsent` is not at the store yet. */
async function mountJudged({ list = {}, answer = {}, online = true }: { list?: object; answer?: object; online?: boolean } = {}) {
  const session = { baseUrl: 'https://judged.test', email: 'admin@store.test', token: 'token', capabilities: { pluginContract: 40, orderCreate: 1 } };
  const store = await openOrderStore(session.baseUrl), { closures } = registerCollections(store.orders);
  await closures.find().remove();
  vi.mocked(printClosure).mockClear();
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders } as ReturnType<typeof useOutboxContext>);
  vi.mocked(useNetworkOnline).mockReturnValue(online);
  const today = localDay(new Date()), yesterday = dayBefore(today);
  const filed = (id: string, number: number, day: string, expected: number, counted: number, fields: Partial<Closure> = {}): Closure => ({ id, number,
    session_id: id, register_id: 'reg', store_key: session.baseUrl, business_day: day, opened_at: new Date(`${day}T08:05:00`).toISOString(),
    closed_at: new Date(`${day}T17:30:00`).toISOString(), till_expected: { cash: expected }, expected: { cash: expected }, counted: { cash: counted },
    variance: { cash: counted - expected }, period_sales_total_minor: 0, period_refunds_total_minor: 0, perpetual_sales_total_minor: 0,
    perpetual_refunds_total_minor: 0, unsynced_count: 0, unsynced_total_minor: 0, software_version: 'test', breakdowns: {}, order_ids: [],
    movement_ids: [], print_count: 0, ...fields });
  const own = filed('own', 2, today, 10000, 9800, { server_closure_id: 'store-own', breakdowns: { opening_float: { expected_minor: 1000, counted_minor: 1000 } } });
  const past = filed('past', 1, yesterday, 20000, 19900, { server_closure_id: 'store-past' });
  await closures.bulkUpsert([own, past, filed('unsent', 3, today, 5000, 5080)]);
  const sent = (row: Closure, fields: object) => ({ closureId: row.server_closure_id, sessionId: row.id, registerId: 'reg', number: row.number,
    openedAt: row.opened_at, closedAt: row.closed_at, businessDay: row.business_day, periodSalesTotalMinor: 0, tillExpected: row.till_expected,
    counted: row.counted, unsyncedCount: 0, correctionsCount: 0, corrections: [], ...fields });
  /** What the store answers about `own`: in the list, when opened, and to a saved recount. */
  const says: { list: object; opened: object | null; saved: object } = { list, opened: answer, saved: {} };
  // A second read of the list has one more closure, without figures, so a test can see that it arrived.
  let newest = false;
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).includes('/registers/reg/closures?')) return Response.json({ more: false,
      closures: [...(newest ? [sent(past, { closureId: 'store-newest', number: 9, tillExpected: undefined, counted: undefined })] : []), sent(own, says.list), sent(past, { expected: { cash: 20230 }, variance: { cash: -330 } })] });
    if (init?.method === 'POST') return Response.json({ closure: sent(own, says.saved) });
    if (String(url).endsWith('/store-past')) return Response.json({ closure: sent(past, { expected: { cash: 20230 }, variance: { cash: -330 } }) });
    return says.opened ? Response.json({ closure: sent(own, says.opened) }) : Response.json({}, { status: 500 });
  });
  vi.stubGlobal('fetch', fetchImpl);
  const register = { session: null, expected: {}, salesCount: 0, blind: true } as RegisterContextValue['register'];
  const tree = () => <SessionProvider><ClosuresView session={session} registers={[{ id: 'reg', name: 'Till' }]} register={register}
    boundRegisterId="reg" ctx={closureContext('EUR', { name: 'Shop' })} currency="EUR" storeName="Shop" today={today} onBack={vi.fn()} />
    <PortalHost /></SessionProvider>;
  const view = render(tree());
  await screen.findByTestId('closure-row-unsent');
  await screen.findByTestId(online ? 'earlier-closure-store-past' : 'earlier-closures-offline');
  const texts = (...ids: string[]) => ids.map((id) => screen.getByTestId(id).textContent);
  const cells = (row: string) => texts(`${row}-expected`, `${row}-counted`, `${row}-variance`);
  const line = (number: string) => {
    fireEvent.click(screen.getByTestId('closures-export'));
    const [head, ...lines] = vi.mocked(downloadCsv).mock.lastCall![1].split('\r\n').map((text) => text.slice(1, -1).split('","'));
    const found = lines.find((values) => values[head.indexOf('Closure')] === number)!;
    return ['Expected (cash)', 'Counted (cash)', 'Variance (cash)'].map((name) => found[head.indexOf(name)]);
  };
  return { says, cells, line, own, past,
    page: () => ({ row: cells('closure-row-own'), day: texts(`closures-table-day-${today}-total`)[0],
      cards: texts('closures-stat-discrepancy-value', 'closures-stat-activity-value'), file: line('2') }),
    stored: async (id: string) => (await closures.findOne(id).exec())!.toJSON(),
    saves: () => fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST').length,
    open: async (row: string) => {
      await waitFor(() => { fireEvent.click(screen.getByTestId(`${row}-open`)); expect(screen.getByTestId('closure-panel')).toBeTruthy(); });
      await screen.findByTestId('closure-panel-figures');
    },
    readListAgain: async () => {
      const lists = () => fetchImpl.mock.calls.filter(([url]) => String(url).includes('/registers/reg/closures?')).length, before = lists();
      newest = true;
      for (const connected of [false, true]) { vi.mocked(useNetworkOnline).mockReturnValue(connected); view.rerender(tree()); }
      await waitFor(() => expect(lists()).toBe(before + 1));
      await screen.findByTestId('earlier-closure-store-newest');
    } };
}
const judged = { expected: { cash: 10500 }, variance: { cash: -700 } };
const recountedTo99 = { ...judged, correctionsCount: 1, corrections: [{ ...recounts[0], figures: { counted: { cash: 9900 } } }] };
const tillsFigures = { row: ['€100.00', '€98.00', '−€2.00'], day: '€148.80 counted · €1.20 short', cards: ['−€4.50', '+€90.00'], file: ['100.00', '98.00', '2.00 short'] };
const storesFigures = { row: ['€105.00', '€98.00', '−€7.00'], day: '€148.80 counted · €6.20 short', cards: ['−€9.50', '+€95.00'], file: ['105.00', '98.00', '7.00 short'] };
const recountedFigures = { row: ['€105.00', '€99.00', '−€6.00'], day: '€149.80 counted · €5.20 short', cards: ['−€8.50', '+€95.00'], file: ['105.00', '99.00', '6.00 short'] };

it("rows 2, 6 and 11: the store's expected amount from the list counts everywhere, and a closure it does not hold keeps the till's", async () => {
  const { page, cells, line } = await mountJudged({ list: judged });
  await waitFor(() => expect(page()).toEqual(storesFigures));
  expect([cells('earlier-closure-store-past'), line('1')]).toEqual([['€202.30', '€199.00', '−€3.30'], ['202.30', '199.00', '3.30 short']]);
  expect([cells('closure-row-unsent'), line('3')]).toEqual([['€50.00', '€50.80', '+€0.80'], ['50.00', '50.80', '0.80 over']]);
});

it("row 7: a recount comes on top of the store's figures", async () => {
  const { page } = await mountJudged({ list: recountedTo99 });
  await waitFor(() => expect(page()).toEqual(recountedFigures));
});

it("rows 8, 9 and 10: without it in the list the till's figures stand until the closure is opened, and a later list does not bring them back", async () => {
  const { page, open, says, readListAgain } = await mountJudged({ answer: judged });
  await waitFor(() => expect(page()).toEqual(tillsFigures));
  await open('closure-row-own');
  await waitFor(() => expect(page()).toEqual(storesFigures));
  fireEvent.click(screen.getByTestId('closure-panel-close'));
  await readListAgain();
  // The newest closure has no figures, so each Export draws its note again. `waitFor` tries again on every change of
  // the page and would never end on a wrong figure; `vi.waitFor` tries by the clock.
  await vi.waitFor(() => expect(page()).toEqual(storesFigures));
});

it("an opened closure without the store's own expected amount does not undo the list's", async () => {
  const { page, open } = await mountJudged({ list: judged });
  await waitFor(() => expect(page()).toEqual(storesFigures));
  await open('closure-row-own');
  await waitFor(() => expect(page()).toEqual(storesFigures));
});

it("the answer to a saved recount brings the store's figures too", async () => {
  const { page, open, says, saves } = await mountJudged();
  await open('closure-row-own');
  Object.assign(says, { saved: recountedTo99, opened: null });
  await waitFor(() => { fireEvent.click(screen.getByTestId('closure-panel-recount')); expect(screen.getByTestId('recount-sheet')).toBeTruthy(); });
  fireEvent.change(screen.getByTestId('recount-tender-cash'), { target: { value: '99.00' } });
  fireEvent.change(screen.getByTestId('recount-reason'), { target: { value: 'Again' } });
  await waitFor(() => { fireEvent.click(screen.getByTestId('recount-save')); expect(saves()).toBe(1); });
  await screen.findByTestId('closure-panel-error');
  await waitFor(() => expect(page()).toEqual(recountedFigures));
});

it("row 11: offline the till's own figures stand", async () => {
  const { page } = await mountJudged({ list: judged, online: false });
  // Without the store's list the cards show no sum, as before.
  await waitFor(() => expect(page()).toEqual({ ...tillsFigures, cards: ['—', '—'] }));
});

it('row 15: the printed report of rows 2 and 6 is the closure as filed', async () => {
  const { page, open, own, past, stored } = await mountJudged({ list: judged, answer: judged });
  await waitFor(() => expect(page()).toEqual(storesFigures));
  for (const [row, filed] of [['closure-row-own', own], ['earlier-closure-store-past', past]] as const) {
    await open(row);
    const { id, till_expected, expected, counted, variance } = filed;
    await waitFor(() => {
      fireEvent.click(screen.getByTestId('closure-panel-print'));
      expect(vi.mocked(printClosure).mock.lastCall![0]).toMatchObject({ id, till_expected, expected, counted, variance });
    });
    expect(await stored(id)).toMatchObject(filed);
    fireEvent.click(screen.getByTestId('closure-panel-close'));
  }
});

/** #2235. One recount of the closure is at the store, and the open sheet is filled in for a second one. `gates` holds back the answers in `waits`. */
async function secondRecount({ row, storeId, panelKnows = 1 }: { row: string; storeId: string; panelKnows?: number }) {
  const { fetchImpl, rerender } = await mount(41);
  type Kind = 'list' | 'panel' | 'save';
  const asked: Kind[] = [], waits = new Set<Kind>(), fails = new Set<Kind>();
  const gates: Record<Kind, (() => void)[]> = { list: [], panel: [], save: [] };
  const says = { held: panelKnows, save: 'both' as 'both' | 'unreadable' | 'lost' | 'lost, recorded later' | 'refused' };
  const answer = fetchImpl.getMockImplementation()!;
  fetchImpl.mockImplementation(async (url, init) => {
    const kind = String(url).includes('/registers/reg/closures?') ? 'list' : init?.method === 'POST' ? 'save' : 'panel';
    asked.push(kind);
    if (kind === 'save' && ['both', 'unreadable', 'lost'].includes(says.save)) says.held = 2;
    const { held, save } = says; // What the store knows when it is asked.
    if (waits.has(kind)) await new Promise<void>((resolve) => { gates[kind].push(resolve); });
    if (kind === 'save' && save === 'refused') return Response.json({ code: 'approval_required' }, { status: 409 });
    if (kind === 'save' && save.startsWith('lost')) throw new TypeError('Failed to fetch');
    if (kind === 'save' && save === 'unreadable') return Response.json({});
    if (fails.has(kind)) return Response.json({}, { status: 500 });
    const body = await (await answer(url, init)).json(), corrected = { correctionsCount: held, corrections: recounts.slice(0, held) };
    if (kind !== 'list') return Response.json({ closure: { ...body.closure, ...(String(url).includes(`/closures/${storeId}`) ? corrected : {}) } });
    const others = body.closures.filter((entry: { closureId: string }) => entry.closureId !== storeId);
    return Response.json({ closures: [{ ...body.closures[0], closureId: storeId, ...corrected }, ...others], more: false });
  });
  fireEvent.click(screen.getByTestId(`${row}-open`));
  await screen.findByTestId('closure-panel-figures');
  await waitFor(() => expect(shown(row)).toEqual(panelKnows ? firstCount : { ...filedFigures, chip: undefined, file: [] }));
  says.held = 1; // Without a correction in the panel, another till recounts it now.
  const times = (kind: Kind) => asked.filter((entry) => entry === kind).length;
  return { says, waits, fails, gates, times,
    keys: () => fetchImpl.mock.calls.flatMap(([, init]) => init?.method === 'POST' ? [JSON.parse(String(init.body)).correctionId] : []),
    settle: () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); }),
    /** Offline and online again: the list is asked for, and its answer waits. */
    startListRead: async () => {
      waits.add('list');
      for (const online of [false, true]) { vi.mocked(useNetworkOnline).mockReturnValue(online); rerender(); }
      await waitFor(() => expect(gates.list).toHaveLength(1));
    },
    save: async () => {
      await waitFor(() => { fireEvent.click(screen.getByTestId('closure-panel-recount')); expect(screen.getByTestId('recount-sheet')).toBeTruthy(); });
      fireEvent.change(screen.getByTestId('recount-tender-cash'), { target: { value: '12.00' } });
      fireEvent.change(screen.getByTestId('recount-reason'), { target: { value: 'Again' } });
      await waitFor(() => { fireEvent.click(screen.getByTestId('recount-save')); expect(times('save')).toBe(1); });
    } };
}
const ownAndStore = [
  { kind: 'own', row: 'closure-row-local', storeId: 'stored', other: 'earlier-closure-earlier' },
  { kind: 'store', row: 'earlier-closure-earlier', storeId: 'earlier', other: 'closure-row-local' },
];

it.each(ownAndStore.flatMap((closure) => [
  { ...closure, panelKnows: 1, second: 'is still open', shows: filedFigures },
  { ...closure, panelKnows: 0, second: 'is still open', shows: filedFigures },
  { ...closure, panelKnows: 1, second: 'brings both', shows: secondCount },
  { ...closure, panelKnows: 0, second: 'brings both', shows: secondCount },
]))('#2235 rows 1 and 2: a list asked for before an unreadable recount is dropped ($kind row, the panel knew $panelKnows, the second read $second)', async ({ second, shows, ...closure }) => {
  const { says, fails, gates, startListRead, save, settle } = await secondRecount(closure);
  await startListRead();
  says.save = 'unreadable';
  fails.add('panel');
  await save();
  await screen.findByTestId('closure-panel-error');
  await settle();
  gates.list[0]();
  await settle();
  if (second === 'brings both') gates.list[1]?.();
  await settle();
  expect(shown(closure.row)).toEqual(shows);
  expect(gates.list).toHaveLength(2);
});

it.each(ownAndStore)('#2235 row 3: when the second read of the list fails too, the filed figures stand beside Retry ($kind row)', async (closure) => {
  const { says, fails, save, times } = await secondRecount(closure);
  const lists = times('list');
  says.save = 'unreadable';
  fails.add('panel').add('list');
  await save();
  await screen.findByTestId('earlier-closures-retry');
  await screen.findByTestId('closure-panel-error');
  await waitFor(() => expect(shown(closure.row)).toEqual(filedFigures));
  expect(times('list')).toBe(lists + 1);
});

it.each(ownAndStore)('#2235 row 4: a recount whose answer is lost shows its error at once and reads the closure again ($kind row)', async (closure) => {
  const { says, waits, gates, save, times } = await secondRecount(closure);
  const lists = times('list');
  says.save = 'lost';
  waits.add('panel');
  await save();
  expect((await screen.findByTestId('recount-error')).textContent).toBe('Recount failed. Try again.');
  expect(shown(closure.row)).toEqual(firstCount);
  gates.panel[0]?.();
  await waitFor(() => expect(shown(closure.row)).toEqual(secondCount));
  expect(screen.getByTestId('recount-sheet')).toBeTruthy();
  expect(screen.getByTestId('recount-error').textContent).toBe('Recount failed. Try again.');
  expect(times('list')).toBe(lists);
});

it.each(ownAndStore)('#2235 row 5: a read before the store has recorded it changes nothing, and Save again sends the same id ($kind row)', async (closure) => {
  const { says, save, settle, times, keys } = await secondRecount(closure);
  const reads = times('panel');
  says.save = 'lost, recorded later';
  await save();
  await screen.findByTestId('recount-error');
  await settle();
  expect(times('panel')).toBe(reads + 1);
  expect(shown(closure.row)).toEqual(firstCount);
  says.save = 'both';
  await waitFor(() => { fireEvent.click(screen.getByTestId('recount-save')); expect(times('save')).toBe(2); });
  await waitFor(() => expect(shown(closure.row)).toEqual(secondCount));
  expect(keys()).toEqual([expect.any(String), keys()[0]]);
});

it.each(ownAndStore)('#2235 rows 6 and 7: a readable answer and a refusal read nothing extra ($kind row)', async (closure) => {
  const { says, save, settle, times } = await secondRecount(closure);
  const lists = times('list'), reads = times('panel');
  says.save = 'refused';
  await save();
  await screen.findByTestId('recount-error');
  await settle();
  expect([times('list'), times('panel')]).toEqual([lists, reads]);
  expect(shown(closure.row)).toEqual(firstCount);
  cleanup();
  await closeOrderStores();

  const readable = await secondRecount(closure), before = readable.times('list');
  await readable.save();
  await waitFor(() => expect(shown(closure.row)).toEqual(secondCount));
  await readable.settle();
  expect(readable.times('list')).toBe(before);
});

it.each(ownAndStore.flatMap((closure) => [{ ...closure, open: 'no' }, { ...closure, open: "another closure's" }]))(
  '#2235 row 8: a recount that fails with $open panel open reads nothing ($kind row)', async ({ open, other, ...closure }) => {
    const { says, waits, gates, save, settle, times } = await secondRecount(closure);
    says.save = 'lost';
    waits.add('save');
    await save();
    fireEvent.click(screen.getByTestId('closure-panel-close'));
    expect(screen.queryByTestId('closure-panel')).toBeNull();
    if (open !== 'no') {
      fireEvent.click(screen.getByTestId(`${other}-open`));
      await screen.findByTestId('closure-panel-figures');
    }
    await settle();
    const before = [times('list'), times('panel')];
    gates.save[0]();
    await settle();
    expect([times('list'), times('panel')]).toEqual(before);
  });
