import { SignInError } from '@tallyui/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authHeaders, createPosConnector, POS_CONNECTOR_ID } from './pos-connector';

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
