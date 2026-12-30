// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cardPaymentMode, TILL_PAYMENT_METHODS } from '../lib/card-payments';
import { useStoreTerminal } from '../lib/card-reader';
import { loadSession, login, saveSession } from '../lib/session';
import { saveCachedPricing } from '../lib/store-settings';
import { SessionProvider, useSession } from '../lib/session-context';
import SettingsScreen from '../components/settings-screen';
import { setWindowWidth } from './window-width';

const { searchCustomers } = vi.hoisted(() => ({ searchCustomers: vi.fn().mockResolvedValue([]) }));
vi.mock('../lib/pos-connector', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/pos-connector')>(),
  createPosConnector: () => ({ id: 'medusa', searchCustomers }),
}));

// The phone opens one section per page, named by the route's `section` param.
const { params } = vi.hoisted(() => ({ params: {} as { section?: string } }));
vi.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), navigate: vi.fn(), push: vi.fn(), dismissTo: vi.fn() }, usePathname: () => '/settings',
  useLocalSearchParams: () => params,
  Stack: { Screen: ({ options }: { options: { headerLeft?: () => ReactNode; headerRight?: () => ReactNode } }) => <>
    <div data-testid="header-left">{options.headerLeft?.()}</div>
    {options.headerRight?.()}
  </> },
}));
vi.mock('../lib/session', async (importOriginal) => ({ ...await importOriginal<typeof import('../lib/session')>(), login: vi.fn() }));
vi.mock('expo-linking', () => ({ openURL: vi.fn().mockResolvedValue(true) }));
// Settings › General's Clear All Local Data imports the approval dialog, which reads the locale.
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));

const baseUrl = 'https://store.test';
const regionId = 'reg_eu';
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
// Answers /info with the plugin contract and /payment-providers with the providers, by URL.
const providersResponse = (providers: unknown[], pluginContract = 6) => vi.fn(async (url: string) =>
  url.includes('/tally/v1/info') ? ok({ contracts: {}, pluginContract })
    : url.includes('/tally/v1/payment-providers') ? ok({ providers }) : new Response(null, { status: 404 }));
const HOW_TO = 'At checkout, pick Card terminal, take the payment on the card terminal, then type its receipt number in Terminal reference.';
const manual = { id: 'pp_system_default', name: 'Manual payment', tillCanTake: true, terminal: false };
const stripe = { id: 'pp_stripe_stripe', name: 'Stripe', tillCanTake: false, terminal: true };

