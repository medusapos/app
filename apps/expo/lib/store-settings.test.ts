import { describe, expect, it, vi } from 'vitest';
import { READ_LIMIT_MS } from './limited-fetch';
import { NO_POS_ACCESS_MESSAGE, type SessionStorage } from './session';
import type { StoreSettings as PricingSettings } from '@tallyui/core';
import {
  buildReceiptDataFromPosOrder, createOrderBuilder, createTaxContext, finalizeOrder, sameSale, toOrderCreateEnvelope, type OrderBuilder, type PosOrder,
} from '@tallyui/pos';
import {
  clearSettingsRegion, fetchStoreSettings, fetchTaxRates, formatTaxRate, loadCachedPricing, loadCachedSettings, loadSettingsChoice,
  saleTaxLabels, saveCachedPricing, saveCachedSettings, saveSettingsChoice, StoreSettingsError, type StoreSettings, withTaxNames,
} from './store-settings';

const session = { baseUrl: 'http://localhost:9000', email: 'admin@tally.test', token: 'jwt' };
const settings: StoreSettings = {
  storeName: 'Default Store', currency: 'EUR',
  location: { id: 'loc_1', name: 'European Warehouse', addressLine: 'Street 1, Copenhagen', receiptAddress: 'Street 1\nCopenhagen\nDK', countryCode: 'dk' },
  salesChannel: { id: 'sc_1', name: 'Shop floor' },
  regions: [{ id: 'reg_de', name: 'Germany' }, { id: 'reg_eu', name: 'Europe' }],
};
const pricing: PricingSettings = {
  currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 190000, reduced: 70000 },
  pricingContext: { region_id: 'reg_de', currency_code: 'eur', publishable_key: 'pk_1' },
};
function resources(): Record<string, unknown>[] {
  return [
    { stores: [{ name: 'Default Store', default_sales_channel_id: 'sc_1', supported_currencies: [
      { currency_code: 'usd', is_default: false }, { currency_code: 'eur', is_default: true },
    ] }] },
    { sales_channel: { id: 'sc_1', name: 'Shop floor', stock_locations: [
      { id: 'loc_1', name: 'European Warehouse', address: { country_code: 'DK', city: 'Copenhagen', address_1: 'Street 1' } },
      { id: 'loc_2', name: 'Other Warehouse', address: { country_code: 'DE' } },
    ] } },
    { regions: [{ id: 'reg_de', name: 'Germany', currency_code: 'eur' }, { id: 'reg_eu', name: 'Europe', currency_code: 'eur' }] },
  ];
}
function fetcher(bodies = resources(), info?: Response) {
  const fetchImpl = vi.fn<typeof fetch>();
  for (const body of bodies) fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify(body)));
  // Keep the response queue and call history specific to the admin requests.
  return new Proxy(fetchImpl, {
    apply(target, thisArg, args) {
      if (String(args[0]).includes('/tally/v1/info')) return Promise.resolve(info ?? new Response('', { status: 404 }));
      return Reflect.apply(target, thisArg, args);
    },
  });
}
function memoryStorage(): SessionStorage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
}

