// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PortalHost } from '@tallyui/primitives';
import type { Session } from '../lib/session';
import { expiresPillLabel } from '../lib/coupon-filters';
import { useNetworkOnline } from '../lib/use-network-online';
import { setWindowWidth } from './window-width';
import CouponsScreen, { ADMIN_NOTE_TEXT, COUPONS_ERROR_TEXT, LOADING_COUPONS_TEXT, NO_COUPONS_TEXT, NO_FILTER_MATCH_TEXT, NO_MATCH_TEXT, PLUGIN_TOO_OLD_TEXT } from '../components/coupons-screen';

const { sessionState } = vi.hoisted(() => ({ sessionState: { session: null as Session | null, reportUnauthorized: vi.fn() } }));
vi.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), push: vi.fn(), dismissTo: vi.fn() }, usePathname: () => '/coupons',
  Stack: { Screen: () => null },
}));
vi.mock('../lib/session-context', () => ({ useSession: () => sessionState }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: vi.fn(() => true) }));
// Echo the list and button classes because react-native-web drops className without NativeWind.
vi.mock('react-native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-native')>();
  return { ...actual, ScrollView: (props: ComponentProps<typeof actual.ScrollView>) =>
    <actual.ScrollView {...props} dataSet={{ class: props.className ?? '', ...props.dataSet }} />,
  Pressable: (props: ComponentProps<typeof actual.Pressable>) =>
    <actual.Pressable {...props} dataSet={{ class: props.className ?? '', ...props.dataSet }} /> };
});

const save10 = { code: 'SAVE10', label: 'Ten off', type: 'percentage', value: 10, currency: null, endsAt: null };
const flat5 = { code: 'FLAT5', label: null, type: 'fixed', value: 500, currency: 'eur', endsAt: '2026-12-31T00:00:00.000Z' };
const listBody = (coupons: unknown[], truncated = false) => ({ coupons, limit: 100, truncated });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

let promotions: Array<() => Response | Promise<Response>>;
let info: () => Response;
const fetchStub = vi.fn<typeof fetch>();
const calls = () => fetchStub.mock.calls.map(([url]) => new URL(String(url)).pathname);
const promotionCalls = () => calls().filter((path) => path === '/tally/v1/promotions');

beforeEach(() => setWindowWidth(1024, 768));
beforeEach(() => {
  vi.mocked(useNetworkOnline).mockReturnValue(true);
  promotions = [];
  info = () => json({ contracts: {}, pluginContract: 8 });
  fetchStub.mockReset().mockImplementation(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === '/tally/v1/info') return info();
    if (path === '/tally/v1/promotions') return (promotions.shift() ?? (() => json(listBody([]))))();
    return json({}, 404);
  });
  vi.stubGlobal('fetch', fetchStub);
  sessionState.session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't',
    capabilities: { orderCreate: 9, pluginContract: 8 } as Session['capabilities'] };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
async function mount(...answers: Array<() => Response | Promise<Response>>) {
  promotions.push(...answers);
  render(<><CouponsScreen /><PortalHost /></>);
  await settle();
}
const rows = () => Array.from(document.querySelectorAll('[data-testid^="coupon-row-"]')).map((row) => row.getAttribute('data-testid'));
const cell = (code: string, name: string) => screen.getByTestId(`coupon-cell-${code}-${name}`).textContent;
const footer = () => screen.getByTestId('coupons-count').textContent;
const search = (value: string) => fireEvent.change(screen.getByTestId('coupons-search'), { target: { value } });