beforeEach(() => {
  vi.stubGlobal('fetch', providersResponse([]));
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  saveSession(localStorage, {
    baseUrl, email: 'admin@store.test',
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature`,
  });
  saveCachedPricing(localStorage, baseUrl, { currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: regionId, currency_code: 'eur' } });
  return import('../lib/card-reader').then(({ resetCardReaderStoreForTests }) => resetCardReaderStoreForTests());
});

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); act(() => setWindowWidth(0)); delete params.section; });

async function mount(children: ReactNode = <SettingsScreen />) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(<SessionProvider>{children}</SessionProvider>); });
  return view;
}

const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('Settings › Card readers', () => {
  it('on a wide window lists Card readers between Printing and Scanner and shows how cards are taken', async () => {
    setWindowWidth(1280, 800);
    await mount();
    const nav = screen.getByTestId('settings-nav-card-readers');
    expect(nav.textContent).toBe('Card readers');
    expect(follows(screen.getByTestId('settings-nav-printing'), nav)).toBe(true);
    expect(follows(nav, screen.getByTestId('settings-nav-scanner'))).toBe(true);
    expect(screen.queryByTestId('settings-card-readers')).toBeNull();
    fireEvent.click(nav);
    expect(screen.getByTestId('settings-card-readers')).toBeTruthy();
    expect(screen.getByTestId('settings-card-readers').textContent).toContain('Readers this till can take card payments with.');
    expect(screen.queryByTestId('settings-card-readers-method')).toBeNull();
    const how = screen.getByTestId('settings-card-readers-how').textContent;
    expect(how).toContain('Terminal reference');
    expect(how).toContain('Card terminal');
    expect(screen.getByTestId('settings-nav-card-readers').getAttribute('aria-selected')).toBe('true');
  });

  it('on a phone lists Card readers between Printing and Scanner', async () => {
    setWindowWidth(0);
    await mount();
    const cardReaders = screen.getByTestId('settings-list-card-readers');
    expect(cardReaders.textContent).toBe('Card readers');
    expect(follows(screen.getByTestId('settings-list-printing'), cardReaders)).toBe(true);
    expect(follows(cardReaders, screen.getByTestId('settings-list-scanner'))).toBe(true);
  });

  it("lists the store's payment providers and whether this till can take each", async () => {
    vi.stubGlobal('fetch', providersResponse([
      { id: 'pp_system_default', name: 'Manual payment', tillCanTake: true, terminal: false },
      { id: 'pp_stripe_stripe', name: 'Stripe', tillCanTake: false, terminal: false },
    ]));
    setWindowWidth(1280, 800);
    await mount();
    fireEvent.click(screen.getByTestId('settings-nav-card-readers'));
    await screen.findByTestId('settings-payment-providers');
    expect(screen.getByTestId('settings-payment-provider-pp_system_default').textContent).toContain('Manual payment');
    expect(screen.getByTestId('settings-payment-provider-pp_system_default-state').textContent).toBe('Taken at this till');
    expect(screen.getByTestId('settings-payment-provider-pp_stripe_stripe').textContent).toContain('Stripe');
    expect(screen.getByTestId('settings-payment-provider-pp_stripe_stripe-state').textContent).toBe('Not at this till');
    expect(screen.getByTestId('settings-card-readers-how')).toBeTruthy();
  });

  it('with no payment providers shows the card note only', async () => {
    setWindowWidth(1280, 800);
    await mount();
    fireEvent.click(screen.getByTestId('settings-nav-card-readers'));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringMatching(`^${baseUrl}/tally/v1/payment-providers`), expect.anything()));
    await act(async () => {});
    expect(screen.getByTestId('settings-card-readers-how')).toBeTruthy();
    expect(screen.queryByTestId('settings-payment-providers')).toBeNull();
  });

  it("lists the region's terminal providers as card readers, each Not paired", async () => {
    vi.stubGlobal('fetch', providersResponse([manual, stripe]));
    setWindowWidth(1280, 800);
    await mount();
    fireEvent.click(screen.getByTestId('settings-nav-card-readers'));
    expect((await screen.findByTestId('settings-card-reader-pp_stripe_stripe')).textContent).toContain('Stripe');
    expect(screen.getByTestId('settings-card-reader-pp_stripe_stripe-state').textContent).toBe('Not paired');
    const group = screen.getByTestId('settings-payment-providers');
    expect(group.textContent).not.toContain('Stripe');
    expect(screen.queryByTestId('settings-payment-provider-pp_stripe_stripe')).toBeNull();
    expect(screen.getByTestId('settings-payment-provider-pp_system_default').textContent).toContain('Manual payment');
    expect(screen.queryByTestId('settings-card-reader-pp_system_default')).toBeNull();
    const how = screen.getByTestId('settings-card-readers-how').textContent;
    expect(how).toBe('These readers take payments from the till once the store turns on card readers. Until then, take the payment on the reader, then type its receipt number in Terminal reference at checkout.');
    expect(screen.queryByText(/isn't available yet/)).toBeNull();
  });

  it("asks for the till's region's providers", async () => {
    setWindowWidth(1280, 800);
    await mount();
    fireEvent.click(screen.getByTestId('settings-nav-card-readers'));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(`${baseUrl}/tally/v1/payment-providers?region_id=${regionId}`, expect.anything()));
  });

  it('on a plugin older than contract 6 lists no readers and says to update the plugin', async () => {
    vi.stubGlobal('fetch', providersResponse([manual, stripe], 5));
    setWindowWidth(1280, 800);
    await mount();
    fireEvent.click(screen.getByTestId('settings-nav-card-readers'));
    await screen.findByTestId('settings-card-readers-update');
    expect(screen.queryByTestId(/^settings-card-readers-(loading|read-failed|read-retry)$/)).toBeNull();
    expect(screen.queryByTestId(/^settings-card-reader-pp_/)).toBeNull();
    expect(screen.getByTestId('settings-card-readers-how').textContent).toContain('No card readers');
  });

  it('with the plugin contract unknown (the /info read fails), says nothing about updating the plugin', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      url.includes('/tally/v1/info') ? new Response(null, { status: 500 })
        : url.includes('/tally/v1/payment-providers') ? ok({ providers: [manual, stripe] }) : new Response(null, { status: 404 })));
    setWindowWidth(1280, 800);
    await mount();
    fireEvent.click(screen.getByTestId('settings-nav-card-readers'));
    await screen.findByTestId('settings-payment-provider-pp_system_default');
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringMatching(`^${baseUrl}/tally/v1/info`), expect.anything()));
    expect(screen.queryByTestId('settings-card-readers-update')).toBeNull();
    expect(screen.queryByTestId(/^settings-card-reader-pp_/)).toBeNull();
    expect(screen.getByTestId('settings-card-readers-read-failed')).toBeTruthy();
    expect(screen.getByTestId('settings-card-readers-how').textContent).toBe(HOW_TO);
  });

  it('with no terminal providers says there are no card readers and how to take a card at checkout', async () => {
    vi.stubGlobal('fetch', providersResponse([manual]));
    setWindowWidth(1280, 800);
    await mount();
    fireEvent.click(screen.getByTestId('settings-nav-card-readers'));
    await screen.findByTestId('settings-payment-provider-pp_system_default');
    // The payment methods can be listed before the plugin's contract is read, which the card readers also wait for.
    await waitFor(() => expect(screen.queryByTestId('settings-card-readers-loading')).toBeNull());
    expect(screen.queryByTestId(/^settings-card-reader-pp_/)).toBeNull();
    expect(screen.queryByTestId('settings-card-readers-update')).toBeNull();
    expect(screen.queryByTestId(/^settings-card-readers-(loading|read-failed|read-retry)$/)).toBeNull();
    const how = screen.getByTestId('settings-card-readers-how').textContent;
    expect(how).toContain('No card readers');
    expect(how).toContain('Terminal reference');
  });
});

describe('Settings › Card readers, while the store has not answered or could not be read (AUDIT 23)', () => {
  // A null contract or null providers is a failed read.
  type Answers = { contract: number | null; providers: unknown[] | null; terminal?: unknown };
  const answer = (url: string, { contract, providers, terminal }: Answers) => {
    if (url.includes('/tally/v1/terminal/readers')) return ok({ readers: [front], defaultReader: 'tmr_front', lockToDefault: false });
    const body = url.includes('/tally/v1/info') ? contract && { contracts: {}, pluginContract: contract, terminal }
      : url.includes('/tally/v1/payment-providers') ? providers && { providers } : null;
    return body ? ok(body) : new Response(null, { status: 500 });
  };
  const stubStore = (answers: Answers) => vi.stubGlobal('fetch', vi.fn(async (url: string) => answer(url, answers)));
  // Holds every answer until the returned function is called.
  function stubHeldStore(answers: Answers) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { await held; return answer(url, answers); }));
    return () => act(async () => { release(); });
  }
  const reads = (path: string) => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes(path)).length;
  const text = (testID: string) => screen.queryByTestId(testID)?.textContent;
  const FAILED = "Couldn't read this store's card readers. Check the connection and try again.";
  const retryButton = () => screen.getByTestId<HTMLButtonElement>('settings-card-readers-read-retry');

  it('says it is loading until the store answers', async () => {
    const release = stubHeldStore({ contract: 6, providers: [manual] });
    await openCardReaders();
    expect(text('settings-card-readers-loading')).toBe('Loading card readers…');
    expect(text('settings-card-readers-how')).toBe(HOW_TO);
    expect(screen.queryByTestId(/^settings-card-readers-(read-failed|read-retry|update)$/)).toBeNull();
    await release();
    await waitFor(() => expect(text('settings-card-readers-how')).toBe(`No card readers are set up for this store. ${HOW_TO}`));
    expect(screen.queryByTestId('settings-card-readers-loading')).toBeNull();
  });

  it.each<[string, Answers]>([
    ['contract', { contract: null, providers: [manual, stripe] }],
    ['contract and the providers', { contract: null, providers: null }],
    ['providers', { contract: 6, providers: null }],
  ])('a failed read of the %s says so with Retry, never that there are no readers', async (_read, answers) => {
    stubStore(answers);
    await openCardReaders();
    const failed = await screen.findByTestId('settings-card-readers-read-failed');
    expect(failed.textContent).toBe(FAILED);
    expect(failed.getAttribute('role')).toBe('alert');
    expect(retryButton().textContent).toBe('Retry');
    expect(text('settings-card-readers-how')).toBe(HOW_TO);
    expect(screen.queryByTestId(/^settings-card-readers-(loading|update)$/)).toBeNull();
    expect(screen.queryByTestId(/^settings-card-reader-pp_/)).toBeNull();
    expect(screen.queryByTestId('settings-payment-provider-pp_system_default') !== null).toBe(answers.providers !== null);
  });

  it.each<[string, Answers, Answers, () => void]>([
    ['the terminal providers', { contract: 6, providers: null }, { contract: 6, providers: [manual, stripe] },
      () => expect(text('settings-card-reader-pp_stripe_stripe-state')).toBe('Not paired')],
    ['a store without readers', { contract: null, providers: [manual] }, { contract: 6, providers: [manual] },
      () => expect(text('settings-card-readers-how')).toBe(`No card readers are set up for this store. ${HOW_TO}`)],
    ["the store's own readers, turned on since", { contract: 22, providers: null },
      { contract: 22, providers: [manual, stripe], terminal: { provider: 'stripe', currency: ['eur'] } },
      () => expect(text('settings-card-reader-tmr_front-state')).toBe('Selected')],
  ])('Retry finds %s; until it answers the message stays and the button is disabled', async (_found, before, after, expectFound) => {
    stubStore(before);
    await openCardReaders();
    await screen.findByTestId('settings-card-readers-read-failed');
    const release = stubHeldStore(after);
    fireEvent.click(retryButton());
    await act(async () => {});
    expect(text('settings-card-readers-read-failed')).toBe(FAILED);
    expect(retryButton().disabled).toBe(true);
    expect(reads('/tally/v1/payment-providers')).toBe(1);
    // One for the plugin contract, one for the terminal.
    expect(reads('/tally/v1/info')).toBe(2);
    await release();
    await waitFor(expectFound);
    expect(screen.queryByTestId(/^settings-card-readers-(loading|read-failed|read-retry)$/)).toBeNull();
  });

  it('a Retry that fails again keeps the message and can be pressed again', async () => {
    stubStore({ contract: null, providers: null });
    await openCardReaders();
    await screen.findByTestId('settings-card-readers-read-failed');
    fireEvent.click(retryButton());
    expect(retryButton().disabled).toBe(true);
    await waitFor(() => expect(retryButton().disabled).toBe(false));
    expect(text('settings-card-readers-read-failed')).toBe(FAILED);
    expect(reads('/tally/v1/payment-providers')).toBe(2);
  });

  it.each(['first read', 'Retry'])('an answer to the %s of an earlier session changes nothing', async (read) => {
    let auth!: ReturnType<typeof useSession>;
    function Auth() { auth = useSession(); return null; }
    if (read === 'Retry') stubStore({ contract: null, providers: null });
    const release = read === 'first read' ? stubHeldStore({ contract: 6, providers: [manual, stripe] }) : undefined;
    setWindowWidth(1280, 800);
    await mount(<><Auth /><SettingsScreen /></>);
    fireEvent.click(screen.getByTestId('settings-nav-card-readers'));
    let releaseRetry = release;
    if (read === 'Retry') {
      await screen.findByTestId('settings-card-readers-read-failed');
      releaseRetry = stubHeldStore({ contract: 6, providers: [manual, stripe] });
      fireEvent.click(retryButton());
    }
    vi.mocked(login).mockResolvedValue({ ...loadSession(localStorage)!, token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 90000 }))}.signature` });
    const releaseNext = stubHeldStore({ contract: null, providers: null });
    await act(async () => { await auth.signIn(baseUrl, 'admin@store.test', 'secret'); });
    expect(text('settings-card-readers-loading')).toBe('Loading card readers…');
    expect(screen.queryByTestId('settings-card-readers-read-failed')).toBeNull();
    await releaseRetry!();
    expect(text('settings-card-readers-loading')).toBe('Loading card readers…');
    expect(screen.queryByTestId(/^settings-(card-reader|payment-provider)-pp_/)).toBeNull();
    await releaseNext();
    await screen.findByTestId('settings-card-readers-read-failed');
    expect(retryButton().disabled).toBe(false);
  });
});