describe('fetchStoreSettings', () => {
  it('S1: rejects as unreachable after 30 seconds when the store never answers', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(() => new Promise<Response>(() => {})));
      const read = vi.fn(), failed = vi.fn();
      void fetchStoreSettings(session).then(read, failed);
      await vi.advanceTimersByTimeAsync(READ_LIMIT_MS - 1);
      expect(read).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(failed).toHaveBeenCalledWith(expect.objectContaining({ code: 'unreachable' }));
    } finally { vi.unstubAllGlobals(); vi.useRealTimers(); }
  });
  it('S2: returns the settings without tax rates after 30 seconds when tax regions never answer', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = fetcher();
      fetchImpl.mockImplementation(() => new Promise<Response>(() => {}));
      vi.stubGlobal('fetch', fetchImpl);
      const read = vi.fn();
      void fetchStoreSettings(session).then(read);
      await vi.advanceTimersByTimeAsync(READ_LIMIT_MS - 1);
      expect(fetchImpl).toHaveBeenLastCalledWith(expect.stringContaining('/admin/tax-regions?'), expect.anything());
      expect(read).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledWith(settings);
      expect(read.mock.calls[0][0].taxRates).toBeUndefined();
    } finally { vi.unstubAllGlobals(); vi.useRealTimers(); }
  });
  it.each([
    ['S6', '/tally/v1/info', 'headers'],
    ['S7', '/admin/regions', 'headers'],
    ['S8', '/admin/regions', 'body'],
    ['S10', '/tally/v1/info', 'body'],
  ])('%s: rejects as unreachable at 30 seconds when only the %s %s never arrive', async (_, endpoint, part) => {
    vi.useFakeTimers();
    try {
      const answer = fetcher([...resources(), { tax_regions: [] }]);
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
        if (!String(url).includes(endpoint)) return answer(url, init);
        if (part === 'headers') return new Promise<Response>(() => {});
        const signal = init!.signal!;
        const response = new Response();
        response.json = () => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('The user aborted a request.', 'AbortError')));
        });
        return response;
      }));
      const read = vi.fn(), failed = vi.fn();
      void fetchStoreSettings(session).then(read, failed);
      await vi.advanceTimersByTimeAsync(READ_LIMIT_MS - 1);
      expect(read).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(failed).toHaveBeenCalledWith(expect.any(StoreSettingsError));
      expect(failed.mock.calls[0][0]).toMatchObject({ code: 'unreachable', message: 'Could not reach the store.' });
    } finally { vi.unstubAllGlobals(); vi.useRealTimers(); }
  });
  it('S9: uses the default channel and first location when /tally/v1/info fails immediately', async () => {
    const answer = fetcher();
    const result = await fetchStoreSettings(session, async (url, init) => {
      if (String(url).includes('/tally/v1/info')) throw new TypeError('Failed to fetch');
      return answer(url, init);
    });
    expect(answer.mock.calls[1][0]).toContain('/admin/sales-channels/sc_1?');
    expect(result).toEqual(settings);
  });
  it('reads the advertised channel and uses its advertised stock location', async () => {
    const bodies = resources();
    bodies[1] = { sales_channel: { ...(bodies[1].sales_channel as Record<string, unknown>), id: 'sc_2' } };
    const fetchImpl = fetcher(bodies, Response.json({ saleChannel: { id: 'sc_2', stockLocationId: 'loc_2' } }));
    const result = await fetchStoreSettings(session, fetchImpl);
    expect(fetchImpl.mock.calls[1][0]).toContain('/admin/sales-channels/sc_2?');
    expect(result.salesChannel).toEqual({ id: 'sc_2', name: 'Shop floor' });
    expect(result.location).toMatchObject({ id: 'loc_2', countryCode: 'de' });
  });
  it('uses the first location when only the channel is advertised', async () => {
    const fetchImpl = fetcher(resources(), Response.json({ saleChannel: { id: 'sc_1' } }));
    expect((await fetchStoreSettings(session, fetchImpl)).location).toEqual(settings.location);
  });
  it.each([
    [undefined, 'The default sales channel has no stock location. Connect one in Medusa Admin under Settings, Locations & Shipping.'],
    [Response.json({ saleChannel: { id: 'sc_plugin' } }), "The plugin's sales channel has no stock location. Connect one in Medusa Admin under Settings, Locations & Shipping."],
  ] as const)('reports the channel missing a stock location: %s → %s', async (info, message) => {
    const bodies = resources();
    bodies[1] = { sales_channel: { stock_locations: [] } };
    await expect(fetchStoreSettings(session, fetcher(bodies, info))).rejects.toMatchObject({
      code: 'misconfigured', message, page: 'locations',
    });
  });
  it.each<[string, number, Record<string, unknown>, string, string]>([
    ['default currency', 0, { stores: [{ name: 'Shop', default_sales_channel_id: 'sc_1', supported_currencies: [{ currency_code: 'usd', is_default: false }] }] },
      'The store has no default currency. Set one in Medusa Admin under Settings, Store.', 'store'],
    ['default sales channel', 0, { stores: [{ name: 'Shop', default_sales_channel_id: null, supported_currencies: [{ currency_code: 'eur', is_default: true }] }] },
      'The store has no default sales channel. Set one in Medusa Admin under Settings, Store.', 'store'],
    ['name', 0, { stores: [{ name: null, default_sales_channel_id: 'sc_1', supported_currencies: [{ currency_code: 'eur', is_default: true }] }] },
      'The store has no name. Set one in Medusa Admin under Settings, Store.', 'store'],
    ['country at its stock location', 1, { sales_channel: { stock_locations: [{ id: 'loc_1', name: 'European Warehouse', address: null }] } },
      'The stock location has no country. Set its address in Medusa Admin under Settings, Locations & Shipping.', 'locations'],
    ['country at its stock location (an empty one)', 1, { sales_channel: { stock_locations: [{ id: 'loc_1', name: 'European Warehouse', address: { country_code: '' } }] } },
      'The stock location has no country. Set its address in Medusa Admin under Settings, Locations & Shipping.', 'locations'],
  ])('a store without a %s says what to set, and where', async (_missing, index, body, message, page) => {
    const bodies = resources();
    bodies[index] = body;
    await expect(fetchStoreSettings(session, fetcher(bodies))).rejects.toMatchObject({ code: 'misconfigured', message, page });
  });
  it('rejects an advertised location outside the channel', async () => {
    const fetchImpl = fetcher(resources(), Response.json({ saleChannel: { id: 'sc_1', stockLocationId: 'loc_9' } }));
    await expect(fetchStoreSettings(session, fetchImpl)).rejects.toMatchObject({
      code: 'misconfigured', page: 'locations',
      message: "The plugin's stock location is not connected to its sales channel. Connect it in Medusa Admin under Settings, Locations & Shipping.",
    });
  });
  it('uses the default channel and first location when /info answers 500', async () => {
    const fetchImpl = fetcher(resources(), new Response('', { status: 500 }));
    expect(await fetchStoreSettings(session, fetchImpl)).toEqual(settings);
    expect(fetchImpl.mock.calls[1][0]).toContain('/admin/sales-channels/sc_1?');
  });
  it('maps a 403 on admin/stores to forbidden', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 403 }));
    await expect(fetchStoreSettings(session, fetchImpl)).rejects.toMatchObject({ code: 'forbidden', message: NO_POS_ACCESS_MESSAGE });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('/admin/stores?'), {
      headers: { Authorization: 'Bearer jwt' },
    });
  });
  it('still maps a 500 to unreachable', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 500 }));
    await expect(fetchStoreSettings(session, fetchImpl)).rejects.toMatchObject({ code: 'unreachable', page: undefined });
  });
  it('reads the store name, default currency, first location, sales channel, region names and tax rate names for display, with no price-preference reads', async () => {
    const fetchImpl = fetcher([...resources(), { tax_regions: [
      { id: 'txreg_dk_84', country_code: 'dk', province_code: 'dk-84', tax_rates: [{ id: 'txr_p', name: 'Capital', rate: 30, is_default: true }] },
      { id: 'txreg_dk', country_code: 'dk', province_code: null, tax_rates: [
        { id: 'txr_r', name: 'Reduced', code: 'R', rate: 12.5, is_default: false },
        { id: 'txr_d', name: 'Standard', code: 'S', rate: 25, is_default: true },
      ] },
    ] }]);
    expect(await fetchStoreSettings(session, fetchImpl)).toEqual({ ...settings, taxRates: [
      { name: 'Standard', rate: 25, isDefault: true }, { name: 'Reduced', rate: 12.5, isDefault: false },
    ] });
    expect(fetchImpl.mock.calls).toEqual([
      '/admin/stores?fields=id,name,default_sales_channel_id,supported_currencies.currency_code,supported_currencies.is_default',
      '/admin/sales-channels/sc_1?fields=id,name,stock_locations.id,stock_locations.name,stock_locations.address.*',
      '/admin/regions?limit=1000&fields=id,name,metadata',
      '/admin/tax-regions?country_code=dk&limit=1000&fields=id,country_code,province_code,*tax_rates',
    ].map((path) => [`${session.baseUrl}${path}`, { headers: { Authorization: 'Bearer jwt' } }]));
  });
  it.each([
    ['answers 500', null],
    ['has no tax_regions array', { tax_regions: 'txreg_dk' }],
    ['has no country-level region', { tax_regions: [{ id: 'txreg_dk_84', province_code: 'dk-84', tax_rates: [{ name: 'Capital', rate: 30, is_default: true }] }] }],
  ])('opens without tax rates when the tax-rate read %s', async (_, body) => {
    const fetchImpl = fetcher();
    fetchImpl.mockResolvedValueOnce(body === null ? new Response(null, { status: 500 }) : new Response(JSON.stringify(body)));
    const result = await fetchStoreSettings(session, fetchImpl);
    expect(result).not.toHaveProperty('taxRates');
    expect(result).toEqual(settings);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
  it('drops a tax rate with no name and keeps a rate: null entry by name with no rate', async () => {
    const result = await fetchStoreSettings(session, fetcher([...resources(), { tax_regions: [{ id: 'txreg_dk', province_code: null, tax_rates: [
      { id: 'txr_x', rate: 5, is_default: false }, { id: 'txr_e', name: '', rate: 6, is_default: false },
      { id: 'txr_z', name: 'Zero rated', rate: null, is_default: false }, null,
    ] }] }]));
    expect(result.taxRates).toEqual([{ name: 'Zero rated', isDefault: false }]);
    expect(result.taxRates?.[0]).not.toHaveProperty('rate');
  });
  it('leaves the sales channel out when it has no name', async () => {
    const bodies = resources();
    const { name: _, ...channel } = bodies[1].sales_channel as Record<string, unknown>;
    bodies[1] = { sales_channel: channel };
    const result = await fetchStoreSettings(session, fetcher(bodies));
    expect(result.salesChannel).toBeUndefined();
    expect(result).not.toHaveProperty('salesChannel');
    expect(result.storeName).toBe('Default Store');
  });
  it.each([500, 401])('opens without region names when the regions read answers %s', async (status) => {
    const fetchImpl = fetcher(resources().slice(0, 2));
    fetchImpl.mockResolvedValueOnce(new Response(null, { status }));
    const result = await fetchStoreSettings(session, fetchImpl);
    expect(result).not.toHaveProperty('regions');
    expect(result.salesChannel).toEqual(settings.salesChannel);
    expect(result.location).toEqual(settings.location);
    // The display-only tax-rate read still follows.
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
  it('opens without region names when the regions body has no array', async () => {
    const bodies = resources();
    bodies[2] = { regions: 'reg_de' };
    expect(await fetchStoreSettings(session, fetcher(bodies))).not.toHaveProperty('regions');
  });
  it('keeps only region entries with a string id and name', async () => {
    const bodies = resources();
    bodies[2] = { regions: [{ id: 'reg_de', name: 'Germany' }, { id: 42, name: 'Bad' }, { id: 'reg_x' }, null] };
    expect((await fetchStoreSettings(session, fetcher(bodies))).regions).toEqual([{ id: 'reg_de', name: 'Germany' }]);
  });
  it.each([0, 1])('maps a 401 at resource %s to unauthorized', async (index) => {
    const fetchImpl = fetcher(resources().slice(0, index));
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(fetchStoreSettings(session, fetchImpl)).rejects.toMatchObject({ code: 'unauthorized' });
    expect(fetchImpl).toHaveBeenCalledTimes(index + 1);
  });
  it('maps fetch failures and other HTTP errors to unreachable', async () => {
    for (const fetchImpl of [
      vi.fn<() => Promise<Response>>().mockRejectedValue(new TypeError('Failed to fetch')),
      vi.fn<() => Promise<Response>>().mockResolvedValue(new Response(null, { status: 503 })),
    ]) {
      await expect(fetchStoreSettings(session, fetchImpl)).rejects.toBeInstanceOf(StoreSettingsError);
      await expect(fetchStoreSettings(session, fetchImpl)).rejects.toMatchObject({ code: 'unreachable', page: undefined });
    }
  });
  it.each([
    [0, { stores: [{ name: 'Store', default_sales_channel_id: 'sc_1', supported_currencies: [] }] }, 'default currency'],
    [0, { stores: [{ name: 'Store', supported_currencies: [{ currency_code: 'eur', is_default: true }] }] }, 'default sales channel'],
    [1, { sales_channel: { stock_locations: [] } }, 'stock location'],
  ] as const)('reports missing configuration at resource %s', async (index, body, missing) => {
    const bodies = resources();
    bodies[index] = body;
    await expect(fetchStoreSettings(session, fetcher(bodies))).rejects.toMatchObject({
      code: 'misconfigured', message: expect.stringContaining(missing),
    });
  });
  it.each([
    [{ country_code: 'DK', city: 'Copenhagen' }, 'Copenhagen'],
    [{ country_code: 'DK', address_1: 'Street 1' }, 'Street 1'],
    [{ country_code: 'DK' }, undefined],
  ])('joins only the address parts present: %j', async (address, addressLine) => {
    const bodies = resources();
    bodies[1] = { sales_channel: { stock_locations: [{ id: 'loc_1', name: 'Warehouse', address }] } };
    expect((await fetchStoreSettings(session, fetcher(bodies))).location.addressLine).toBe(addressLine);
  });
  it.each([
    [{ address_1: 'Nørregade 1', address_2: '2nd floor', postal_code: '1165', city: 'Copenhagen', province: 'Capital', phone: '+45 1234 5678' },
      'Nørregade 1\n2nd floor\n1165 Copenhagen\nCapital\nDK\n+45 1234 5678'],
    [{ city: 'Copenhagen' }, 'Copenhagen\nDK'],
    [{ postal_code: '1165' }, '1165\nDK'],
    [{ phone: '+45 1234 5678' }, '+45 1234 5678'],
    [{}, undefined],
  ] as const)('builds receipt lines from the available address parts: %j', async (parts, expected) => {
    const bodies = resources();
    const address = { country_code: 'DK', ...parts };
    bodies[1] = { sales_channel: { stock_locations: [{ id: 'loc_1', name: 'Warehouse', address }] } };
    const { location } = await fetchStoreSettings(session, fetcher(bodies));
    expect(location.receiptAddress).toBe(expected);
    if (expected === undefined) expect(location).not.toHaveProperty('receiptAddress');
  });
});

describe('fetchTaxRates', () => {
  const answer = (tax_rates: unknown) => Response.json({ tax_regions: [{ province_code: 'dk-84', tax_rates: [{ name: 'Capital', rate: 30 }] }, { province_code: null, tax_rates }] });
  it('reads the list of the country with one request, the default first', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(answer([
      { name: 'Reduced', rate: 12.5, is_default: false }, { name: 'Standard', rate: 25, is_default: true }, { name: 'Zero', rate: 0, is_default: false },
    ]));
    expect(await fetchTaxRates(session, 'dk', fetchImpl)).toEqual([
      { name: 'Standard', rate: 25, isDefault: true }, { name: 'Reduced', rate: 12.5, isDefault: false }, { name: 'Zero', rate: 0, isDefault: false },
    ]);
    expect(fetchImpl.mock.calls).toEqual([[
      `${session.baseUrl}/admin/tax-regions?country_code=dk&limit=1000&fields=id,country_code,province_code,*tax_rates`, { headers: { Authorization: 'Bearer jwt' } },
    ]]);
  });
  it('answers an empty list as an empty list', async () => {
    expect(await fetchTaxRates(session, 'dk', vi.fn<typeof fetch>().mockResolvedValue(answer([])))).toEqual([]);
  });
  it.each<[string, () => Promise<Response>]>([
    ['fails', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['answers 500', async () => new Response(null, { status: 500 })],
    ['is refused with a list in it', async () => new Response(await answer([]).text(), { status: 401 })],
    ['is no JSON', async () => new Response('<html>')],
    ['has no list', async () => answer('none')],
    ['has no region for the country', async () => Response.json({ tax_regions: [] })],
  ])('answers nothing when the request %s', async (_, read) => {
    expect(await fetchTaxRates(session, 'dk', vi.fn<typeof fetch>().mockImplementation(read))).toBeUndefined();
  });

  it('answers nothing after 30 seconds when the store never answers', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(() => new Promise<Response>(() => {})));
      const done = vi.fn();
      void fetchTaxRates(session, 'dk').then(done);
      await vi.advanceTimersByTimeAsync(READ_LIMIT_MS - 1);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalledExactlyOnceWith(undefined);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
});

describe('formatTaxRate', () => {
  it.each([
    [5.5, '5.5%', '5,5%'], [25, '25%', '25%'], [0, '0%', '0%'], [12.3456, '12.3456%', '12,3456%'], [12.34567, '12.3457%', '12,3457%'],
    [1000, '1000%', '1000%'], [undefined, '—', '—'],
  ])('writes %s with the decimal sign of the till', (rate, english, french) => {
    expect(formatTaxRate({ name: 'Tax', rate, isDefault: false }, 'en-GB')).toBe(english);
    expect(formatTaxRate({ name: 'Tax', rate, isDefault: false }, 'fr-FR')).toBe(french);
    expect(formatTaxRate({ name: 'Tax', rate, isDefault: true }, 'fr-FR')).toBe(`${french} · Default`);
  });
});

describe('settings cache', () => {
  it('reads and caches only string region increments', async () => {
    const bodies = resources();
    bodies[2] = { regions: [
      { id: 'reg_de', name: 'Germany', metadata: { tally_cash_rounding_increment: '0.05' } },
      { id: 'reg_eu', name: 'Europe', metadata: { tally_cash_rounding_increment: 0.05 } },
    ] };
    const result = await fetchStoreSettings(session, fetcher(bodies));
    expect(result.regions).toStrictEqual([{ id: 'reg_de', name: 'Germany', cashRoundingIncrement: '0.05' }, { id: 'reg_eu', name: 'Europe' }]);
    const storage = memoryStorage();
    saveCachedSettings(storage, session.baseUrl, result);
    expect(loadCachedSettings(storage, session.baseUrl)?.regions).toStrictEqual(result.regions);
  });
  it('drops a malformed cached increment but keeps the region', () => {
    const storage = memoryStorage();
    storage.setItem(`medusapos.settings.${session.baseUrl}`, JSON.stringify({ ...settings,
      regions: [{ id: 'reg_de', name: 'Germany', cashRoundingIncrement: 5 }] }));
    expect(loadCachedSettings(storage, session.baseUrl)?.regions).toStrictEqual([{ id: 'reg_de', name: 'Germany' }]);
  });
  it('loads an older entry without the sales channel and region names', () => {
    const storage = memoryStorage();
    const { salesChannel: _, regions: __, ...older } = settings;
    storage.setItem(`medusapos.settings.${session.baseUrl}`, JSON.stringify(older));
    const loaded = loadCachedSettings(storage, session.baseUrl);
    expect(loaded).toEqual(older);
    expect(loaded).not.toHaveProperty('salesChannel');
    expect(loaded).not.toHaveProperty('regions');
  });
  it.each([
    { salesChannel: { id: 'sc_1' } }, { salesChannel: 'sc_1' },
    { regions: 'reg_de' }, { regions: [{ id: 'reg_de' }] }, { regions: [null] },
  ])('drops a malformed sales channel or region names but keeps the entry %j', (override) => {
    const storage = memoryStorage();
    storage.setItem(`medusapos.settings.${session.baseUrl}`, JSON.stringify({ ...settings, ...override }));
    const loaded = loadCachedSettings(storage, session.baseUrl);
    expect(loaded).not.toBeNull();
    expect(loaded?.storeName).toBe('Default Store');
    expect(loaded).not.toHaveProperty(Object.keys(override)[0]);
  });
  it('round-trips and clears independently per backend', () => {
    const storage = memoryStorage();
    const otherUrl = 'https://other.test';
    const other = { ...settings, storeName: 'Other', currency: 'USD' };
    expect(loadCachedSettings(storage, session.baseUrl)).toBeNull();
    saveCachedSettings(storage, session.baseUrl, settings);
    saveCachedSettings(storage, otherUrl, other);
    expect(storage.getItem(`medusapos.settings.${session.baseUrl}`)).toBe(JSON.stringify(settings));
    expect(loadCachedSettings(storage, session.baseUrl)).toEqual(settings);
    expect(loadCachedSettings(storage, otherUrl)).toEqual(other);
  });
  it('round-trips the tax rate names', () => {
    const storage = memoryStorage();
    const withRates = { ...settings, taxRates: [{ name: 'Standard', rate: 25, isDefault: true }, { name: 'Zero rated', isDefault: false }] };
    saveCachedSettings(storage, session.baseUrl, withRates);
    expect(loadCachedSettings(storage, session.baseUrl)).toEqual(withRates);
    expect(loadCachedSettings(storage, session.baseUrl)?.taxRates?.[1]).not.toHaveProperty('rate');
  });
  it.each([
    { taxRates: 'Standard' }, { taxRates: [{ name: 25, rate: 25, isDefault: true }] },
  ])('drops malformed tax rates but keeps the entry %j', (override) => {
    const storage = memoryStorage();
    storage.setItem(`medusapos.settings.${session.baseUrl}`, JSON.stringify({ ...settings, ...override }));
    expect(loadCachedSettings(storage, session.baseUrl)).toEqual(settings);
  });
  it('accepts an older entry that still carries taxRatePpm and pricesIncludeTax, without them', () => {
    const storage = memoryStorage();
    storage.setItem(`medusapos.settings.${session.baseUrl}`, JSON.stringify({ ...settings, taxRatePpm: 250000, pricesIncludeTax: false }));
    expect(loadCachedSettings(storage, session.baseUrl)).toEqual(settings);
  });
  it.each([
    '{', 'null', '{}', '[]', JSON.stringify({ ...settings, currency: 42 }),
    JSON.stringify({ ...settings, storeName: undefined }),
    JSON.stringify({ ...settings, location: { id: 'loc_1' } }),
    JSON.stringify({ ...settings, location: { ...settings.location, addressLine: 42 } }),
    JSON.stringify({ ...settings, location: { ...settings.location, receiptAddress: 42 } }),
  ])('rejects malformed cached data %s', (value) => {
    const storage = memoryStorage();
    storage.setItem(`medusapos.settings.${session.baseUrl}`, value);
    expect(loadCachedSettings(storage, session.baseUrl)).toBeNull();
  });
  it('accepts an omitted address line and tolerates unavailable storage', () => {
    const storage = memoryStorage();
    const withoutAddress = { ...settings, location: { id: 'loc_1', name: 'Warehouse', countryCode: 'dk' } };
    saveCachedSettings(storage, session.baseUrl, withoutAddress);
    expect(loadCachedSettings(storage, session.baseUrl)).toEqual(withoutAddress);
    expect(loadCachedSettings(storage, session.baseUrl)?.location).not.toHaveProperty('receiptAddress');
    const fail = () => { throw new Error('Storage unavailable'); };
    for (const unavailable of [null, { getItem: fail, setItem: fail, removeItem: fail }]) {
      expect(loadCachedSettings(unavailable, session.baseUrl)).toBeNull();
      expect(() => saveCachedSettings(unavailable, session.baseUrl, settings)).not.toThrow();
    }
  });
});

describe('the names of the taxes on a sale', () => {
  const rate = (id: string, name: string, percent: number, region?: string) =>
    ({ id, name, rate: String(percent), location: { country: 'dk', ...(region ? { region } : {}) } });
  const store = (over: Partial<PricingSettings> = {}): PricingSettings => ({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250_000 },
    pricingContext: { tax_country: 'dk' }, allTaxRates: [rate('txr_std', 'Danish VAT', 25)], ...over });
  const province = (over: Record<string, string>, allTaxRates: PricingSettings['allTaxRates'], ppm: number) => store({ taxRatesPpm: { default: ppm }, allTaxRates,
    pricingContext: { tax_country: 'dk', tax_province: 'ny', tax_province_default: '', tax_country_default: '', tax_combinable: '', ...over } });
  const books = store({ taxRatesPpm: { default: 250_000, 'override:txr_book': 250_000, 'override:txr_food': 120_000 },
    allTaxRates: [rate('txr_std', 'Danish VAT', 25), rate('txr_book', 'Book VAT', 25), rate('txr_food', 'Food VAT', 12)] });
  const line = (taxClass?: string) => (builder: OrderBuilder) => {
    builder.addLine({ productId: taxClass ?? 'shirt', name: 'Item', unitPrice: { amount: 1200, currency: 'EUR' }, taxClass });
  };
  function sell(at: PricingSettings, ...steps: ((builder: OrderBuilder) => void)[]) {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: createTaxContext({ ratesPpm: at.taxRatesPpm, pricesIncludeTax: at.pricesIncludeTax }) });
    for (const step of steps) step(builder);
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    const live = builder.getSnapshot();
    const plain = finalizeOrder(live, { capabilities: { orderCreate: 6, taxExempt: true } });
    return { live, plain, named: withTaxNames(plain, saleTaxLabels(live, at)) };
  }
  const receiptOf = (order: PosOrder) => buildReceiptDataFromPosOrder(order, { storeName: '' });
  const words = (order: PosOrder) => receiptOf(order).totals.taxLines.map(({ label }) => label);
  const exempt = (builder: OrderBuilder) => { builder.setTaxExempt(true); };

  it.each<[string, PricingSettings, ((builder: OrderBuilder) => void)[], string[]]>([
    ['one rate', store(), [line()], ['Danish VAT 25%']],
    ['a tax-inclusive store', store({ pricesIncludeTax: true }), [line()], ['Danish VAT 25%']],
    ['a name with its percent', store({ allTaxRates: [rate('txr_std', 'VAT 25%', 25)] }), [line()], ['VAT 25%']],
    ['two rates', books, [line('override:txr_book'), line('override:txr_food')], ['Book VAT 25%', 'Food VAT 12%']],
    ['two names at one percentage', books, [line(), line('override:txr_book')], ['Tax 25%']],
    ['only the override at the default\'s percentage', books, [line('override:txr_book')], ['Book VAT 25%']],
    ['a fee beside an override', books, [line('override:txr_book'), (b) => { b.addFee({ name: 'Bag', amountMinor: 100 }); }], ['Tax 25%']],
    ['a fee on a known default beside a 12% line', { ...province({ tax_country_default: 'txr_std' }, books.allTaxRates, 250_000), taxRatesPpm: books.taxRatesPpm },
      [line('override:txr_food'), (b) => { b.addFee({ name: 'Bag', amountMinor: 100 }); }], ['Food VAT 12%', 'Danish VAT 25%']],
    ['shipping on the override', books, [line('override:txr_book'), (b) => { b.addShipping({ name: 'Post', methodId: 'post', amountMinor: 100, taxClass: 'override:txr_book' }); }], ['Book VAT 25%']],
    ['no tax region', store({ taxRatesPpm: { default: 0 }, allTaxRates: [rate('txr_zero', 'Zero', 0)] }), [line()], ['Tax 0%']],
    ['a class the store no longer keys', store(), [line('override:gone')], ['Tax 25%']],
    ['a blank name', store({ allTaxRates: [rate('txr_std', ' ', 25)] }), [line()], ['Tax 25%']],
    ['the id as the name', store({ allTaxRates: [rate('txr_std', 'txr_std', 25)] }), [line()], ['Tax 25%']],
    ['a blank override', { ...books, allTaxRates: [rate('txr_std', 'Danish VAT', 25), rate('txr_book', '', 25)] }, [line('override:txr_book')], ['Tax 25%']],
    ['another country\'s rate and a province\'s', store({ allTaxRates: [{ ...rate('txr_se', 'Moms', 25), location: { country: 'se' } }, rate('txr_ny', 'NY', 25, 'ny')] }), [line()], ['Tax 25%']],
    ['no rate list', store({ allTaxRates: undefined }), [line()], ['Tax 25%']],
    ['a province default', province({ tax_province_default: 'p', tax_country_default: 'c' }, [rate('c', 'US', 2), rate('p', 'NY', 8.875, 'ny')], 88_750), [line()], ['NY 8.875%']],
    ['a province without its own default', province({ tax_country_default: 'c' }, [rate('c', 'US', 2), rate('p', 'NY food', 1, 'ny')], 20_000), [line()], ['US 2%']],
    ['a province with a combinable country rate', province({ tax_province_default: 'p', tax_country_default: 'c', tax_combinable: 'p' }, [rate('c', 'US', 2), rate('p', 'NY', 4, 'ny')], 60_000), [line()], ['NY + US 6%']],
    ['a combined override', { ...books, taxRatesPpm: { default: 0, 'override:txr_std+txr_food': 370_000 } }, [line('override:txr_std+txr_food')], ['Danish VAT + Food VAT 37%']],
  ])('%s', (_, at, steps, expected) => {
    const { plain, named } = sell(at, ...steps);
    expect(words(named)).toEqual(expected);
    expect(plain.taxByRate!.some((row) => 'label' in row)).toBe(false);
    for (const row of named.taxByRate!) if (expected.includes(`Tax ${row.ratePpm / 10_000}%`)) expect(row).not.toHaveProperty('label');
  });

  it('an exempt sale never prints the 25% rate\'s name, nor a 0% rate\'s', () => {
    const zero = store({ taxRatesPpm: { default: 250_000, 'override:zero': 0 }, allTaxRates: [rate('txr_std', 'Danish VAT', 25), rate('zero', 'Zero', 0)] });
    for (const [at, taxClass] of [[store()], [zero], [zero, 'override:zero']] as [PricingSettings, string?][]) {
      const { live, plain, named } = sell(at, line(taxClass), exempt);
      expect(live.taxMinor).toBe(0);
      expect(saleTaxLabels(live, at)).toEqual({});
      expect(named).toEqual(plain);
      for (const label of words(named)) expect(label).toBe('Tax 0%');
    }
  });

  it('a rate renamed or changed after the sale leaves its receipt as it was', () => {
    const { live, named } = sell(store(), line());
    const renamed = store({ allTaxRates: [rate('txr_std', 'Moms', 25)] });
    expect(saleTaxLabels(live, renamed)).toEqual({ 250_000: 'Moms 25%' });
    expect(saleTaxLabels(live, store({ taxRatesPpm: { default: 200_000 }, allTaxRates: [rate('txr_std', 'Danish VAT', 20)] }))).toEqual({});
    expect(words(named)).toEqual(['Danish VAT 25%']);
  });

  it('a stored catalogue line without its class is named only when every class at its percentage agrees', () => {
    expect(saleTaxLabels(sell(store(), line()).plain, store())).toEqual({ 250_000: 'Danish VAT 25%' });
    const { plain } = sell(books, line('override:txr_book'), line('override:txr_food'));
    expect(saleTaxLabels(plain, books)).toEqual({ 120_000: 'Food VAT 12%' });
    const overrides = { ...books, taxRatesPpm: { default: 0, 'override:txr_std': 250_000, 'override:txr_book': 250_000 } };
    expect(saleTaxLabels(sell(overrides, line('override:txr_book')).plain, overrides)).toEqual({});
  });

  it('a sale stored without a name reads Tax n%', () => {
    expect(words(sell(store(), line()).plain)).toEqual(['Tax 25%']);
  });

  it('an untaxed line never takes the name of a 0% rate', () => {
    const zero = store({ taxRatesPpm: { default: 250_000, 'override:zero': 0 }, allTaxRates: [rate('zero', 'Zero rated', 0)] });
    const row = { taxClass: 'override:zero', taxLines: [{ ratePpm: 0 }] };
    expect(saleTaxLabels({ lines: [row] }, zero)).toEqual({ 0: 'Zero rated 0%' });
    expect(saleTaxLabels({ lines: [{ ...row, taxStatus: 'none' }] }, zero)).toEqual({});
  });

  it('never throws, and leaves an order without taxByRate as it is', () => {
    const { live, plain } = sell(store(), line());
    expect(saleTaxLabels(live, { ...store(), allTaxRates: [{ id: 'txr_std' }] } as unknown as PricingSettings)).toEqual({});
    const { taxByRate: _rows, ...old } = plain;
    expect(withTaxNames(old, { 250_000: 'Danish VAT 25%' })).toBe(old);
  });

  it.each<[string, PricingSettings, ((builder: OrderBuilder) => void)[]]>([
    ['two rates', books, [line('override:txr_book'), line('override:txr_food')]],
    ['tax inclusive', { ...books, pricesIncludeTax: true }, [line('override:txr_book')]],
    ['tax exclusive', store(), [line()]],
    ['tax exempt', store(), [line(), exempt]],
  ])('%s: the names change no amount, no command and no sameness', (_, at, steps) => {
    const { plain, named } = sell(at, ...steps);
    const unlabelled = (order: PosOrder) => {
      const receipt = receiptOf(order);
      return { ...receipt, totals: { ...receipt.totals, taxLines: receipt.totals.taxLines.map(({ label: _label, ...row }) => row) } };
    };
    expect(unlabelled(named)).toEqual(unlabelled(plain));
    expect(toOrderCreateEnvelope(named, 'till')).toEqual(toOrderCreateEnvelope(plain, 'till'));
    expect(sameSale(plain, named)).toBe(true);
  });
});

