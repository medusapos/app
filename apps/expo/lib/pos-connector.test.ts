import { createMedusaAdminUserConnector } from '@tallyui/connector-medusa';
import { SignInError, type SyncContext } from '@tallyui/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authHeaders, createPosConnector, POS_CONNECTOR_ID } from './pos-connector';
import { storeOrderDetailFigures } from './store-orders';

afterEach(() => vi.unstubAllGlobals());

it.each([
  [new Response('{"cashRounding":true,"contracts":{"order.create":[2]}}'), { orderCreate: 2, cashRounding: true }],
  [new Response('{"cashRounding":false}'), { orderCreate: 1 }], [new Response('{}'), { orderCreate: 1 }],
  [new Response('{"cashRounding":"yes"}'), { orderCreate: 1 }], [new Response(null, { status: 404 }), { orderCreate: 1 }],
  [new Response(null, { status: 401 }), 'invalid_credentials'], [new Response(null, { status: 503 }), undefined],
  [new TypeError('offline'), undefined], [new Response('not json'), undefined],
  [new Response('{"cashRounding":true,"taxRounding":42}'), undefined],
] as const)('reads capabilities in one GET: %j → %j', async (reply, expected) => {
  const context = { connectorId: POS_CONNECTOR_ID, baseUrl: 'https://shop.test', headers: authHeaders('jwt'), signal: new AbortController().signal };
  const request = vi.fn<typeof fetch>();
  if (reply instanceof Error) request.mockRejectedValue(reply); else request.mockResolvedValue(reply);
  vi.stubGlobal('fetch', request);
  const read = createPosConnector().capabilities!(context);
  if (expected === 'invalid_credentials') {
    await expect(read).rejects.toBeInstanceOf(SignInError);
    await expect(read).rejects.toMatchObject({ code: expected });
  } else await expect(read).resolves.toStrictEqual(expected);
  expect(request).toHaveBeenCalledExactlyOnceWith(`${context.baseUrl}/tally/v1/info`, { method: 'GET', headers: context.headers, signal: context.signal });
});

it('declares the admin user Bearer credential type and login fields', () => {
  const connector = createPosConnector();
  expect(connector.auth.type).toBe('Medusa admin user (Bearer JWT)');
  expect(connector.auth.fields.map((field) => field.key)).toEqual(['url', 'email', 'password']);
});

it('gets Bearer headers from the connector and helper', () => {
  expect(createPosConnector().auth.getHeaders({ token: 'jwt' })).toEqual({ Authorization: 'Bearer jwt' });
  expect(authHeaders('jwt')).toEqual({ Authorization: 'Bearer jwt' });
});

it('builds a connector with its own reconcile feed on every call', () => {
  const a = createPosConnector();
  const b = createPosConnector();
  expect(a).not.toBe(b);
  expect(a.replication!.products).not.toBe(b.replication!.products);
  expect(a.reconcile!.ids!.enqueue).not.toBe(b.reconcile!.ids!.enqueue);
  expect(a.schemas).toBe(b.schemas);
  expect(a.traits).not.toBe(b.traits);
  expect(a.traits.product.getTaxClass).toBeTypeOf('function');
  expect(b.traits.product.getTaxClass).toBeTypeOf('function');
});

it('its id is POS_CONNECTOR_ID', () => {
  expect(createPosConnector().id).toBe(POS_CONNECTOR_ID);
  expect(POS_CONNECTOR_ID).toBe('medusa');
});

describe('Till stock location (TU#2343)', () => {
  const levelA = { location_id: 'sloc_a', stocked_quantity: 5, reserved_quantity: 1 };
  const levelB = { location_id: 'sloc_b', stocked_quantity: 7, reserved_quantity: 0 };

  it('P1 subtracts reserved stock at the till location', () => {
    const doc = { variants: [{ manage_inventory: true, inventory_items: [
      { required_quantity: 1, inventory: { location_levels: [levelA] } },
    ] }] };
    expect(createPosConnector('sloc_a').traits.product.getStock(doc).quantity).toBe(4);
  });

  it('P2 excludes stock at other locations', () => {
    const doc = { variants: [{ manage_inventory: true, inventory_items: [
      { required_quantity: 1, inventory: { location_levels: [levelA, levelB] } },
    ] }] };
    expect(createPosConnector('sloc_a').traits.product.getStock(doc).quantity).toBe(4);
  });

  it('P3 sums all levels when none has a location id', () => {
    const levels = [{ stocked_quantity: 5, reserved_quantity: 1 }, { stocked_quantity: 7, reserved_quantity: 0 }];
    const doc = { variants: [{ manage_inventory: true, inventory_items: [
      { required_quantity: 1, inventory: { location_levels: levels } },
    ] }] };
    expect(createPosConnector('sloc_a').traits.product.getStock(doc).quantity).toBe(11);
  });

  it('P4 sums every location when the till location is omitted or empty', () => {
    const doc = { variants: [{ manage_inventory: true, inventory_items: [
      { required_quantity: 1, inventory: { location_levels: [levelA, levelB] } },
    ] }] };
    expect(createPosConnector().traits.product.getStock(doc).quantity).toBe(11);
    expect(createPosConnector('').traits.product.getStock(doc).quantity).toBe(11);
  });
});