// ADR 0027: on contract 22 with `terminal` on /info for the till's currency, the group lists the store's Stripe readers.
const front = { id: 'tmr_front', label: 'Front counter', status: 'online', default: true };
const back = { id: 'tmr_back', label: 'Back counter', status: 'online', default: false };
const patio = { id: 'tmr_patio', label: 'Patio', status: 'offline', default: false };
const terminalStore = (readers: unknown, terminal: unknown = { provider: 'stripe', currency: ['eur'] }) => vi.fn(async (url: string) =>
  url.includes('/tally/v1/terminal/readers') ? (readers === null ? new Response(null, { status: 503 }) : ok(readers))
    : url.includes('/tally/v1/info') ? ok({ contracts: {}, pluginContract: 22, terminal })
      : url.includes('/tally/v1/payment-providers') ? ok({ providers: [manual, stripe] }) : new Response(null, { status: 404 }));

const readersReads = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/tally/v1/terminal/readers')).length;

async function openCardReaders() {
  setWindowWidth(1280, 800);
  await mount();
  fireEvent.click(screen.getByTestId('settings-nav-card-readers'));
}

describe("Settings › Card readers, the store's Stripe readers (ADR 0027)", () => {
  it('shows the payment method for each Smart reader under the Card readers nav entry', async () => {
    vi.stubGlobal('fetch', terminalStore({ readers: [front, back], defaultReader: 'tmr_front', lockToDefault: false }));
    await openCardReaders();
    const method = cardPaymentMode(TILL_PAYMENT_METHODS)?.method;
    for (const reader of [front, back]) {
      expect((await screen.findByTestId(`settings-card-reader-${reader.id}-method`)).textContent).toBe(method);
    }
    expect(screen.getByTestId('settings-card-readers').textContent).toContain('Smart readers');
    expect(screen.getByTestId('settings-nav-card-readers').textContent).toBe('Card readers');
  });

  it('lists each reader with Online/Offline; the chosen row reads Selected and Use this reader moves it', async () => {
    vi.stubGlobal('fetch', terminalStore({ readers: [front, back, patio], defaultReader: 'tmr_front', lockToDefault: false }));
    await openCardReaders();
    expect((await screen.findByTestId('settings-card-reader-tmr_front')).textContent).toContain('Front counter');
    expect(screen.getByTestId('settings-card-readers').textContent)
      .toContain('The store drives these over the network. This till pays with the selected one.');
    expect(screen.getByTestId('settings-card-reader-tmr_back').textContent).toContain('Back counter');
    expect(screen.getByTestId('settings-card-reader-tmr_patio').textContent).toContain('Patio');
    const online = screen.getByTestId('settings-card-reader-tmr_front-status');
    const offline = screen.getByTestId('settings-card-reader-tmr_patio-status');
    expect(online).not.toBe(offline);
    expect(online.textContent).toBe('Online');
    expect(offline.textContent).toBe('Offline');
    expect(online.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(offline.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(screen.queryByTestId('settings-card-reader-tmr_patio-use')).toBeNull();
    expect(screen.getByTestId('settings-card-reader-tmr_front-state').textContent).toBe('Selected');
    expect(screen.queryByTestId('settings-card-reader-tmr_front-use')).toBeNull();
    expect(screen.getByTestId('settings-card-reader-tmr_back-use').textContent).toBe('Use this reader');
    expect(screen.queryByTestId('settings-card-readers-how')).toBeNull();
    expect(screen.getByTestId('settings-payment-providers')).toBeTruthy();
    fireEvent.click(screen.getByTestId('settings-card-reader-tmr_back-use'));
    expect(localStorage.getItem(`medusapos.card-reader.${baseUrl}`)).toBe('tmr_back');
    await waitFor(() => expect(screen.getByTestId('settings-card-reader-tmr_back-state').textContent).toBe('Selected'));
    expect(screen.getByTestId('settings-card-reader-tmr_front-use').textContent).toBe('Use this reader');
  });

  it('opening it reads the readers the till already holds once more, and choosing one reads once', async () => {
    const answer = (...readers: object[]) => ({ readers, defaultReader: 'tmr_front', lockToDefault: false });
    vi.stubGlobal('fetch', terminalStore(answer(front, back, patio)));
    const session = loadSession(localStorage)!;
    const till = renderHook((choice: string | null) => useStoreTerminal(session, 'EUR', choice), { initialProps: null as string | null });
    await waitFor(() => expect(till.result.current?.readers?.readers).toHaveLength(3));
    expect(readersReads()).toBe(1);
    vi.stubGlobal('fetch', terminalStore(answer(front, back, { ...patio, status: 'online' })));
    await openCardReaders();
    // The last list stays while it reads.
    expect(screen.getByTestId('settings-card-reader-tmr_patio-status').textContent).toBe('Offline');
    await waitFor(() => expect(screen.getByTestId('settings-card-reader-tmr_patio-status').textContent).toBe('Online'));
    expect(readersReads()).toBe(1);
    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-card-reader-tmr_back-use'));
      till.rerender('tmr_back');
    });
    await act(async () => {});
    expect(readersReads()).toBe(2);
  });

  it('opened with nothing read yet, sends one readers request in all', async () => {
    vi.stubGlobal('fetch', terminalStore({ readers: [front], defaultReader: 'tmr_front', lockToDefault: false }));
    await openCardReaders();
    await screen.findByTestId('settings-card-reader-tmr_front');
    await act(async () => {});
    expect(readersReads()).toBe(1);
  });

  it("shows Selected when the store's only reader is offline", async () => {
    vi.stubGlobal('fetch', terminalStore({ readers: [patio], defaultReader: null, lockToDefault: false }));
    await openCardReaders();
    expect((await screen.findByTestId('settings-card-reader-tmr_patio-state')).textContent).toBe('Selected');
    expect(screen.queryByTestId('settings-card-reader-tmr_patio-use')).toBeNull();
  });

  it('keeps the selected reader and shows an alert until a later choice is saved', async () => {
    vi.stubGlobal('fetch', terminalStore({ readers: [front, back], defaultReader: 'tmr_front', lockToDefault: false }));
    await openCardReaders();
    const chooseBack = await screen.findByTestId('settings-card-reader-tmr_back-use');
    const setItem = localStorage.setItem.bind(localStorage);
    const write = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith('medusapos.card-reader.')) throw new Error('Storage unavailable');
      setItem(key, value);
    });
    try {
      fireEvent.click(chooseBack);
      const alert = screen.getByTestId('settings-card-readers-save-failed');
      expect(alert.getAttribute('role')).toBe('alert');
      expect(alert.textContent).toBe("Couldn't save the card reader on this device. Nothing changed.");
      expect(screen.getByTestId('settings-card-reader-tmr_front-state').textContent).toBe('Selected');
    } finally {
      write.mockRestore();
    }
    fireEvent.click(screen.getByTestId('settings-card-reader-tmr_back-use'));
    expect((await screen.findByTestId('settings-card-reader-tmr_back-state')).textContent).toBe('Selected');
    expect(screen.queryByTestId('settings-card-readers-save-failed')).toBeNull();
  });

  it('with lockToDefault the default row reads Set by the store and no row has a button', async () => {
    localStorage.setItem(`medusapos.card-reader.${baseUrl}`, 'tmr_back');
    vi.stubGlobal('fetch', terminalStore({ readers: [front, back], defaultReader: 'tmr_front', lockToDefault: true }));
    await openCardReaders();
    expect((await screen.findByTestId('settings-card-reader-tmr_front-state')).textContent).toBe('Set by the store');
    expect(screen.queryByTestId('settings-card-reader-tmr_back-state')).toBeNull();
    expect(screen.queryByTestId(/^settings-card-reader-.*-use$/)).toBeNull();
  });

  it('says where to add readers when the store has none', async () => {
    vi.stubGlobal('fetch', terminalStore({ readers: [], defaultReader: null, lockToDefault: false }));
    await openCardReaders();
    expect((await screen.findByTestId('settings-card-readers-empty')).textContent).toBe("No card readers are set up for this store. Register them in Stripe, at the store's Terminal location.");
    const group = screen.getByTestId('settings-card-readers').textContent;
    expect(group).not.toContain('Smart readers');
    expect(group).not.toContain('the selected one');
    expect(group).toContain('Readers this till can take card payments with.');
    expect(screen.queryByTestId('settings-card-readers-failed')).toBeNull();
  });

  it("says so when the readers read fails", async () => {
    vi.stubGlobal('fetch', terminalStore(null));
    await openCardReaders();
    expect((await screen.findByTestId('settings-card-readers-failed')).textContent).toBe("Couldn't load the store's card readers.");
    expect(screen.getByTestId('settings-card-readers-failed').getAttribute('role')).toBe('alert');
    expect(screen.getByTestId('settings-card-readers').textContent).toContain('Smart readers');
    expect(screen.queryByTestId('settings-card-readers-empty')).toBeNull();
    expect(screen.queryByTestId('settings-card-readers-how')).toBeNull();
  });

  it('Retry reads a failed list again, is disabled while it reads, and works again after a second failure', async () => {
    vi.stubGlobal('fetch', terminalStore(null));
    await openCardReaders();
    const retry = await screen.findByTestId<HTMLButtonElement>('settings-card-readers-retry');
    expect(retry.textContent).toBe('Retry');
    fireEvent.click(retry);
    expect(retry.disabled).toBe(true);
    await waitFor(() => expect(retry.disabled).toBe(false));
    expect(readersReads()).toBe(2);
    expect(screen.getByTestId('settings-card-readers-failed')).toBeTruthy();
    vi.stubGlobal('fetch', terminalStore({ readers: [front], defaultReader: 'tmr_front', lockToDefault: false }));
    // React Native Web hands a button its new `disabled` in an effect after the paint: a press before that is dropped.
    await waitFor(() => { fireEvent.click(retry); expect(retry.disabled).toBe(true); });
    expect(await screen.findByTestId('settings-card-reader-tmr_front')).toBeTruthy();
    expect(screen.queryByTestId(/^settings-card-readers-(failed|retry)$/)).toBeNull();
  });

  it("flag off for the till's currency: today's group, and the readers route is never called", async () => {
    vi.stubGlobal('fetch', terminalStore({ readers: [front], defaultReader: 'tmr_front', lockToDefault: false }, { provider: 'stripe', currency: ['gbp'] }));
    await openCardReaders();
    expect((await screen.findByTestId('settings-card-reader-pp_stripe_stripe-state')).textContent).toBe('Not paired');
    expect(screen.getByTestId('settings-card-readers-how')).toBeTruthy();
    expect(screen.queryByTestId('settings-card-reader-tmr_front')).toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/terminal/'))).toBe(false);
  });
});
