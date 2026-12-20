// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PortalHost } from '@tallyui/primitives';
import type { Closure } from '@tallyui/pos';
import { ClosuresView } from '../components/closures-view';
import { canPrintHtml, closureContext } from '../components/register-close';
import { printXReport } from '../lib/closure-print';
import { closeOrderStores, openOrderStore, registerCollections } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import type { RegisterContextValue } from '../lib/register-context';
import { localDay } from '../lib/reports';
import { SessionProvider } from '../lib/session-context';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('expo-router', () => ({ router: { push: vi.fn() }, usePathname: () => '/reports' }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn() }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: () => true }));
vi.mock('../components/register-close', async (importOriginal) => ({
  ...await importOriginal<typeof import('../components/register-close')>(), canPrintHtml: vi.fn(),
}));
vi.mock('../lib/closure-print', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/closure-print')>(), printXReport: vi.fn().mockResolvedValue(undefined),
}));

afterEach(async () => { cleanup(); await closeOrderStores(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

it.each([true, false])('offers Print on the open session, panel and closed session according to canPrintHtml (%s)', async (canPrint) => {
  vi.mocked(canPrintHtml).mockReturnValue(canPrint);
  const session = { baseUrl: 'https://closures-print.test', email: 'admin@store.test', token: 'token',
    capabilities: { pluginContract: 16, orderCreate: 1 } };
  const store = await openOrderStore(session.baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders } as ReturnType<typeof useOutboxContext>);
  const today = localDay(new Date()), timestamp = new Date().toISOString();
  const local: Closure = { id: 'local', session_id: 'session', register_id: 'reg', store_key: session.baseUrl, business_day: today,
    number: 2, opened_at: timestamp, closed_at: timestamp, counted: { cash: 1000 }, till_expected: { cash: 1000 },
    expected: { cash: 1000 }, variance: { cash: 0 }, period_sales_total_minor: 0, period_refunds_total_minor: 0,
    perpetual_sales_total_minor: 0, perpetual_refunds_total_minor: 0, unsynced_count: 0, unsynced_total_minor: 0,
    software_version: 'test', breakdowns: {}, order_ids: [], movement_ids: [], print_count: 0 };
  await registerCollections(store.orders).closures.bulkUpsert([{ ...local, server_closure_id: 'stored' }, { ...local, id: 'pending', number: 3 }]);
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) => {
    if (String(url).endsWith('/closures/stored')) {
      return Response.json({ closure: { closureId: 'stored', sessionId: 'session', registerId: 'reg', number: 2,
        openedAt: timestamp, closedAt: timestamp, businessDay: today, periodSalesTotalMinor: 0,
        tillExpected: { cash: 1000 }, counted: { cash: 1000 }, unsyncedCount: 0, correctionsCount: 0, corrections: [] } });
    }
    return Response.json({ closures: [], more: false });
  }));
  const register: Pick<RegisterContextValue['register'], 'session' | 'expected' | 'salesCount'> = {
    session: { id: 'live', register_id: 'reg', store_key: session.baseUrl, status: 'open', opened_at_gmt: timestamp, counted_float_minor: 1000 },
    expected: { cash: 1000 }, salesCount: 0,
  };
  render(<SessionProvider><ClosuresView session={session} registers={[{ id: 'reg', name: 'Till' }]} register={register as RegisterContextValue['register']}
    boundRegisterId="reg" ctx={closureContext('EUR', { name: 'Shop' })} currency="EUR" storeName="Shop" today={today} onBack={vi.fn()} />
    <PortalHost /></SessionProvider>);

  await screen.findByTestId('closures-open-session');
  if (canPrint) {
    fireEvent.click(screen.getByTestId('closures-open-session-print'));
    await waitFor(() => expect(printXReport).toHaveBeenCalledTimes(1));
  } else {
    expect(screen.queryByTestId('closures-open-session-print')).toBeNull();
  }

  fireEvent.click(await screen.findByTestId('closure-row-local-open'));
  await screen.findByTestId('closure-panel-figures');
  expect(screen.queryAllByTestId('closure-panel-print')).toHaveLength(canPrint ? 1 : 0);
  fireEvent.click(screen.getByTestId('closure-panel-close'));

  fireEvent.click(screen.getByTestId('closure-row-pending-open'));
  await screen.findByTestId('closure-sheet');
  expect(screen.queryAllByTestId('closure-print')).toHaveLength(canPrint ? 1 : 0);
});