describe('Till stock location tax (TU#2343)', () => {
  const country = { id: 'tax_ca', country_code: 'ca', province_code: null, parent_id: null,
    tax_rates: [{ id: 'gst', rate: 5, is_default: true, is_combinable: false }] };
  const quebec = { id: 'tax_qc', country_code: 'ca', province_code: 'qc', parent_id: country.id,
    tax_rates: [{ id: 'qst', rate: 9.975, is_default: true, is_combinable: true }] };
  const ontario = { id: 'tax_on', country_code: 'ca', province_code: 'on', parent_id: country.id,
    tax_rates: [{ id: 'hst', rate: 13, is_default: true, is_combinable: false }] };

  function fixture(provinceRegion?: typeof quebec) {
    const context = { connectorId: POS_CONNECTOR_ID, baseUrl: 'https://shop.test', headers: authHeaders('jwt'), signal: new AbortController().signal };
    const urls: string[] = [];
    const taxRegions = provinceRegion ? [country, provinceRegion] : [country];
    const provinces: Record<string, string> = { sloc_qc: 'qc', sloc_on: 'on', sloc_ab: 'ab' };
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      const { pathname, searchParams } = new URL(url);
      switch (pathname) {
        case '/admin/stores':
          return Response.json({ stores: [{ id: 'store', default_region_id: 'reg_ca' }] });
        case '/admin/regions':
          return Response.json({ regions: [{ id: 'reg_ca', currency_code: 'cad', countries: [{ iso_2: 'ca' }] }] });
        case '/admin/price-preferences':
          return Response.json({ price_preferences: [] });
        case '/admin/api-keys':
          return Response.json({ api_keys: [{ id: 'key', token: 'pk_test' }] });
        case '/admin/tax-regions': {
          const code = searchParams.get('country_code');
          const regions = code === null ? taxRegions : taxRegions.filter(region => region.country_code === code);
          return Response.json({ tax_regions: regions.slice(Number(searchParams.get('offset'))), count: regions.length });
        }
      }
      const id = pathname.match(/^\/admin\/stock-locations\/([^/]+)$/)?.[1];
      if (id && provinces[id]) {
        return Response.json({ stock_location: { id, address: { country_code: 'ca', province: provinces[id] } } });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    return { context, urls };
  }

  it('T1', async () => {
    const { context, urls } = fixture(quebec);
    const settings = await createPosConnector('sloc_qc').storeSettings!(context);
    expect(settings.taxRatesPpm.default, urls.join('\n')).toBe(149750);
    expect(settings.pricingContext).toHaveProperty('tax_province', 'qc');
    expect(urls.filter(url => url.includes('/admin/stock-locations/'))).toEqual([
      `${context.baseUrl}/admin/stock-locations/sloc_qc?fields=id,*address`,
    ]);
  });

  it('T2', async () => {
    const { context, urls } = fixture(ontario);
    const settings = await createPosConnector('sloc_on').storeSettings!(context);
    expect(settings.taxRatesPpm.default, urls.join('\n')).toBe(130000);
    expect(settings.pricingContext).toHaveProperty('tax_province', 'on');
  });

  it('T3', async () => {
    const { context, urls } = fixture();
    const settings = await createPosConnector('sloc_ab').storeSettings!(context);
    expect(settings.taxRatesPpm.default, urls.join('\n')).toBe(50000);
    expect(settings.pricingContext).not.toHaveProperty('tax_province');
  });

  it('T4', async () => {
    const { context, urls } = fixture(quebec);
    const settings = await createPosConnector().storeSettings!(context);
    expect(settings.taxRatesPpm.default).toBe(50000);
    expect(settings.pricingContext).not.toHaveProperty('tax_province');
    expect(urls.filter(url => url.includes('/admin/stock-locations/'))).toEqual([]);
  });
});

describe('Two tax names in one code and rate (issue 1936)', () => {
  type Tax = [description: string | null, code?: string, rate?: number];
  const owner = (id: string, net: number, [description, code, rate = 25]: Tax) => {
    const tax_total = net * rate / 100, total = net + tax_total;
    return { id, title: id, name: id, quantity: 1, total, tax_total, original_total: total, original_tax_total: tax_total,
      tax_lines: [{ description, code, rate, total: tax_total }] };
  };
  const rawOrder = (first: Tax, second: Tax, shipped = false) => {
    const shirt = owner('Shirt', 10, first), book = owner('Book', 10.35, second);
    return { id: 'o1', display_id: 7, status: 'pending', created_at: '2026-12-23T10:00:00.000Z', currency_code: 'eur', metadata: {},
      total: shirt.total + book.total, tax_total: shirt.tax_total + book.tax_total, discount_total: 0, discount_tax_total: 0,
      items: shipped ? [shirt] : [shirt, book], shipping_methods: shipped ? [book] : [] };
  };
  const clash = rawOrder(['Danish VAT', 'VAT'], ['Books', 'VAT']);
  const contextWith = (fetch?: typeof globalThis.fetch, pluginContract?: number): SyncContext => ({
    connectorId: POS_CONNECTOR_ID, baseUrl: 'https://shop.test', headers: authHeaders('jwt'), signal: new AbortController().signal,
    ...(fetch ? { fetch } : {}), ...(pluginContract ? { capabilities: { orderCreate: 1, pluginContract } } : {}),
  });
  const store = (raw: unknown) => vi.fn<typeof fetch>(async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/tally/v1/orders') return Response.json({ orders: [{ id: 'o1' }], hasMore: false });
    return Response.json(pathname === '/admin/orders' ? { orders: [raw], count: 1 } : { order: raw });
  });

  it.each([
    ['one name', rawOrder(['Danish VAT', 'VAT'], ['Danish VAT', 'VAT']), [['Danish VAT 25%', 509]]],
    ['two names, one code', clash, [['VAT 25%', 509]]],
    ['two names, no code', rawOrder(['Danish VAT'], ['Books']), [['Tax 25%', 509]]],
    ['a name and none', rawOrder(['Danish VAT', 'VAT'], [null, 'VAT']), [['VAT 25%', 509]]],
    ['two codes', rawOrder(['Danish VAT', 'A'], ['Books', 'B']), [['Danish VAT 25%', 250], ['Books 25%', 259]]],
    ['an item and a shipping method', rawOrder(['Danish VAT', 'VAT'], ['Books', 'VAT'], true), [['VAT 25%', 509]]],
    ['two rates', rawOrder(['Danish VAT', 'VAT', 25], ['Food', 'VAT', 12]), [['Danish VAT 25%', 250], ['Food 12%', 124]]],
  ] as const)('names the tax rows of every read: %s', async (_, raw, expected) => {
    const connector = createPosConnector(), request = store(raw);
    const reads = [
      (await connector.listOrders!(contextWith(request))).orders,
      (await connector.listOrders!(contextWith(request, 4), { registerId: 'reg_1' })).orders,
      await connector.getOrders!(contextWith(request), ['o1']),
    ];
    expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/admin/orders', '/tally/v1/orders', '/admin/orders', '/admin/orders/o1']);
    for (const orders of reads) {
      expect(orders).toHaveLength(1);
      expect(orders[0].taxLines.map((line) => line.amountMinor)).toEqual(expected.map(([, amount]) => amount));
      expect(storeOrderDetailFigures(orders[0]).taxLines).toEqual(expected.map(([label, amount]) => ({ label, amount: `€${(amount / 100).toFixed(2)}` })));
    }
  });

  const read = (connector: ReturnType<typeof createPosConnector>, context: SyncContext) => Promise.allSettled([
    connector.listOrders!(context, { status: 'pending', page: 2 }), connector.getOrders!(context, ['o1', 'o/2'])]);

  it('sends the requests of the bare connector', async () => {
    const ours = store(clash), bare = store(clash), context = contextWith(undefined, 7);
    await read(createPosConnector(), { ...context, fetch: ours });
    await read(createMedusaAdminUserConnector(), { ...context, fetch: bare });
    expect(ours.mock.calls.length).toBeGreaterThan(3);
    expect(ours.mock.calls).toEqual(bare.mock.calls);
    for (const [, init] of ours.mock.calls) expect(init!.signal).toBe(context.signal);
  });

  it.each([
    ['401', async () => new Response('{}', { status: 401 })], ['500', async () => new Response('{}', { status: 500 })],
    ['network', async () => { throw new TypeError('offline'); }], ['not JSON', async () => new Response('<html>')],
    ['an order without a date', async () => Response.json({ order: { ...clash, created_at: null } })],
  ])('fails as the bare connector does: %s', async (_, answer) => {
    const ours = await read(createPosConnector(), contextWith(answer)), bare = await read(createMedusaAdminUserConnector(), contextWith(answer));
    expect(ours.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    ours.forEach((result, index) => {
      const [error, expected] = [result, bare[index]].map((settled) => (settled as PromiseRejectedResult).reason);
      expect(error.constructor).toBe(expected.constructor);
      expect({ ...error, message: error.message }).toEqual({ ...expected, message: expected.message });
    });
  });

  it('uses the global fetch of the moment of each request', async () => {
    const early = store(clash), late = store(clash), connector = createPosConnector(), context = contextWith();
    vi.stubGlobal('fetch', early);
    early.mockImplementationOnce(async () => { vi.stubGlobal('fetch', late); return Response.json({ order: clash }); });
    const orders = await connector.getOrders!(context, ['o1', 'o2']);
    expect([early.mock.calls.length, late.mock.calls.length]).toEqual([1, 1]);
    expect(orders.map((order) => order.taxLines[0].label)).toEqual(['VAT', 'VAT']);
  });
});