describe('store settings choice', () => {
  it('round-trips only the region and channel, per backend, under its own key', () => {
    const storage = memoryStorage();
    expect(loadSettingsChoice(storage, session.baseUrl)).toBeUndefined();
    saveSettingsChoice(storage, session.baseUrl, { region: 'reg_eu', country: 'de', channel: 'pk_1' });
    expect(JSON.parse(storage.getItem(`medusapos.settings-choice.${session.baseUrl}`)!)).toEqual({ region: 'reg_eu', channel: 'pk_1' });
    expect(loadSettingsChoice(storage, session.baseUrl)).toEqual({ region: 'reg_eu', channel: 'pk_1' });
    expect(loadSettingsChoice(storage, 'https://other.test')).toBeUndefined();
    saveSettingsChoice(storage, session.baseUrl, { region: 'reg_eu' });
    expect(loadSettingsChoice(storage, session.baseUrl)).toEqual({ region: 'reg_eu' });
  });
  it('clears only the stored region', () => {
    const storage = memoryStorage();
    saveSettingsChoice(storage, session.baseUrl, { region: 'reg_de', channel: 'pk_1' });
    clearSettingsRegion(storage, session.baseUrl);
    expect(loadSettingsChoice(storage, session.baseUrl)).toEqual({ channel: 'pk_1' });
  });
  it.each(['{', 'null', '[]', '"reg_eu"', JSON.stringify({ region: 42 }), JSON.stringify({ region: 'reg_eu', channel: null })])(
    'rejects a malformed stored choice %s', (value) => {
      const storage = memoryStorage();
      storage.setItem(`medusapos.settings-choice.${session.baseUrl}`, value);
      expect(loadSettingsChoice(storage, session.baseUrl)).toBeUndefined();
    },
  );
  it('lets a failing save throw, so useStoreSettings reports it, and tolerates unavailable storage when reading', () => {
    const fail = () => { throw new Error('Storage unavailable'); };
    const unavailable = { getItem: fail, setItem: fail, removeItem: fail };
    expect(() => saveSettingsChoice(unavailable, session.baseUrl, { region: 'reg_eu' })).toThrow('Storage unavailable');
    expect(loadSettingsChoice(unavailable, session.baseUrl)).toBeUndefined();
    expect(() => clearSettingsRegion(unavailable, session.baseUrl)).not.toThrow();
    expect(() => saveSettingsChoice(null, session.baseUrl, { region: 'reg_eu' })).not.toThrow();
  });
});

