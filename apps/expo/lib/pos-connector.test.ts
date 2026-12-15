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