describe('CouponsScreen', () => {
  it('shows the Offline mark before the search while offline', async () => {
    vi.mocked(useNetworkOnline).mockReturnValue(false);
    await mount();
    const mark = screen.getByTestId('coupons-offline');
    expect(mark.textContent).toBe('Offline');
    expect(mark.compareDocumentPosition(screen.getByTestId('coupons-search')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('hides the Offline mark while online', async () => {
    await mount();
    expect(screen.queryByTestId('coupons-offline')).toBeNull();
  });

  it('puts the table in a bordered card on a wide window', async () => {
    await mount(() => json(listBody([save10])));
    const card = within(screen.getByTestId('coupons-table-card'));
    expect(within(card.getByTestId('coupons-table')).getByTestId('coupon-row-SAVE10')).toBeTruthy();
    expect(card.queryByTestId('coupons-footer')).toBeNull();
  });

  it('keeps the heads in the card on a no-match', async () => {
    await mount(() => json(listBody([save10])));
    search('zzz');
    const card = within(screen.getByTestId('coupons-table-card'));
    expect(card.getByRole('columnheader', { name: 'Code' })).toBeTruthy();
    expect(card.getByTestId('coupons-no-match')).toBeTruthy();
    expect(card.getByTestId('coupons-clear-search')).toBeTruthy();
  });

  it('shows the error and Retry inside the card', async () => {
    await mount(() => json({}, 500));
    const card = within(screen.getByTestId('coupons-table-card'));
    expect(card.getByTestId('coupons-error')).toBeTruthy();
    expect(card.getByTestId('coupons-retry')).toBeTruthy();
  });

  it('has no card on a phone', async () => {
    setWindowWidth(390, 844);
    await mount(() => json(listBody([save10])));
    expect(screen.getByTestId('coupons-phone-list')).toBeTruthy();
    expect(screen.queryByTestId('coupons-table-card')).toBeNull();
  });

  const inactive = { ...save10, id: 'promo_1', status: 'inactive', startsAt: null, usage: { used: 1, limit: 100 }, usable: false };
  const contract17 = () => {
    sessionState.session!.capabilities!.pluginContract = 17;
    info = () => json({ contracts: {}, pluginContract: 17 });
  };

  it.each([31, 8, 17, 33])('C1/C2 first read on contract %i reports a 401 and offers Retry', async contract => {
    sessionState.session!.capabilities!.pluginContract = contract;
    await mount(() => json({}, 401));
    expect(sessionState.reportUnauthorized).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('coupons-error').textContent).toBe(COUPONS_ERROR_TEXT);
    expect(screen.getByTestId('coupons-retry').textContent).toBe('Retry');
    expect(screen.queryByTestId('coupons-loading')).toBeNull();
  });

  it('C7 ignores a 401 after the area closes', async () => {
    let finish!: (response: Response) => void;
    await mount(() => new Promise(resolve => { finish = resolve; }));
    cleanup();
    await act(async () => { finish(json({}, 401)); });
    expect(sessionState.reportUnauthorized).not.toHaveBeenCalled();
  });

  describe('coupon pages', () => {
    const coupons = Array.from({ length: 150 }, (_, i) => ({ ...inactive, id: `promo_${i}`, code: `CODE${i}` }));
    const page = (items: unknown[], count = items.length, offset = 0, truncated = false) =>
      json({ ...listBody(items, truncated), count, offset });
    const first = () => page(coupons.slice(0, 100), 150);
    const url = 'https://store.test/tally/v1/promotions?all=true&limit=100&offset=';
    const urls = () => fetchStub.mock.calls.map(([url]) => url);
    const more = () => screen.getByTestId('coupons-load-more');
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

    beforeEach(() => { sessionState.session!.capabilities!.pluginContract = 33; });
    afterEach(() => { vi.useRealTimers(); });

    it.each(['503', 'rejected fetch'])('keeps both pages on %s and continues from their offset', async failure => {
      const failed = () => failure === '503' ? json({}, 503) : Promise.reject(new Error('offline'));
      await mount(() => page([coupons[0]], 1234, 0, true), () => page([coupons[1]], 1234, 1, true),
        failed, () => page([coupons[2]], 1234, 2), () => page([inactive]));
      fireEvent.click(more());
      await settle();
      screen.getByTestId('coupons-list').scrollTop = 500;
      fireEvent.click(screen.getByTestId('coupons-refresh'));
      await settle();
      const toast = within(screen.getByTestId('coupons-refresh-failed'));
      expect(toast.getByText("Couldn't refresh.")).toBeTruthy();
      expect(toast.getByText('The list is unchanged. Check your connection and try again.')).toBeTruthy();
      expect(rows()).toEqual(['coupon-row-CODE0', 'coupon-row-CODE1']);
      expect(footer()).toBe(`Showing 2 of ${(1234).toLocaleString()}+`);
      expect(screen.getByTestId('coupons-list').scrollTop).toBe(500);
      fireEvent.click(more());
      await settle();
      expect(urls()).toEqual([url + '0', url + '1', url + '0', url + '2']);
      expect(rows()).toContain('coupon-row-CODE2');
      expect(screen.getByTestId('coupons-refresh-failed')).toBeTruthy();
      fireEvent.click(screen.getByTestId('coupons-refresh'));
      expect(screen.queryByTestId('coupons-refresh-failed')).toBeNull();
      await settle();
      expect(rows()).toEqual(['coupon-row-SAVE10']);
    });

    it.each(['new search', 'empty refresh'])('offers Retry with no rows or toast on a failed %s', async action => {
      await mount(() => page(action === 'new search' ? [inactive] : []), () => json({}, 503));
      vi.useFakeTimers();
      if (action === 'new search') search('new');
      else fireEvent.click(screen.getByTestId('coupons-refresh'));
      await advance(300);
      expect(screen.getByTestId('coupons-retry')).toBeTruthy();
      expect(rows()).toEqual([]);
      expect(screen.queryByTestId('coupons-refresh-failed')).toBeNull();
    });

    it.each(['', 'sale'])('treats Clear and Refresh as a refresh only for empty text (query "%s")', async query => {
      await mount(() => page([inactive]));
      if (query) {
        promotions.push(() => page([inactive]));
        vi.useFakeTimers();
        search(query);
        await advance(300);
        vi.useRealTimers();
      }
      promotions.push(() => json({}, 503));
      fireEvent.contextMenu(screen.getByTestId('coupons-refresh'));
      fireEvent.click(screen.getByTestId('coupons-clear-refresh'));
      await settle();
      expect(rows()).toEqual(query ? [] : ['coupon-row-SAVE10']);
      expect(!!screen.queryByTestId('coupons-retry')).toBe(!!query);
      expect(!!screen.queryByTestId('coupons-refresh-failed')).toBe(!query);
    });

    it('keeps the filtered no-match view and shows the failed refresh over it', async () => {
      await mount(() => page([inactive]), () => json({}, 503));
      fireEvent.click(screen.getByTestId('coupons-filter-status'));
      fireEvent.click(screen.getByTestId('coupons-filter-status-active'));
      fireEvent.click(screen.getByTestId('coupons-refresh'));
      await settle();
      expect(screen.getByTestId('coupons-no-match').textContent).toBe(NO_FILTER_MATCH_TEXT);
      expect(footer()).toBe('Showing 0 of 1');
      expect(screen.getByTestId('coupons-refresh-failed')).toBeTruthy();
    });

    it('ignores a refresh failure after new text is typed, even during the debounce', async () => {
      let finish!: (response: Response) => void;
      await mount(() => page([inactive]), () => new Promise(resolve => { finish = resolve; }), () => page([coupons[0]]));
      vi.useFakeTimers();
      fireEvent.click(screen.getByTestId('coupons-refresh'));
      search('code');
      await act(async () => { finish(json({}, 503)); });
      expect(screen.queryByTestId('coupons-refresh-failed')).toBeNull();
      expect(rows()).toEqual(['coupon-row-SAVE10']);
      await advance(300);
      expect(rows()).toEqual(['coupon-row-CODE0']);
    });

    describe('loading on scroll', () => {
      const start = () => page([coupons[0]], 3);
      const second = () => page([coupons[1]], 3, 1);
      const third = () => page([coupons[2]], 3, 2);
      const sizeList = (height: number) => {
        Object.defineProperties(screen.getByTestId('coupons-list'), {
          offsetHeight: { configurable: true, value: 400 },
          scrollHeight: { configurable: true, value: height },
        });
      };
      const scrollTo = (scrollTop: number) => {
        vi.advanceTimersByTime(16);
        fireEvent.scroll(screen.getByTestId('coupons-list'), { target: { scrollTop } });
      };

      it('D1 reads once per displayed page and appends the next rows', async () => {
        let finish!: (response: Response) => void;
        await mount(start, () => new Promise(resolve => { finish = resolve; }), third);
        vi.useFakeTimers();
        sizeList(1000);
        act(() => {
          scrollTo(561);
          scrollTo(570);
        });
        scrollTo(600);
        expect(urls()).toEqual([url + '0', url + '1']);
        await act(async () => { finish(second()); });
        expect(rows()).toEqual(['coupon-row-CODE0', 'coupon-row-CODE1']);
        sizeList(1500);
        await act(async () => { scrollTo(1100); });
        expect(urls()).toEqual([url + '0', url + '1', url + '2']);
        expect(rows()).toEqual(['coupon-row-CODE0', 'coupon-row-CODE1', 'coupon-row-CODE2']);
      });

      it('D2 ignores distant, upward and top-reset scrolls', async () => {
        await mount(start);
        vi.useFakeTimers();
        sizeList(1500);
        scrollTo(600);
        scrollTo(1050);
        expect(urls()).toEqual([url + '0']);
        sizeList(1000);
        scrollTo(580);
        sizeList(400);
        scrollTo(0);
        expect(urls()).toEqual([url + '0']);
      });

      it('D3 waits for a button retry after a page error, then resumes on scroll', async () => {
        await mount(start, () => json({}, 503), second, third);
        vi.useFakeTimers();
        sizeList(1000);
        await act(async () => { scrollTo(561); });
        expect(screen.getByTestId('coupons-load-more-error').textContent).toBe(COUPONS_ERROR_TEXT);
        fireEvent.click(screen.getByTestId('coupons-filter-status'));
        fireEvent.click(screen.getByTestId('coupons-filter-status-inactive'));
        scrollTo(580);
        expect(urls()).toEqual([url + '0', url + '1']);
        await act(async () => { fireEvent.click(more()); });
        expect(rows()).toEqual(['coupon-row-CODE0', 'coupon-row-CODE1']);
        expect(screen.queryByTestId('coupons-load-more-error')).toBeNull();
        sizeList(1500);
        await act(async () => { scrollTo(1100); });
        expect(urls()).toEqual([url + '0', url + '1', url + '1', url + '2']);
      });

      it('D4 waits for refresh and for the typed search to answer', async () => {
        let finish!: (response: Response) => void;
        const held = () => new Promise<Response>(resolve => { finish = resolve; });
        await mount(start, held, held, second);
        vi.useFakeTimers();
        sizeList(1000);
        fireEvent.click(screen.getByTestId('coupons-refresh'));
        scrollTo(561);
        expect(urls()).toEqual([url + '0', url + '0']);
        await act(async () => { finish(start()); });
        search('code');
        scrollTo(570);
        expect(urls()).toEqual([url + '0', url + '0']);
        await advance(300);
        scrollTo(580);
        expect(urls()).toEqual([url + '0', url + '0', url + '0&q=code']);
        await act(async () => { finish(start()); });
        await act(async () => { scrollTo(590); });
        expect(urls()).toEqual([url + '0', url + '0', url + '0&q=code', url + '1&q=code']);
      });

      it('D5 ignores the end when the last page is showing', async () => {
        await mount(() => page([coupons[0]]));
        vi.useFakeTimers();
        sizeList(1000);
        scrollTo(600);
        expect(urls()).toEqual([url + '0']);
      });

      it('D6 waits for input when the first page is short or filters hide every row', async () => {
        let finish!: (response: Response) => void;
        await mount(() => new Promise(resolve => { finish = resolve; }));
        sizeList(200);
        vi.useFakeTimers();
        await act(async () => { finish(start()); });
        await advance(300);
        expect(rows()).toEqual(['coupon-row-CODE0']);
        expect(urls()).toEqual([url + '0']);
        fireEvent.click(screen.getByTestId('coupons-filter-status'));
        fireEvent.click(screen.getByTestId('coupons-filter-status-active'));
        await advance(300);
        expect(rows()).toEqual([]);
        expect(more().textContent).toBe('Load more');
        expect(urls()).toEqual([url + '0']);
      });

      it('D7 reports a scroll 401 once and keeps the displayed rows', async () => {
        await mount(start, () => json({}, 401));
        vi.useFakeTimers();
        sizeList(1000);
        await act(async () => { scrollTo(561); });
        scrollTo(580);
        expect(urls()).toEqual([url + '0', url + '1']);
        expect(sessionState.reportUnauthorized).toHaveBeenCalledTimes(1);
        expect(rows()).toEqual(['coupon-row-CODE0']);
        expect(more().textContent).toBe('Load more');
      });

      it('D8 loads on scroll again after a Refresh answered with 401 replaced a page read', async () => {
        await mount(start, () => new Promise<Response>(() => {}), () => json({}, 401), second);
        vi.useFakeTimers();
        sizeList(1000);
        await act(async () => { scrollTo(561); });
        expect(more().textContent).toBe('Loading…');
        await act(async () => { fireEvent.click(screen.getByTestId('coupons-refresh')); });
        expect(rows()).toEqual(['coupon-row-CODE0']);
        await act(async () => { scrollTo(580); });
        expect(urls()).toEqual([url + '0', url + '1', url + '0', url + '1']);
        expect(rows()).toEqual(['coupon-row-CODE0', 'coupon-row-CODE1']);
      });

      it('retries the interrupted scroll offset after a failed refresh', async () => {
        await mount(start, () => new Promise<Response>(() => {}), () => json({}, 503), second);
        vi.useFakeTimers();
        sizeList(1000);
        scrollTo(561);
        await act(async () => { fireEvent.click(screen.getByTestId('coupons-refresh')); });
        expect(rows()).toEqual(['coupon-row-CODE0']);
        await act(async () => { scrollTo(580); });
        expect(urls()).toEqual([url + '0', url + '1', url + '0', url + '1']);
        expect(rows()).toEqual(['coupon-row-CODE0', 'coupon-row-CODE1']);
        expect(screen.getByTestId('coupons-refresh-failed')).toBeTruthy();
      });
    });

    it('S1 loads 100 then appends the remaining 50 on demand', async () => {
      await mount(first, () => page(coupons.slice(100), 150, 100));
      expect(urls()).toEqual([url + '0']);
      expect(footer()).toBe('Showing 100 of 150');
      expect(more().textContent).toBe('Load more');
      fireEvent.click(more());
      expect(more().textContent).toBe('Loading…');
      expect(more().hasAttribute('disabled') || more().getAttribute('aria-disabled') === 'true').toBe(true);
      await settle();
      expect(urls()).toEqual([url + '0', url + '100']);
      expect(rows()).toEqual(coupons.map(coupon => `coupon-row-${coupon.code}`));
      expect(footer()).toBe('Showing 150 of 150');
      expect(screen.queryByTestId('coupons-load-more')).toBeNull();
    });

    describe('no match in the loaded rows', () => {
      const soFar = 'No matches so far. There are more coupons to load.';
      const noMatch = () => screen.getByTestId('coupons-no-match').textContent;
      const pickFixed = () => {
        fireEvent.click(screen.getByTestId('coupons-filter-type'));
        fireEvent.click(screen.getByTestId('coupons-filter-type-fixed'));
      };

      it.each([1024, 390])('says more can be loaded at %i px, and no match after the last page', async (width) => {
        setWindowWidth(width, 844);
        await mount(first, () => page(coupons.slice(100), 150, 100));
        pickFixed();
        expect(noMatch()).toBe(soFar);
        expect(screen.getByTestId('coupons-clear-filters').textContent).toBe('Clear filters');
        fireEvent.click(more());
        await settle();
        expect(noMatch()).toBe('No coupons match these filters');
        expect(screen.queryByTestId('coupons-load-more')).toBeNull();
      });

      it('says no match at once when one page is all there is', async () => {
        await mount(() => page([inactive]));
        pickFixed();
        expect(noMatch()).toBe('No coupons match these filters');
      });

      it('shows the match the next page brings', async () => {
        await mount(first, () => page([{ ...inactive, ...flat5, id: 'promo_flat' }], 101, 100));
        pickFixed();
        fireEvent.click(more());
        await settle();
        expect(rows()).toEqual(['coupon-row-FLAT5']);
        expect(screen.queryByTestId('coupons-no-match')).toBeNull();
      });

      it('with no readable row yet, offers Load more alone, and Clear search for a search', async () => {
        await mount(() => page([null], 2), () => page([null], 2));
        expect(noMatch()).toBe(soFar);
        expect(screen.queryByTestId('coupons-empty')).toBeNull();
        expect(screen.queryByTestId(/^coupons-clear-(filters|search)$/)).toBeNull();
        expect(more().textContent).toBe('Load more');
        vi.useFakeTimers();
        search('zzz');
        await advance(300);
        expect(noMatch()).toBe(soFar);
        expect(screen.getByTestId('coupons-clear-search')).toBeTruthy();
      });
    });

    it('C1 loads from offset 100 after dropping a malformed row on the first page', async () => {
      await mount(() => page([null, ...coupons.slice(1, 100)], 150), () => page(coupons.slice(100), 150, 100));
      expect(rows()).toHaveLength(99);
      expect(footer()).toBe('Showing 99 of 150');
      fireEvent.click(more());
      await settle();
      expect(urls()).toEqual([url + '0', url + '100']);
      expect(rows()).toEqual(coupons.slice(1).map(coupon => `coupon-row-${coupon.code}`));
      expect(screen.queryByTestId('coupons-load-more')).toBeNull();
    });

    it('C2 hides Load more after an empty second page even when the count is still 150', async () => {
      await mount(first, () => page([], 150, 100));
      fireEvent.click(more());
      await settle();
      expect(footer()).toBe('Showing 100 of 150');
      expect(screen.queryByTestId('coupons-load-more')).toBeNull();
    });

    it('S2 waits 300 ms after the last edit and keeps the server matches without a local search', async () => {
      await mount(() => page([inactive]), () => page([coupons[0]], 1, 0, true));
      vi.useFakeTimers();
      for (const value of ['s', 'su', 'sum', 'summ', 'summe']) {
        search(value);
        await advance(80);
      }
      search('summer');
      await advance(299);
      expect(urls()).toEqual([url + '0']);
      expect(rows()).toEqual(['coupon-row-SAVE10']);
      await advance(1);
      expect(urls()).toEqual([url + '0', url + '0&q=summer']);
      expect(rows()).toEqual(['coupon-row-CODE0']);
      expect(footer()).toBe('Showing 1 of 1+');
    });

    it('keeps the store total for matches and no matches, then restores the unsearched count', async () => {
      const all = () => page([inactive, coupons[0]], 30);
      await mount(all, () => page([inactive], 1), () => page([]), all);
      expect(footer()).toBe('Showing 2 of 30');
      vi.useFakeTimers();
      search('save');
      await advance(300);
      expect(footer()).toBe('Showing 1 of 30');
      expect(screen.queryByTestId('coupons-load-more')).toBeNull();
      search('zzz');
      await advance(300);
      expect(footer()).toBe('Showing 0 of 30');
      fireEvent.click(screen.getByTestId('coupons-clear-search'));
      await advance(300);
      expect(footer()).toBe('Showing 2 of 30');
    });

    it('keeps the plus from a truncated first page when the search is untruncated', async () => {
      await mount(() => page([inactive], 30, 0, true), () => page([inactive]));
      vi.useFakeTimers();
      search('save');
      await advance(300);
      expect(footer()).toBe('Showing 1 of 30+');
    });

    it.each([1024, 390])('dims the visible rows immediately until the search returns at %i px', async (width) => {
      setWindowWidth(width, 844);
      let finish!: (response: Response) => void;
      await mount(() => page([inactive]), () => new Promise<Response>(resolve => { finish = resolve; }));
      vi.useFakeTimers();
      search(' summer ');
      const line = screen.getByTestId('coupons-searching-line');
      const list = screen.getByTestId('coupons-list');
      expect(line.nextElementSibling).toBe(list);
      if (width === 1024) expect(screen.getByTestId('coupons-table-card').contains(line)).toBe(true);
      expect(list.getAttribute('data-class')).toContain('opacity-60');
      expect(rows()).toEqual(['coupon-row-SAVE10']);
      await advance(300);
      expect(screen.getByTestId('coupons-searching-line')).toBe(line);
      expect(rows()).toEqual(['coupon-row-SAVE10']);
      await act(async () => { finish(page([coupons[0]])); });
      expect(rows()).toEqual(['coupon-row-CODE0']);
      expect(screen.queryByTestId('coupons-searching-line')).toBeNull();
      expect(screen.getByTestId('coupons-list').getAttribute('data-class')).not.toContain('opacity-60');
    });

    it.each([
      { id: 'coupons-no-match', answer: () => page([]), message: NO_MATCH_TEXT('summer') },
      { id: 'coupons-error', answer: () => json({}, 503), message: COUPONS_ERROR_TEXT },
    ])('ends the pending search on $id', async ({ id, answer, message }) => {
      await mount(() => page([inactive]), answer);
      vi.useFakeTimers();
      search('summer');
      expect(screen.getByTestId('coupons-searching-line')).toBeTruthy();
      expect(rows()).toEqual(['coupon-row-SAVE10']);
      await advance(300);
      expect(screen.queryByTestId('coupons-searching-line')).toBeNull();
      expect(screen.getByTestId('coupons-list').getAttribute('data-class')).not.toContain('opacity-60');
      expect(screen.getByTestId(id).textContent).toBe(message);
      expect(rows()).toEqual([]);
    });

    it('replaces a no-match with Searching until the next search answers', async () => {
      let finish!: (response: Response) => void;
      await mount(() => page([inactive]), () => page([]), () => new Promise<Response>(resolve => { finish = resolve; }));
      vi.useFakeTimers();
      search('zzz');
      await advance(300);
      expect(screen.getByTestId('coupons-no-match').textContent).toBe(NO_MATCH_TEXT('zzz'));
      search('summer');
      expect(screen.getByTestId('coupons-searching').textContent).toBe('Searching…');
      expect(screen.queryByTestId('coupons-no-match')).toBeNull();
      await advance(300);
      expect(screen.getByTestId('coupons-searching').textContent).toBe('Searching…');
      expect(screen.queryByTestId('coupons-no-match')).toBeNull();
      await act(async () => { finish(page([coupons[0]])); });
      expect(screen.queryByTestId('coupons-searching')).toBeNull();
      expect(rows()).toEqual(['coupon-row-CODE0']);
    });

    it('keeps the filters on a no-match and throughout clearing the search', async () => {
      let finish!: (response: Response) => void;
      await mount(() => page([inactive]), () => page([]), () => new Promise<Response>(resolve => { finish = resolve; }));
      vi.useFakeTimers();
      expect(screen.getByTestId('coupons-filters')).toBeTruthy();
      search('zzz');
      await advance(300);
      expect(screen.getByTestId('coupons-no-match').textContent).toBe(NO_MATCH_TEXT('zzz'));
      expect(screen.getByTestId('coupons-filters')).toBeTruthy();
      fireEvent.click(screen.getByTestId('coupons-clear-search'));
      expect(screen.getByTestId('coupons-filters')).toBeTruthy();
      expect(screen.getByTestId('coupons-searching').textContent).toBe('Searching…');
      expect(screen.queryByTestId('coupons-empty')).toBeNull();
      await advance(300);
      expect(screen.getByTestId('coupons-filters')).toBeTruthy();
      expect(screen.getByTestId('coupons-searching').textContent).toBe('Searching…');
      expect(screen.queryByTestId('coupons-empty')).toBeNull();
      await act(async () => { finish(page([inactive])); });
      expect(screen.queryByTestId('coupons-searching')).toBeNull();
      expect(rows()).toEqual(['coupon-row-SAVE10']);
      expect(screen.getByTestId('coupons-filters')).toBeTruthy();
    });

    it('keeps the selected pill on a no-match until Clear filters restores all coupons', async () => {
      const live = { ...inactive, code: 'LIVE', id: 'promo_3', status: 'active', usable: true };
      await mount(() => page([inactive, live]), () => page([]), () => page([inactive, live]));
      fireEvent.click(screen.getByTestId('coupons-filter-status'));
      fireEvent.click(screen.getByTestId('coupons-filter-status-inactive'));
      expect(rows()).toEqual(['coupon-row-SAVE10']);
      vi.useFakeTimers();
      search('zzz');
      await advance(300);
      expect(screen.getByTestId('coupons-no-match').textContent).toBe(NO_FILTER_MATCH_TEXT);
      expect(screen.getByTestId('coupons-filter-status').textContent).toBe('Inactive');
      fireEvent.click(screen.getByTestId('coupons-clear-filters'));
      await advance(300);
      expect(screen.getByTestId<HTMLInputElement>('coupons-search').value).toBe('');
      expect(screen.getByTestId('coupons-filter-status').textContent).toBe('Status');
      expect(rows()).toEqual(['coupon-row-SAVE10', 'coupon-row-LIVE']);
    });

    it('hides the filters on an empty store until a search is answered', async () => {
      await mount(() => page([]), () => page([]));
      expect(screen.getByTestId('coupons-empty')).toBeTruthy();
      expect(screen.queryByTestId('coupons-filters')).toBeNull();
      vi.useFakeTimers();
      search('zzz');
      expect(screen.queryByTestId('coupons-filters')).toBeNull();
      await advance(300);
      expect(screen.getByTestId('coupons-filters')).toBeTruthy();
    });

    it('shows no line or dimming while the next search is pending if filters hide all matches', async () => {
      let finish!: (response: Response) => void;
      await mount(() => page([inactive]), () => page([inactive]), () => new Promise<Response>(resolve => { finish = resolve; }));
      vi.useFakeTimers();
      search('save');
      await advance(300);
      expect(rows()).toEqual(['coupon-row-SAVE10']);
      fireEvent.click(screen.getByTestId('coupons-filter-type'));
      fireEvent.click(screen.getByTestId('coupons-filter-type-fixed'));
      expect(screen.getByTestId('coupons-no-match').textContent).toBe(NO_FILTER_MATCH_TEXT);
      search('flat');
      await advance(300);
      expect(rows()).toEqual([]);
      expect(screen.queryByTestId('coupons-searching-line')).toBeNull();
      expect(screen.getByTestId('coupons-list').getAttribute('data-class')).not.toContain('opacity-60');
      await act(async () => { finish(page([{ ...inactive, ...flat5, id: 'promo_2' }])); });
      expect(rows()).toEqual(['coupon-row-FLAT5']);
    });

    it('keeps the line when the first answer arrives while the second search is pending', async () => {
      let finish!: (response: Response) => void;
      await mount(() => page([inactive]), () => new Promise<Response>(resolve => { finish = resolve; }), () => page([coupons[1]]));
      vi.useFakeTimers();
      search('old');
      await advance(300);
      search('new');
      await act(async () => { finish(page([coupons[0]])); });
      expect(screen.getByTestId('coupons-searching-line')).toBeTruthy();
      await advance(300);
      expect(rows()).toEqual(['coupon-row-CODE1']);
      expect(screen.queryByTestId('coupons-searching-line')).toBeNull();
    });

    it('ends the pending search without a request when the text returns to the answered query', async () => {
      await mount(() => page([inactive]), () => page([coupons[0]]));
      vi.useFakeTimers();
      search('summer');
      await advance(300);
      search('summers');
      expect(screen.getByTestId('coupons-searching-line')).toBeTruthy();
      search(' summer ');
      expect(screen.queryByTestId('coupons-searching-line')).toBeNull();
      expect(screen.getByTestId('coupons-list').getAttribute('data-class')).not.toContain('opacity-60');
      await advance(301);
      expect(urls()).toEqual([url + '0', url + '0&q=summer']);
    });

    it.each([200, 401])('S3/C6 retains current rows and ignores a late %i for an older query', async status => {
      let finish!: (response: Response) => void;
      const pending = new Promise<Response>(resolve => { finish = resolve; });
      await mount(() => page([inactive]), () => pending, () => page([coupons[1]]));
      vi.useFakeTimers();
      search('old');
      await advance(300);
      expect(rows()).toEqual(['coupon-row-SAVE10']);
      search('new');
      await advance(300);
      expect(urls()).toEqual([url + '0', url + '0&q=old', url + '0&q=new']);
      expect(rows()).toEqual(['coupon-row-CODE1']);
      await act(async () => { finish(status === 200 ? page([coupons[0]]) : json({}, status)); });
      expect(rows()).toEqual(['coupon-row-CODE1']);
      expect(sessionState.reportUnauthorized).not.toHaveBeenCalled();
    });

    it('C3 reports a 401 on Load more and keeps the loaded page and its button', async () => {
      await mount(first, () => json({}, 401));
      fireEvent.click(more());
      await settle();
      expect(sessionState.reportUnauthorized).toHaveBeenCalledTimes(1);
      expect(rows()).toEqual(coupons.slice(0, 100).map(coupon => `coupon-row-${coupon.code}`));
      expect(more().textContent).toBe('Load more');
      expect(more().hasAttribute('disabled') || more().getAttribute('aria-disabled') === 'true').toBe(false);
      expect(screen.queryByTestId('coupons-load-more-error')).toBeNull();
    });

    it('ignores a Load more 401 after Refresh replaces its page', async () => {
      let finish!: (response: Response) => void;
      await mount(() => page([inactive], 2), () => new Promise(resolve => { finish = resolve; }), () => page([coupons[1]]));
      fireEvent.click(more());
      fireEvent.click(screen.getByTestId('coupons-refresh'));
      await settle();
      await act(async () => { finish(json({}, 401)); });
      expect(sessionState.reportUnauthorized).not.toHaveBeenCalled();
      expect(rows()).toEqual(['coupon-row-CODE1']);
    });

    it.each(['Refresh', 'Clear and Refresh'])('C4 reports a 401 on %s and ends the refresh', async action => {
      await mount(() => page([inactive]), () => json({}, 401));
      const refresh = screen.getByTestId('coupons-refresh');
      if (action === 'Refresh') fireEvent.click(refresh);
      else {
        fireEvent.contextMenu(refresh);
        fireEvent.click(screen.getByTestId('coupons-clear-refresh'));
      }
      expect(refresh.getAttribute('aria-busy')).toBe('true');
      await settle();
      expect(sessionState.reportUnauthorized).toHaveBeenCalledTimes(1);
      expect(rows()).toEqual(['coupon-row-SAVE10']);
      expect(screen.getByTestId('coupons-refresh').getAttribute('aria-busy')).not.toBe('true');
      expect(screen.queryByTestId('coupons-refresh-failed')).toBeNull();
    });

    it('C5 reports a search 401 and keeps the previous rows without a pending search', async () => {
      await mount(() => page([inactive], 2), () => json({}, 401));
      vi.useFakeTimers();
      search('summer');
      expect(screen.getByTestId('coupons-searching-line')).toBeTruthy();
      await advance(300);
      expect(sessionState.reportUnauthorized).toHaveBeenCalledTimes(1);
      expect(rows()).toEqual(['coupon-row-SAVE10']);
      expect(screen.queryByTestId('coupons-searching-line')).toBeNull();
      expect(screen.queryByTestId('coupons-searching')).toBeNull();
      // The rows belong to the old search: its next page must not be asked for with the new text.
      expect(more().hasAttribute('disabled') || more().getAttribute('aria-disabled') === 'true').toBe(true);
    });

    it('S1/S2 keeps the same line until a search returns 401 and shows it again on the next letter', async () => {
      let finish!: (response: Response) => void;
      await mount(() => page([inactive]), () => new Promise<Response>(resolve => { finish = resolve; }), () => page([coupons[1]]));
      vi.useFakeTimers();
      search('s');
      const line = screen.getByTestId('coupons-searching-line');
      await advance(300);
      expect(screen.getByTestId('coupons-searching-line')).toBe(line);
      await act(async () => { finish(json({}, 401)); });
      expect(screen.queryByTestId('coupons-searching-line')).toBeNull();
      expect(rows()).toEqual(['coupon-row-SAVE10']);
      search('su');
      expect(screen.getByTestId('coupons-searching-line')).toBeTruthy();
      await advance(300);
      expect(screen.queryByTestId('coupons-searching-line')).toBeNull();
      // The text that ended in a 401 is searched for again.
      search('s');
      expect(screen.getByTestId('coupons-searching-line')).toBeTruthy();
    });

    it('S3 a replaced 401 does not end the newer search for the same text', async () => {
      const finish: Array<(response: Response) => void> = [];
      const held = () => new Promise<Response>(resolve => { finish.push(resolve); });
      await mount(() => page([inactive]), held, held, held);
      vi.useFakeTimers();
      for (const text of ['s', 'su', 's']) { search(text); await advance(300); }
      expect(finish).toHaveLength(3);
      await act(async () => { finish[0](json({}, 401)); });
      expect(screen.getByTestId('coupons-searching-line')).toBeTruthy();
      await act(async () => { finish[2](page([coupons[0]])); });
      expect(screen.queryByTestId('coupons-searching-line')).toBeNull();
      expect(rows()).toEqual(['coupon-row-CODE0']);
    });

    it.each([500, 503])('S4/C9 keeps the first 100 rows and shows the error under Load more on %i', async status => {
      await mount(first, () => json({}, status));
      fireEvent.click(more());
      await settle();
      expect(rows()).toEqual(coupons.slice(0, 100).map(coupon => `coupon-row-${coupon.code}`));
      expect(footer()).toBe('Showing 100 of 150');
      expect(more().textContent).toBe('Load more');
      expect(screen.getByTestId('coupons-load-more-error').textContent).toBe(COUPONS_ERROR_TEXT);
      expect(sessionState.reportUnauthorized).not.toHaveBeenCalled();
    });

    it('S5 on contract 31 reads once, filters locally and keeps the listing footer', async () => {
      sessionState.session!.capabilities!.pluginContract = 31;
      await mount(() => json(listBody([inactive, coupons[0]], true)));
      vi.useFakeTimers();
      search('SAVE');
      expect(rows()).toEqual(['coupon-row-SAVE10']);
      expect(screen.queryByTestId('coupons-searching-line')).toBeNull();
      await advance(301);
      expect(screen.queryByTestId('coupons-searching-line')).toBeNull();
      expect(urls()).toEqual(['https://store.test/tally/v1/promotions?all=true']);
      expect(footer()).toBe('Showing 1 of 2+');
      expect(screen.queryByTestId('coupons-load-more')).toBeNull();
    });

    it('S6 skips a previously loaded id even if the code changed', async () => {
      await mount(() => page([inactive], 2), () => page([{ ...inactive, code: 'RENAMED' }, coupons[0]], 2, 1));
      fireEvent.click(more());
      await settle();
      expect(rows()).toEqual(['coupon-row-SAVE10', 'coupon-row-CODE0']);
      expect(footer()).toBe('Showing 2 of 2');
    });

    it('uses the query for Load more and Refresh, then clears it for Clear and Refresh', async () => {
      await mount(() => page([inactive]), () => page([inactive], 2), () => page([coupons[0]], 2, 1),
        () => page([]), () => page([inactive]));
      vi.useFakeTimers();
      search(' summer ');
      await advance(300);
      vi.useRealTimers();
      fireEvent.click(more());
      await settle();
      fireEvent.click(screen.getByTestId('coupons-refresh'));
      expect(screen.getByTestId('coupons-refresh').getAttribute('aria-busy')).toBe('true');
      expect(screen.queryByTestId('coupons-searching-line')).toBeNull();
      await settle();
      expect(screen.getByTestId('coupons-no-match').textContent).toBe(NO_MATCH_TEXT('summer'));
      fireEvent.contextMenu(screen.getByTestId('coupons-refresh'));
      fireEvent.click(screen.getByTestId('coupons-clear-refresh'));
      await settle();
      expect(urls()).toEqual([url + '0', url + '0&q=summer', url + '1&q=summer', url + '0&q=summer', url + '0']);
      expect(rows()).toEqual(['coupon-row-SAVE10']);
    });
  });

  it('on contract 17 the bar reads Status, Discount Type, Expires', async () => {
    contract17();
    await mount(() => json(listBody([inactive])));
    expect(screen.getByTestId('coupons-filters').textContent).toBe('StatusDiscount TypeExpires');
    for (const pill of ['status', 'type', 'expires']) {
      const id = `coupons-filter-${pill}`;
      expect(within(screen.getByTestId(id)).getByTestId(`${id}-icon`)).toBeTruthy();
    }
  });

  it('on contract 17 the Status pill keeps Inactive codes and its × restores the list', async () => {
    contract17();
    const live = { ...inactive, code: 'LIVE', id: 'promo_3', status: 'active', usable: true };
    await mount(() => json(listBody([inactive, live])));
    fireEvent.click(screen.getByTestId('coupons-filter-status'));
    fireEvent.click(screen.getByTestId('coupons-filter-status-inactive'));
    expect(rows()).toEqual(['coupon-row-SAVE10']);
    expect(footer()).toBe('Showing 1 of 2');
    expect(screen.getByTestId('coupons-filter-status').textContent).toBe('Inactive');
    fireEvent.click(screen.getByTestId('coupons-filter-status-remove'));
    expect(rows()).toEqual(['coupon-row-SAVE10', 'coupon-row-LIVE']);
  });

  it('pressing a type chip filters the table and keeps the selected status', async () => {
    contract17();
    const inactiveFixed = { ...inactive, ...flat5, id: 'promo_2' };
    await mount(() => json(listBody([inactive, inactiveFixed])));
    fireEvent.click(screen.getByTestId('coupons-filter-status'));
    fireEvent.click(screen.getByTestId('coupons-filter-status-inactive'));
    expect(rows()).toEqual(['coupon-row-SAVE10', 'coupon-row-FLAT5']);
    fireEvent.click(screen.getByTestId('coupon-cell-FLAT5-type-chip'));
    expect(screen.getByTestId('coupons-filter-type').textContent).toBe('Fixed amount');
    expect(screen.getByTestId('coupons-filter-status').textContent).toBe('Inactive');
    expect(rows()).toEqual(['coupon-row-FLAT5']);
  });

  it('shows Clear all only after a second filter is set and restores both pills and the list', async () => {
    contract17();
    const liveFixed = { ...inactive, ...flat5, id: 'promo_2', status: 'active', usable: true, endsAt: null };
    await mount(() => json(listBody([inactive, liveFixed])));
    fireEvent.click(screen.getByTestId('coupons-filter-type'));
    fireEvent.click(screen.getByTestId('coupons-filter-type-fixed'));
    expect(screen.queryByTestId('coupons-filter-clear-all')).toBeNull();
    fireEvent.click(screen.getByTestId('coupons-filter-status'));
    fireEvent.click(screen.getByTestId('coupons-filter-status-inactive'));
    expect(rows()).toEqual([]);
    const clear = screen.getByTestId('coupons-filter-clear-all');
    expect(clear.textContent).toBe('Clear all');
    fireEvent.click(clear);
    expect(screen.getByTestId('coupons-filter-type').textContent).toBe('Discount Type');
    expect(screen.getByTestId('coupons-filter-status').textContent).toBe('Status');
    expect(rows()).toEqual(['coupon-row-SAVE10', 'coupon-row-FLAT5']);
    expect(screen.queryByTestId('coupons-filter-clear-all')).toBeNull();
  });

  it('on contract 17 the area asks for all=true and lists inactive, used-up and expired codes with their status and usage', async () => {
    contract17();
    const usedUp = { ...inactive, code: 'USEDUP', id: 'promo_2', status: 'active', usage: { used: 5, limit: 5 } };
    await mount(() => json(listBody([inactive, usedUp, { ...usedUp, code: 'ENDED', id: 'promo_3', endsAt: '2020-01-01T00:00:00.000Z' }])));
    expect(fetchStub).toHaveBeenCalledWith('https://store.test/tally/v1/promotions?all=true', expect.anything());
    expect([cell('SAVE10', 'active'), cell('SAVE10', 'usage')]).toEqual(['Inactive', '1 / 100']);
    expect([cell('USEDUP', 'active'), cell('USEDUP', 'usage')]).toEqual(['Used up', '5 / 5']);
    expect([cell('ENDED', 'active'), cell('ENDED', 'usage')]).toEqual(['Expired', '5 / 5']);
  });

  it('on contract 17 an empty store says No coupons yet', async () => {
    contract17();
    await mount(() => json(listBody([])));
    expect(screen.getByTestId('coupons-empty').textContent).toBe('No coupons yet');
    expect(screen.getByTestId('coupons-empty-description').textContent).toBe('Coupons you create in Medusa Admin will appear here.');
  });

  it('on contract 8 the area still reads the till list with no › and no usage', async () => {
    await mount(() => json(listBody([save10])));
    expect(fetchStub).toHaveBeenCalledWith('https://store.test/tally/v1/promotions', expect.anything());
    expect(cell('SAVE10', 'active')).toBe('Active');
    expect(screen.queryByTestId('coupon-open-SAVE10')).toBeNull();
    expect(screen.queryByTestId('coupon-cell-SAVE10-usage')).toBeNull();
  });

  describe('Medusa Admin links', () => {
    afterEach(() => vi.restoreAllMocks());

    it('the › opens the promotion in Medusa Admin', async () => {
      contract17();
      const open = vi.spyOn(window, 'open').mockImplementation(() => null);
      await mount(() => json(listBody([inactive])));
      fireEvent.click(screen.getByTestId('coupon-open-SAVE10'));
      expect(open).toHaveBeenCalledWith('https://store.test/app/promotions/promo_1', '_blank', 'noopener,noreferrer');
    });

    it('A1 shows Add coupon in Medusa Admin on hover and opens promotion creation on press from the ready list', async () => {
      const open = vi.spyOn(window, 'open').mockImplementation(() => null);
      await mount(() => json(listBody([save10])));
      expect(screen.getByTestId('coupons-list')).toBeTruthy();
      const button = screen.getByTestId('coupons-add');
      vi.useFakeTimers();
      try {
        fireEvent.pointerEnter(button, { pointerType: 'mouse' });
        await act(async () => { await vi.advanceTimersByTimeAsync(700); });
        expect(screen.getByRole('tooltip').textContent).toBe('Add coupon in Medusa Admin');
        fireEvent.click(button);
      } finally { vi.useRealTimers(); }
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith(`${sessionState.session!.baseUrl}/app/promotions/create`, '_blank', 'noopener,noreferrer');
    });

    it('A2 opens the promotions list beside the unchanged Admin note', async () => {
      const open = vi.spyOn(window, 'open').mockImplementation(() => null);
      await mount(() => json(listBody([save10])));
      fireEvent.click(screen.getByTestId('coupons-admin-link'));
      expect(open).toHaveBeenCalledWith(`${sessionState.session!.baseUrl}/app/promotions`, '_blank', 'noopener,noreferrer');
      expect(screen.getByTestId('coupons-admin-note').textContent).toBe(ADMIN_NOTE_TEXT);
    });

    it('A3 shows Add while loading and opens promotion creation even on contract 7', async () => {
      const open = vi.spyOn(window, 'open').mockImplementation(() => null);
      sessionState.session!.capabilities = undefined;
      info = () => json({ contracts: {}, pluginContract: 7 });
      render(<><CouponsScreen /><PortalHost /></>);
      expect(screen.getByTestId('coupons-loading')).toBeTruthy();
      expect(screen.getByTestId('coupons-add')).toBeTruthy();
      await settle();
      expect(screen.getByTestId('coupons-too-old')).toBeTruthy();
      fireEvent.click(screen.getByTestId('coupons-add'));
      expect(open).toHaveBeenCalledWith(`${sessionState.session!.baseUrl}/app/promotions/create`, '_blank', 'noopener,noreferrer');
    });
  });

  it('lists the route\'s codes in its order, with each cell, the count and the Admin note', async () => {
    await mount(() => json(listBody([save10, flat5])));
    expect(rows()).toEqual(['coupon-row-SAVE10', 'coupon-row-FLAT5']);
    expect(['active', 'code', 'amount', 'type', 'description', 'expires'].map((name) => cell('SAVE10', name)))
      .toEqual(['Active', 'SAVE10', '10%', 'Percentage', 'Ten off', '']);
    expect(cell('FLAT5', 'amount')).toBe('€5.00');
    expect(cell('FLAT5', 'type')).toBe('Fixed amount');
    expect(cell('FLAT5', 'expires')).not.toBe('');
    expect(footer()).toBe('Showing 2 of 2');
    expect(screen.getByTestId('coupons-admin-note').textContent).toBe(ADMIN_NOTE_TEXT);
    // The area lists every currency's codes: no currency in the request.
    expect(String(fetchStub.mock.calls[0][0])).toBe('https://store.test/tally/v1/promotions');
  });

  it('marks a truncated list with a +', async () => {
    await mount(() => json(listBody([save10, flat5], true)));
    expect(footer()).toBe('Showing 2 of 2+');
  });

  it('searches code and description, case-insensitive, and says when nothing matches', async () => {
    await mount(() => json(listBody([save10, flat5])));
    search('ten');
    expect(rows()).toEqual(['coupon-row-SAVE10']);
    expect(footer()).toBe('Showing 1 of 2');
    search('flat');
    expect(rows()).toEqual(['coupon-row-FLAT5']);
    search('zzz');
    expect(rows()).toEqual([]);
    expect(screen.getByTestId('coupons-no-match').textContent).toBe(NO_MATCH_TEXT('zzz'));
  });

  it('matches words within a code and across the code and description', async () => {
    await mount(() => json(listBody([{ ...save10, code: 'SUMMER10' }, save10])));
    search('summer 10');
    expect(rows()).toEqual(['coupon-row-SUMMER10']);
    search('summer off');
    expect(rows()).toEqual(['coupon-row-SUMMER10']);
  });

  it('clears a no-match search and restores both coupons and the count', async () => {
    await mount(() => json(listBody([save10, flat5])));
    search('zzz');
    expect(rows()).toEqual([]);
    const clear = screen.getByTestId('coupons-clear-search');
    expect(clear.textContent).toBe('Clear search');
    fireEvent.click(clear);
    expect((screen.getByTestId('coupons-search') as HTMLInputElement).value).toBe('');
    expect(rows()).toEqual(['coupon-row-SAVE10', 'coupon-row-FLAT5']);
    expect(footer()).toBe('Showing 2 of 2');
  });

  it('does not offer Clear search for the full list or a matching search', async () => {
    await mount(() => json(listBody([save10, flat5])));
    expect(screen.queryByTestId('coupons-clear-search')).toBeNull();
    search('ten');
    expect(screen.queryByTestId('coupons-clear-search')).toBeNull();
  });

  it('says so when the store has no active codes', async () => {
    await mount(() => json(listBody([])));
    expect(screen.getByTestId('coupons-empty').textContent).toBe(NO_COUPONS_TEXT);
    expect(screen.getByTestId('coupons-empty-description').textContent).toBe('Coupons you create in Medusa Admin will appear here.');
    expect(screen.queryByTestId('coupons-filters')).toBeNull();
  });

  it('shows the two filter pills after the search when codes load', async () => {
    await mount(() => json(listBody([save10, flat5])));
    const bar = screen.getByTestId('coupons-filters');
    expect(screen.getByTestId('coupons-search').compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bar.textContent).toBe('Discount TypeExpires');
  });

  it('keeps expiry presets in draft until Done applies the range', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 11, 31, 0, 15));
      await mount(() => json(listBody([save10, flat5])));
      const id = 'coupons-filter-expires';
      const pill = screen.getByTestId(id);
      fireEvent.click(pill);
      const chips = await screen.findAllByTestId(/^coupons-filter-expires-preset-/);
      expect(chips.map(chip => chip.textContent)).toEqual(['Today', 'Yesterday', 'This Week', 'Last Week', 'This Month', 'Last Month']);
      expect(chips.every(chip => chip.getAttribute('aria-selected') === 'false')).toBe(true);
      fireEvent.click(screen.getByTestId(`${id}-preset-thisWeek`));
      expect(chips.map(chip => chip.getAttribute('aria-selected'))).toEqual(['false', 'false', 'true', 'false', 'false', 'false']);
      expect(pill.textContent).toBe('Expires');
      expect(rows()).toEqual(['coupon-row-SAVE10', 'coupon-row-FLAT5']);
      fireEvent.click(screen.getByTestId(`${id}-done`));
      expect(pill.textContent).toBe(expiresPillLabel({ from: '2026-12-28', to: '2026-12-31' }));
      expect(rows()).toEqual(['coupon-row-FLAT5']);
      fireEvent.click(pill);
      fireEvent.click(await screen.findByTestId(`${id}-preset-today`));
      fireEvent.click(screen.getByTestId(`${id}-done`));
      expect(pill.textContent).toBe('Today');
    } finally { vi.useRealTimers(); }
  });

  describe('the Expires popover', () => {
    const id = 'coupons-filter-expires';
    const february = { ...save10, code: 'FEB', endsAt: '2027-02-10T12:00:00' };
    const march = { ...save10, code: 'MARCH', endsAt: '2027-03-15T12:00:00' };
    const pill = () => screen.getByTestId(id).textContent;
    const press = (part: string) => fireEvent.click(screen.getByTestId(`${id}-${part}`));
    const chips = () => screen.getAllByTestId(/^coupons-filter-expires-preset-/);
    const selected = () => chips().filter(chip => chip.getAttribute('aria-selected') === 'true').map(chip => chip.textContent);
    const ends = () => [1, 2, 3, 8, 10, 15, 17, 20].filter(day =>
      screen.getByTestId(`${id}-calendar-day-2027-03-${String(day).padStart(2, '0')}`).getAttribute('aria-selected') === 'true');
    const openAt = async (width: number, height = 844) => {
      setWindowWidth(width, height);
      await mount(() => json(listBody([february, march])));
      fireEvent.click(screen.getByTestId(id));
      await screen.findByTestId(`${id}-calendar`);
    };
    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(2027, 2, 15, 12)); });
    afterEach(() => { vi.useRealTimers(); });

    it('P1 stands the presets in a row above the calendar on a phone', async () => {
      await openAt(390);
      const row = screen.getByTestId(`${id}-presets`);
      const calendar = screen.getByTestId(`${id}-calendar`);
      expect(within(row).getAllByRole('button').map(chip => chip.textContent))
        .toEqual(['Today', 'Yesterday', 'This Week', 'Last Week', 'This Month', 'Last Month']);
      expect(row.contains(calendar)).toBe(false);
      expect(row.compareDocumentPosition(calendar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it.each([[767, true], [768, false]])('P2 at %i px the preset row is there: %s', async (width, narrow) => {
      await openAt(width);
      expect(!!screen.queryByTestId(`${id}-presets`)).toBe(narrow);
      expect(chips()).toHaveLength(6);
    });

    it.each([390, 1024])('P3/P7 keeps a 44 px Done below the scrolling part at %i px', async (width) => {
      await openAt(width);
      const body = screen.getByTestId(`${id}-body`);
      const done = screen.getByTestId(`${id}-done`);
      expect(body.contains(screen.getByTestId(`${id}-calendar`))).toBe(true);
      expect(chips().every(chip => body.contains(chip))).toBe(true);
      expect(body.contains(done)).toBe(false);
      // No scroll view of the sheet's own around both.
      expect(body.parentElement).toBe(screen.getByTestId(`${id}-popover`));
      expect(done.getAttribute('data-class')!.split(' ')).toContain('h-11');
    });

    it('caps the wide popover at 92% of the window height, rounded down', async () => {
      await openAt(1024, 700.5);
      expect(screen.getByTestId(`${id}-popover`).style.maxHeight).toBe('644px');
    });

    it('P4 Last Month shows its month and applies only on Done', async () => {
      await openAt(390);
      expect(screen.getByTestId(`${id}-calendar-title`).textContent).toBe('March 2027');
      press('preset-lastMonth');
      expect(screen.getByTestId(`${id}-calendar-title`).textContent).toBe('February 2027');
      expect(pill()).toBe('Expires');
      expect(rows()).toEqual(['coupon-row-FEB', 'coupon-row-MARCH']);
      press('done');
      expect(pill()).toBe(expiresPillLabel({ from: '2027-02-01', to: '2027-02-28' }));
      expect(rows()).toEqual(['coupon-row-FEB']);
    });

    // Today's range equals the first tap's own, so only a fresh calendar forgets that tap.
    it.each([['thisWeek', '03'], ['today', '15']])('P5 %s forgets a first tap on the calendar', async (preset, first) => {
      await openAt(390);
      press(`calendar-day-2027-03-${first}`);
      press(`preset-${preset}`);
      press('calendar-day-2027-03-10');
      expect(ends()).toEqual([10]);
      press('done');
      expect(pill()).toBe(expiresPillLabel({ from: '2027-03-10', to: '2027-03-10' }));
    });

    it('two taps on the calendar make one range, applied by Done', async () => {
      await openAt(390);
      press('calendar-day-2027-03-08');
      press('calendar-day-2027-03-17');
      expect(pill()).toBe('Expires');
      expect(rows()).toEqual(['coupon-row-FEB', 'coupon-row-MARCH']);
      press('done');
      expect(pill()).toBe(expiresPillLabel({ from: '2027-03-08', to: '2027-03-17' }));
      expect(rows()).toEqual(['coupon-row-MARCH']);
    });

    it('P6 closing without Done keeps the applied range, or none', async () => {
      await openAt(390);
      const reopen = async () => {
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
        await vi.waitFor(() => expect(screen.queryByTestId(`${id}-popover`)).toBeNull());
        fireEvent.click(screen.getByTestId(id));
        await screen.findByTestId(`${id}-calendar`);
      };
      press('preset-lastMonth');
      expect(selected()).toEqual(['Last Month']);
      await reopen();
      expect(pill()).toBe('Expires');
      expect(selected()).toEqual([]);
      press('preset-thisMonth');
      press('done');
      const applied = pill();
      await vi.waitFor(() => expect(screen.queryByTestId(`${id}-popover`)).toBeNull());
      fireEvent.click(screen.getByTestId(id));
      await screen.findByTestId(`${id}-calendar`);
      press('preset-lastMonth');
      await reopen();
      expect(pill()).toBe(applied);
      expect(selected()).toEqual(['This Month']);
    });
  });

  it('filters to fixed codes and restores the list when the pill is cleared', async () => {
    await mount(() => json(listBody([save10, flat5])));
    fireEvent.click(screen.getByTestId('coupons-filter-type'));
    fireEvent.click(screen.getByTestId('coupons-filter-type-fixed'));
    expect(rows()).toEqual(['coupon-row-FLAT5']);
    expect(footer()).toBe('Showing 1 of 2');
    expect(screen.getByTestId('coupons-filter-type').textContent).toBe('Fixed amount');
    fireEvent.click(screen.getByTestId('coupons-filter-type-remove'));
    expect(rows()).toEqual(['coupon-row-SAVE10', 'coupon-row-FLAT5']);
  });

  it('clears both the search and type after their combination matches nothing', async () => {
    await mount(() => json(listBody([save10, flat5])));
    fireEvent.click(screen.getByTestId('coupons-filter-type'));
    fireEvent.click(screen.getByTestId('coupons-filter-type-percentage'));
    search('flat');
    expect(rows()).toEqual([]);
    expect(screen.getByTestId('coupons-no-match').textContent).toBe(NO_FILTER_MATCH_TEXT);
    expect(screen.queryByTestId('coupons-clear-search')).toBeNull();
    const clear = screen.getByTestId('coupons-clear-filters');
    expect(clear.textContent).toBe('Clear filters');
    fireEvent.click(clear);
    expect((screen.getByTestId('coupons-search') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('coupons-filter-type').textContent).toBe('Discount Type');
    expect(rows()).toEqual(['coupon-row-SAVE10', 'coupon-row-FLAT5']);
    expect(footer()).toBe('Showing 2 of 2');
  });

  it('asks for a plugin update on contract 7 and never requests the list', async () => {
    sessionState.session!.capabilities = { orderCreate: 9, pluginContract: 7 } as Session['capabilities'];
    await mount(() => json(listBody([save10])));
    expect(screen.getByTestId('coupons-too-old').textContent).toBe(PLUGIN_TOO_OLD_TEXT);
    expect(promotionCalls()).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it.each([403, 404, 500, 'offline'])('C8 shows the error on %s and the rows after Retry', async failure => {
    await mount(() => failure === 'offline' ? Promise.reject(new Error('offline')) : json({}, Number(failure)), () => json(listBody([save10, flat5])));
    expect(sessionState.reportUnauthorized).not.toHaveBeenCalled();
    expect(screen.getByTestId('coupons-error').textContent).toBe(COUPONS_ERROR_TEXT);
    expect(screen.queryByTestId('coupons-admin-note')).toBeNull();
    fireEvent.click(screen.getByTestId('coupons-retry'));
    await settle();
    expect(rows()).toEqual(['coupon-row-SAVE10', 'coupon-row-FLAT5']);
    expect(promotionCalls()).toHaveLength(2);
  });

  it('reads again on Refresh and shows the new list', async () => {
    let resolveRefresh!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { resolveRefresh = resolve; });
    await mount(() => json(listBody([save10])), () => pending);
    expect(rows()).toEqual(['coupon-row-SAVE10']);
    fireEvent.click(screen.getByTestId('coupons-refresh'));
    expect(screen.getByTestId('coupons-refresh').getAttribute('aria-busy')).toBe('true');
    expect(rows()).toEqual(['coupon-row-SAVE10']);
    resolveRefresh(json(listBody([save10, flat5])));
    await settle();
    expect(screen.getByTestId('coupons-refresh').getAttribute('aria-busy')).not.toBe('true');
    expect(promotionCalls()).toHaveLength(2);
    expect(rows()).toEqual(['coupon-row-SAVE10', 'coupon-row-FLAT5']);
    expect(footer()).toBe('Showing 2 of 2');
  });

  it('clears the search and reads once on Clear and Refresh', async () => {
    const answer = () => json(listBody([save10, flat5]));
    await mount(answer, answer);
    search('SAVE');
    expect(rows()).toEqual(['coupon-row-SAVE10']);
    const before = promotionCalls().length;
    fireEvent.contextMenu(screen.getByTestId('coupons-refresh'));
    fireEvent.click(screen.getByTestId('coupons-clear-refresh'));
    await settle();
    expect(screen.getByTestId<HTMLInputElement>('coupons-search').value).toBe('');
    expect(promotionCalls()).toHaveLength(before + 1);
  });

  it('reads /info first when the session has no plugin contract, then the list', async () => {
    sessionState.session!.capabilities = undefined;
    promotions.push(() => json(listBody([save10])));
    render(<CouponsScreen />);
    expect(screen.getByLabelText(LOADING_COUPONS_TEXT)).toBe(screen.getByTestId('coupons-loading'));
    await settle();
    expect(calls()).toEqual(['/tally/v1/info', '/tally/v1/promotions']);
    expect(rows()).toEqual(['coupon-row-SAVE10']);
  });

  it('shows the error, not the plugin update, when /info fails, and reads /info and the list on Retry', async () => {
    sessionState.session!.capabilities = undefined;
    info = () => json({}, 503);
    await mount(() => json(listBody([save10])));
    expect(screen.getByTestId('coupons-error').textContent).toBe(COUPONS_ERROR_TEXT);
    expect(screen.queryByTestId('coupons-too-old')).toBeNull();
    expect(promotionCalls()).toEqual([]);
    info = () => json({ contracts: {}, pluginContract: 8 });
    fireEvent.click(screen.getByTestId('coupons-retry'));
    await settle();
    expect(calls()).toEqual(['/tally/v1/info', '/tally/v1/info', '/tally/v1/promotions']);
    expect(rows()).toEqual(['coupon-row-SAVE10']);
  });

  describe('when the network returns', () => {
    const mountOffline = (...answers: Array<() => Response | Promise<Response>>) => mountWith(false, answers);
    async function mountWith(startsOnline: boolean, answers: Array<() => Response | Promise<Response>>) {
      vi.mocked(useNetworkOnline).mockReturnValue(startsOnline);
      promotions.push(...answers);
      const view = render(<CouponsScreen />);
      await settle();
      return async (online: boolean) => {
        vi.mocked(useNetworkOnline).mockReturnValue(online);
        view.rerender(<CouponsScreen />);
        await settle();
      };
    }

    it('reads a failed list again once per return and keeps the search text', async () => {
      const network = await mountOffline(() => json({}, 503), () => json({}, 503), () => json(listBody([save10, flat5])));
      search('SAVE');
      await network(true);
      expect(promotionCalls()).toHaveLength(2);
      expect(screen.getByTestId('coupons-retry')).toBeTruthy();
      await network(false);
      expect(promotionCalls()).toHaveLength(2);
      await network(true);
      expect(promotionCalls()).toHaveLength(3);
      expect(rows()).toEqual(['coupon-row-SAVE10']);
    });

    it('reads a failed list again when the network drops after the screen opened', async () => {
      const network = await mountWith(true, [() => json({}, 503), () => json(listBody([save10]))]);
      await network(false);
      expect(promotionCalls()).toHaveLength(1);
      await network(true);
      expect(promotionCalls()).toHaveLength(2);
      expect(rows()).toEqual(['coupon-row-SAVE10']);
    });

    it('reads a plugin version that could not be read, then the list', async () => {
      sessionState.session!.capabilities = undefined;
      info = () => json({}, 503);
      const network = await mountOffline(() => json(listBody([save10])));
      info = () => json({ contracts: {}, pluginContract: 8 });
      await network(true);
      expect(calls()).toEqual(['/tally/v1/info', '/tally/v1/info', '/tally/v1/promotions']);
      expect(rows()).toEqual(['coupon-row-SAVE10']);
    });

    it('leaves a list alone after a refused sign-in', async () => {
      const network = await mountOffline(() => json({}, 401));
      await network(true);
      expect(promotionCalls()).toHaveLength(1);
      expect(screen.getByTestId('coupons-retry')).toBeTruthy();
    });

    it.each([false, true])('leaves a loaded list alone (last refresh failed: %s)', async (refreshFailed) => {
      const network = await mountOffline(() => json(listBody([save10])), () => json({}, 503));
      if (refreshFailed) fireEvent.click(screen.getByTestId('coupons-refresh'));
      await network(false);
      await network(true);
      expect(promotionCalls()).toHaveLength(refreshFailed ? 2 : 1);
      expect(rows()).toEqual(['coupon-row-SAVE10']);
    });

    describe('after a next page', () => {
      const pageOf = (coupon: { code: string }, offset: number) => () =>
        json({ ...listBody([{ ...inactive, ...coupon, id: coupon.code }]), count: 2, offset });
      const offsets = () => fetchStub.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('offset'));
      /** Opens the list online, drops the connection and presses Load more; the answers after the first follow in order. */
      async function nextPageOffline(...answers: Array<() => Response | Promise<Response>>) {
        sessionState.session!.capabilities!.pluginContract = 33;
        const network = await mountWith(true, [pageOf(save10, 0), ...answers]);
        await network(false);
        fireEvent.click(screen.getByTestId('coupons-load-more'));
        await settle();
        expect(offsets()).toEqual(['0', '1']);
        return network;
      }

      it('reads the failed page again once per return, and keeps the failure when that fails too', async () => {
        const network = await nextPageOffline(() => Promise.reject(new Error('offline')), () => json({}, 503), pageOf(flat5, 1));
        expect(screen.getByTestId('coupons-load-more-error')).toBeTruthy();
        await network(true);
        expect(offsets()).toEqual(['0', '1', '1']);
        expect(screen.getByTestId('coupons-load-more-error')).toBeTruthy();
        expect(screen.getByTestId('coupons-load-more')).toBeTruthy();
        await network(false);
        expect(offsets()).toEqual(['0', '1', '1']);
        await network(true);
        expect(offsets()).toEqual(['0', '1', '1', '1']);
        expect(rows()).toEqual(['coupon-row-SAVE10', 'coupon-row-FLAT5']);
        expect(screen.queryByTestId('coupons-load-more-error')).toBeNull();
      });

      it.each([['refused because of the sign-in', () => json({}, 401)], ['still being read', () => new Promise<Response>(() => {})],
      ])('leaves a page alone that is %s', async (_, answer) => {
        const network = await nextPageOffline(answer);
        await network(true);
        expect(offsets()).toEqual(['0', '1']);
        expect(rows()).toEqual(['coupon-row-SAVE10']);
      });

      it('reads only the first page of a text typed after the failure', async () => {
        const network = await nextPageOffline(() => json({}, 503), pageOf(flat5, 0));
        search('FLAT');
        await network(true);
        expect(offsets()).toEqual(['0', '1']);
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 320)); });
        await settle();
        expect(offsets()).toEqual(['0', '1', '0']);
        expect(rows()).toEqual(['coupon-row-FLAT5']);
      });
    });
  });

  it('redirects to the sign-in when signed out', () => {
    sessionState.session = null;
    render(<CouponsScreen />);
    expect(screen.getByText('redirect:/login')).toBeTruthy();
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

describe('Coupon Settings', () => {
  beforeEach(() => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
      removeItem: (key: string) => { data.delete(key); },
    });
  });
  const open = () => fireEvent.click(screen.getByTestId('coupons-settings-button'));
  const toggleDescription = () => fireEvent.click(screen.getByTestId('coupons-settings-column-description'));
  const table = () => within(screen.getByTestId('coupons-table'));
  const list = () => json(listBody([save10, flat5]));

  it('S1 the sliders button opens the Coupon Settings sheet with a switch per column, Code locked on', async () => {
    await mount(list);
    open();
    const sheet = within(screen.getByTestId('coupons-settings-sheet'));
    expect(sheet.getByText('Coupon Settings')).toBeTruthy();
    expect(sheet.getAllByRole('switch').map((toggle) => toggle.getAttribute('data-testid'))).toEqual(
      ['active', 'code', 'amount', 'type', 'description', 'usage', 'expires'].map((id) => `coupons-settings-column-${id}`));
    const code = sheet.getByTestId('coupons-settings-column-code');
    expect(code.getAttribute('aria-checked')).toBe('true');
    expect(code.hasAttribute('disabled') || code.getAttribute('aria-disabled') === 'true').toBe(true);
  });

  it('S2 hiding Description drops its header and cells, and the layout survives a remount', async () => {
    await mount(list);
    expect(table().getByText('Description')).toBeTruthy();
    expect(table().getAllByTestId(/^coupon-cell-.*-description$/)).toHaveLength(2);
    open();
    toggleDescription();
    fireEvent.click(screen.getByTestId('coupons-settings-close'));
    expect(table().queryByText('Description')).toBeNull();
    expect(table().queryAllByTestId(/^coupon-cell-.*-description$/)).toHaveLength(0);
    cleanup();
    await mount(list);
    expect(table().queryByText('Description')).toBeNull();
    expect(table().queryAllByTestId(/^coupon-cell-.*-description$/)).toHaveLength(0);
  });

  it('S3 Restore Default Settings shows a hidden column again', async () => {
    await mount(list);
    open();
    toggleDescription();
    expect(table().queryByText('Description')).toBeNull();
    fireEvent.click(screen.getByTestId('coupons-settings-restore'));
    expect(table().getByText('Description')).toBeTruthy();
    expect(table().getAllByTestId(/^coupon-cell-.*-description$/)).toHaveLength(2);
  });

  it('S3b a column dragged in Coupon Settings moves in the table', async () => {
    await mount(list);
    const heads = () => table().getAllByRole('columnheader').map((head) => head.textContent).slice(0, 2);
    expect(heads()).toEqual(['Active', 'Code']);
    open();
    fireEvent.pointerDown(screen.getByTestId('coupons-settings-drag-code'), { clientY: 100 });
    fireEvent.pointerMove(window, { clientY: 10 });
    fireEvent.pointerUp(window);
    expect(heads()).toEqual(['Code', 'Active']);
  });

  it('S4 the button shows while the list loads and when the store has no codes', async () => {
    promotions.push(() => json(listBody([])));
    render(<><CouponsScreen /><PortalHost /></>);
    expect(screen.getByTestId('coupons-loading')).toBeTruthy();
    expect(screen.getByTestId('coupons-settings-button')).toBeTruthy();
    await settle();
    expect(screen.getByTestId('coupons-empty')).toBeTruthy();
    expect(screen.getByTestId('coupons-settings-button')).toBeTruthy();
  });
});