describe('pricing cache', () => {
  it('round-trips legacy pricing without allTaxRates per backend, with and without a pricing context', () => {
    const storage = memoryStorage();
    expect(loadCachedPricing(storage, session.baseUrl)).toBeNull();
    saveCachedPricing(storage, session.baseUrl, pricing);
    const { pricingContext: _, ...withoutContext } = pricing;
    saveCachedPricing(storage, 'https://other.test', withoutContext);
    expect(storage.getItem(`medusapos.pricing.${session.baseUrl}`)).toBe(JSON.stringify(pricing));
    expect(loadCachedPricing(storage, session.baseUrl)).toEqual(pricing);
    expect(loadCachedPricing(storage, 'https://other.test')).toEqual(withoutContext);
  });
  it.each([
    { granularity: 'per_order', mode: 'half_away_from_zero' },
    { granularity: 'per_line_items', mode: 'half_up' },
    { granularity: 'woocommerce', roundAtSubtotal: true },
    { granularity: 'custom' },
  ] as const)("round-trips the store's tax rounding: $granularity", (taxRounding) => {
    const storage = memoryStorage();
    const cached = { ...pricing, taxRounding };
    saveCachedPricing(storage, session.baseUrl, cached);
    expect(loadCachedPricing(storage, session.baseUrl)).toStrictEqual(cached);
  });
  it.each([
    { taxRounding: 'bogus' }, { taxRounding: { granularity: 'per_order' } },
    { taxRounding: { granularity: 'woocommerce' } }, { taxRounding: [] }, { taxRounding: null },
  ])('refuses cached pricing with a malformed tax rounding: %j', ({ taxRounding }) => {
    const storage = memoryStorage();
    storage.setItem(`medusapos.pricing.${session.baseUrl}`, JSON.stringify({ ...pricing, taxRounding }));
    expect(loadCachedPricing(storage, session.baseUrl)).toBeNull();
  });
  it('round-trips tax rates with their product override rules', () => {
    const storage = memoryStorage();
    const allTaxRates = [{ id: 'txr_red', name: 'Reduced', rate: '10', location: { country: 'dk' },
      rules: [{ reference: 'product', referenceId: 'shirt' }] }];
    saveCachedPricing(storage, session.baseUrl, { ...pricing, allTaxRates });
    expect(loadCachedPricing(storage, session.baseUrl)).toStrictEqual({ ...pricing, allTaxRates });
  });
  it('omits malformed tax rates without losing the cached pricing', () => {
    const storage = memoryStorage();
    const allTaxRates = [{ id: 'txr_red', name: 'Reduced', rate: 10, location: { country: 'dk' } }];
    storage.setItem(`medusapos.pricing.${session.baseUrl}`, JSON.stringify({ ...pricing, allTaxRates }));
    expect(loadCachedPricing(storage, session.baseUrl)).toStrictEqual(pricing);
  });
  it.each([
    { ...pricing, taxRatesPpm: { ...pricing.taxRatesPpm, 'override:txr_red': 100000 } },
    { ...pricing, pricingContext: { ...pricing.pricingContext, tax_province: 'ca' } },
  ])('refuses cached pricing that needs allTaxRates to index overrides: %j', (cached) => {
    const storage = memoryStorage();
    saveCachedPricing(storage, session.baseUrl, cached);
    expect(loadCachedPricing(storage, session.baseUrl)).toBeNull();
    storage.setItem(`medusapos.pricing.${session.baseUrl}`, JSON.stringify({ ...cached, allTaxRates: [{}] }));
    expect(loadCachedPricing(storage, session.baseUrl)).toBeNull();
  });
  it.each([
    '{', 'null', '{}', '[]', JSON.stringify({ ...pricing, currency: 1 }),
    JSON.stringify({ ...pricing, pricesIncludeTax: 'true' }),
    JSON.stringify({ ...pricing, taxRatesPpm: undefined }),
    JSON.stringify({ ...pricing, taxRatesPpm: [] }),
    JSON.stringify({ ...pricing, taxRatesPpm: { reduced: 70000 } }),
    JSON.stringify({ ...pricing, taxRatesPpm: { default: 19.5 } }),
    JSON.stringify({ ...pricing, taxRatesPpm: { default: -1 } }),
    JSON.stringify({ ...pricing, taxRatesPpm: { default: 190000, reduced: '70000' } }),
    JSON.stringify({ ...pricing, pricingContext: { region_id: 42 } }),
    JSON.stringify({ ...pricing, pricingContext: ['reg_de'] }),
  ])('rejects malformed cached pricing %s', (value) => {
    const storage = memoryStorage();
    storage.setItem(`medusapos.pricing.${session.baseUrl}`, value);
    expect(loadCachedPricing(storage, session.baseUrl)).toBeNull();
  });
  it('tolerates unavailable storage', () => {
    const fail = () => { throw new Error('Storage unavailable'); };
    for (const unavailable of [null, { getItem: fail, setItem: fail, removeItem: fail }]) {
      expect(loadCachedPricing(unavailable, session.baseUrl)).toBeNull();
      expect(() => saveCachedPricing(unavailable, session.baseUrl, pricing)).not.toThrow();
    }
  });
});
