import { describe, expect, it, vi } from 'vitest';
import { ConnectorUnauthorizedError, CustomerServiceError, type SyncContext } from '@tallyui/core';
import { formatOrderAddress, loadOrderRowDetails, orderAddressLines, sameOrderAddress, storeOrderTenderedChange, storeOrderTillKinds } from './order-billing';

describe('formatOrderAddress', () => {
  it('joins street, city, state, postcode and the upper-case country, without name, company or phone', () => {
    expect(formatOrderAddress({ firstName: 'Ada', lastName: 'Lovelace', company: 'Engines', phone: '+45 1234', address1: 'Nørregade 1',
      address2: '2nd floor', city: 'Copenhagen', state: 'Capital', postcode: '1165', country: 'DK' }))
      .toBe('Nørregade 1, 2nd floor, Copenhagen, Capital, 1165, DK');
  });
  it('leaves out missing and blank parts, trims each, and upper-cases a lower-case country', () => {
    expect(formatOrderAddress({ address1: '  Main St 5 ', address2: '   ', city: 'Berlin', country: ' de ' })).toBe('Main St 5, Berlin, DE');
    expect(formatOrderAddress({ country: 'us' })).toBe('US');
  });
  it('is null when nothing is left', () => {
    expect(formatOrderAddress({ firstName: 'Ada', phone: '1', address1: ' ', city: '' })).toBeNull();
    expect(formatOrderAddress({})).toBeNull();
    expect(formatOrderAddress(undefined)).toBeNull();
    expect(formatOrderAddress(null)).toBeNull();
  });
});

it('VA1: prints the recipient, company and full address on eight lines', () => {
  expect(orderAddressLines({ firstName: ' Ada ', lastName: ' Lovelace ', company: ' Engines ', address1: ' Main St 5 ',
    address2: ' Floor 2 ', city: ' Berlin ', state: ' BE ', postcode: ' 10115 ', country: ' de ' }))
    .toBe('Ada Lovelace\nEngines\nMain St 5\nFloor 2\nBerlin\nBE\n10115\nDE');
});

it('VA2: orders names by country, omits blanks and needs more than a phone or state', () => {
  for (const country of ['jp', 'cn', 'tw']) {
    expect(orderAddressLines({ firstName: 'Aki', lastName: 'Ito', company: ' ', country })).toBe('Ito Aki\n' + country.toUpperCase());
  }
  expect(orderAddressLines({ firstName: ' ', lastName: ' Ito ', city: ' ' })).toBe('Ito');
  expect(orderAddressLines({ phone: '123' })).toBeNull();
  expect(orderAddressLines({ state: 'BE' })).toBeNull();
  expect(orderAddressLines({ firstName: ' ', address1: ' ', country: ' ' })).toBeNull();
});

it('VA3: compares only the trimmed, case-insensitive location fields', () => {
  const billing = { firstName: 'Ada', company: 'Engines', address1: 'Main St', city: 'Berlin', country: 'de' };
  expect(sameOrderAddress(billing, { firstName: 'Grace', company: 'Navy', address1: ' MAIN ST ', address2: ' ', city: 'berlin', country: 'DE' })).toBe(true);
  expect(sameOrderAddress(billing, { ...billing, address1: 'Side St' })).toBe(false);
  expect(sameOrderAddress({}, {})).toBe(true);
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
function contextWith(answer: Response | Error) {
  const fetch = vi.fn<typeof globalThis.fetch>(() => answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer));
  const signal = new AbortController().signal;
  const context: SyncContext = { connectorId: 'medusa', baseUrl: 'https://store.test', headers: { Authorization: 'Bearer t' }, fetch, signal };
  return { fetch, context, signal };
}

const liveCollection = { payments: [{ id: 'pay_1', canceled_at: null }] };

describe('storeOrderTillKinds', () => {
  const kindsFor = (entries?: unknown) => storeOrderTillKinds({ metadata: { tally_payments: entries }, payment_collections: [liveCollection] });
  it('TK-1: returns the shared cash or external method for one live payment', () => {
    expect(kindsFor([{ method: 'cash' }, { method: 'cash' }])).toEqual(['cash']);
    expect(kindsFor([{ method: 'external' }])).toEqual(['external']);
  });
  it('TK-2: lists distinct known methods in first-seen order and rejects invalid tenders', () => {
    expect(kindsFor([{ method: 'cash' }, { method: 'external' }])).toEqual(['cash', 'external']);
    expect(kindsFor([{ method: 'cash' }, { method: 'cash' }, { method: 'external' }])).toEqual(['cash', 'external']);
    expect(kindsFor([{ method: 'external' }, { method: 'cash' }])).toEqual(['external', 'cash']);
    for (const entries of [[{ method: 'cash' }, { method: 'voucher' }], [{ method: 'voucher' }], undefined, [], 'cash']) {
      expect(kindsFor(entries)).toBeUndefined();
    }
  });
  it('TK-3: counts live payments across collections and excludes canceled payments', () => {
    const metadata = { tally_payments: [{ method: 'cash' }] };
    expect(storeOrderTillKinds({ metadata, payment_collections: [liveCollection, { payments: [{ id: 'pay_2' }] }] })).toBeUndefined();
    expect(storeOrderTillKinds({ metadata, payment_collections: [liveCollection, { payments: [{ id: 'pay_2', canceled_at: '2026-11-24' }] }] })).toEqual(['cash']);
  });
});

describe('storeOrderTenderedChange', () => {
  const cash = { method: 'cash', amountMinor: 1550, tenderedMinor: 2000, changeMinor: 450 };
  const tenderedFor = (entries?: unknown, collections: unknown[] = [liveCollection]) =>
    storeOrderTenderedChange({ metadata: { tally_payments: entries }, payment_collections: collections });
  it('TC-1: returns one tender\'s stored tendered and change, whatever its method', () => {
    expect(tenderedFor([cash])).toEqual({ tenderedMinor: 2000, changeMinor: 450 });
    expect(tenderedFor([{ method: 'external', amountMinor: 1550, tenderedMinor: 1550, changeMinor: 0 }]))
      .toEqual({ tenderedMinor: 1550, changeMinor: 0 });
  });
  it('TC-2: returns null for anything but one tender with two whole non-negative figures on one live payment', () => {
    expect(tenderedFor([cash, cash])).toBeNull();
    expect(tenderedFor([{ ...cash, tenderedMinor: undefined }])).toBeNull();
    expect(tenderedFor([{ ...cash, changeMinor: undefined }])).toBeNull();
    expect(tenderedFor([{ ...cash, changeMinor: -1 }])).toBeNull();
    expect(tenderedFor([{ ...cash, tenderedMinor: 2000.5 }])).toBeNull();
    expect(tenderedFor([{ ...cash, tenderedMinor: '2000' }])).toBeNull();
    expect(storeOrderTenderedChange({ payment_collections: [liveCollection] })).toBeNull();
    expect(tenderedFor(cash)).toBeNull();
    expect(tenderedFor([cash], [liveCollection, { payments: [{ id: 'pay_2' }] }])).toBeNull();
    expect(tenderedFor([cash], [{ payments: [{ id: 'pay_1', canceled_at: '2026-12-08' }] }])).toBeNull();
  });
});

describe('loadOrderRowDetails', () => {
  it('LRD-1: reads billing and tender fields once for the URL-encoded ids with the session headers', async () => {
    const { fetch, context, signal } = contextWith(json({ orders: [
      { id: 'order_1', metadata: { tally_payments: [{ method: 'cash' }] }, payment_collections: [liveCollection] },
      { id: 'order 2&x', billing_address: { city: 'Berlin' }, payment_collections: [liveCollection] },
    ] }));
    const { billing, kinds } = await loadOrderRowDetails(context, ['order_1', 'order 2&x']);
    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://store.test/admin/orders?id[]=order_1&id[]=order%202%26x&limit=2'
      + '&fields=id,billing_address.address_1,billing_address.address_2,billing_address.city,billing_address.province,'
      + 'billing_address.postal_code,billing_address.country_code,billing_address.first_name,billing_address.last_name,billing_address.company,'
      + 'billing_address.phone,shipping_address.address_1,shipping_address.address_2,shipping_address.city,shipping_address.province,'
      + 'shipping_address.postal_code,shipping_address.country_code,shipping_address.first_name,shipping_address.last_name,shipping_address.company,'
      + 'metadata,payment_collections.payments.id,'
      + 'payment_collections.payments.canceled_at,payment_collections.payments.captured_at,updated_at,items.id,items.thumbnail,'
      + 'status,currency_code,summary,credit_lines.amount,items.title,items.product_title,items.detail.return_requested_quantity', { headers: { Authorization: 'Bearer t' }, signal });
    expect([...billing]).toEqual([['order_1', null], ['order 2&x', 'Berlin']]);
    expect([...kinds]).toEqual([['order_1', ['cash']], ['order 2&x', null]]);
  });

  it('VA4: keeps recipients for the sheets, omits them from cells and excludes the till location', async () => {
    const billing_address = { first_name: 'Ada', last_name: 'Lovelace', company: 'Engines', address_1: 'Main St' };
    const shipping_address = { first_name: 'Grace', last_name: 'Hopper', company: 'Navy', address_1: 'Side St' };
    const customer = { firstName: 'Aki', company: 'Books', city: 'Tokyo' };
    const orders = [
      { id: 'web', billing_address, shipping_address },
      { id: 'till', billing_address, shipping_address, metadata: { tally_client_id: 'sale1', tally_customer_billing: customer, tally_customer_shipping: customer } },
      { id: 'guest', billing_address, shipping_address: { address_1: 'Main St' }, metadata: { tally_client_id: 'sale2' } },
    ];
    const { context } = contextWith(json({ orders }));
    const { addresses, billing, shipping } = await loadOrderRowDetails(context, orders.map(order => order.id));
    expect(addresses.get('web')).toEqual({
      billing: { firstName: 'Ada', lastName: 'Lovelace', company: 'Engines', address1: 'Main St' },
      shipping: { firstName: 'Grace', lastName: 'Hopper', company: 'Navy', address1: 'Side St' },
    });
    expect(addresses.get('till')).toEqual({ billing: customer, shipping: customer });
    expect(addresses.get('guest')).toEqual({ billing: null, shipping: null });
    expect([...billing]).toEqual([['web', 'Main St'], ['till', 'Tokyo'], ['guest', null]]);
    expect([...shipping]).toEqual([['web', 'Side St'], ['till', 'Tokyo'], ['guest', null]]);
  });

  it('M1: maps valid modification dates by id and records null for missing or malformed dates', async () => {
    const updated = '2026-11-25T10:15:00.000Z';
    const orders = [{ id: 'web', updated_at: updated }, { id: 'missing' },
      { id: 'invalid', updated_at: 'not a date' }, { id: 'number', updated_at: 123 }];
    const { context } = contextWith(json({ orders }));
    const { modified } = await loadOrderRowDetails(context, [...orders.map(order => order.id), 'unanswered']);
    expect([...modified]).toEqual([['web', updated], ['missing', null], ['invalid', null], ['number', null]]);
  });

  it('records the latest capture only when every non-cancelled payment has a readable capture time', async () => {
    const first = { captured_at: '2026-11-25T12:15:00+02:00' };
    const last = { captured_at: '2026-11-25T11:00:00Z' };
    const orders = [
      { id: 'one', payment_collections: [{ payments: [first] }] },
      { id: 'two', payment_collections: [{ payments: [last] }, { payments: [first] }] },
      { id: 'partial', payment_collections: [{ payments: [first, { captured_at: null }] }] },
      { id: 'cancelled', payment_collections: [{ payments: [first, { canceled_at: last.captured_at }] }] },
      { id: 'none', payment_collections: [] },
      { id: 'notAnswered' },
      { id: 'invalid', payment_collections: [{ payments: [{ captured_at: 'bad' }, last] }] },
    ];
    const { context } = contextWith(json({ orders }));
    const { paid } = await loadOrderRowDetails(context, [...orders.map(order => order.id), 'unanswered']);
    expect([...paid]).toEqual([['one', first.captured_at], ['two', last.captured_at], ['partial', null],
      ['cancelled', first.captured_at], ['none', null], ['invalid', null]]);
  });

  it('P4: reads customer billing phones and excludes the store phone on till sales', async () => {
    const shipping_address = { address_1: 'Store St 1' };
    const billing_address = { ...shipping_address, phone: ' 123 ' };
    const metadata = { tally_client_id: 'sale1' };
    const orders = [
      { id: 'web', billing_address, shipping_address },
      { id: 'guest', billing_address, shipping_address, metadata },
      { id: 'customer', billing_address, shipping_address, metadata: { ...metadata, tally_customer_billing: { phone: ' 456 ' } } },
      { id: 'blank', billing_address, metadata: { ...metadata, tally_customer_billing: { phone: '  ' } } },
    ];
    const { context } = contextWith(json({ orders }));
    const { phones } = await loadOrderRowDetails(context, orders.map(order => order.id));
    expect([...phones]).toEqual([['web', '123'], ['guest', null], ['customer', '456'], ['blank', null]]);
  });

  it('maps each answered order to its formatted address, an order without one to null, and leaves out the rest', async () => {
    const { context } = contextWith(json({ orders: [
      { id: 'order_1', billing_address: { address_1: 'Nørregade 1', city: 'Copenhagen', postal_code: '1165', country_code: 'dk',
        first_name: 'Ada', phone: '123' } },
      { id: 'order_2', billing_address: null },
      { id: 'order_3' },
      { id: 'order_4', billing_address: { address_1: '', city: '' } },
      { id: 'order_nobody_asked_for', billing_address: { city: 'Elsewhere' } },
    ] }));
    const { billing } = await loadOrderRowDetails(context, ['order_1', 'order_2', 'order_3', 'order_4', 'order_missing']);
    expect([...billing]).toEqual([
      ['order_1', 'Nørregade 1, Copenhagen, 1165, DK'], ['order_2', null], ['order_3', null], ['order_4', null],
    ]);
    expect(billing.has('order_missing')).toBe(false);
    expect(billing.has('order_nobody_asked_for')).toBe(false);
  });

  it('hides store billing only for till sales and prefers customer billing metadata', async () => {
    const shipping_address = { address_1: 'Store St 1', country_code: 'dk' };
    const metadata = { tally_client_id: 'sale1' };
    const orders = [
      { id: 'guest', shipping_address, metadata, billing_address: { address_1: ' Store St 1 ', address_2: ' ', country_code: ' DK ' } },
      { id: 'customer', shipping_address, metadata, billing_address: { ...shipping_address, address_1: 'Home St 2' } },
      { id: 'metadata', shipping_address, billing_address: shipping_address,
        metadata: { ...metadata, tally_customer_billing: { address1: 'Other St 3', postcode: '75001', country: 'fr' } } },
      { id: 'web', shipping_address, billing_address: shipping_address },
    ];
    const { context } = contextWith(json({ orders }));
    const { billing, editable } = await loadOrderRowDetails(context, orders.map(order => order.id));
    expect([...editable]).toEqual([
      ['guest', { billing: true, shipping: false }],
      ['customer', { billing: true, shipping: false }],
      ['metadata', { billing: false, shipping: false }],
      ['web', { billing: true, shipping: true }],
    ]);
    expect([...billing]).toEqual([['guest', null], ['customer', 'Home St 2, DK'], ['metadata', 'Other St 3, 75001, FR'], ['web', 'Store St 1, DK']]);
  });

  it('reads POS shipping from customer metadata only, and web shipping from the order address', async () => {
    const shipping_address = { address_1: 'Store St 1', country_code: 'dk' };
    const { context } = contextWith(json({ orders: [
      { id: 'pos', shipping_address, metadata: { tally_client_id: 'sale1', tally_customer_shipping: { address1: 'Home St 2', country: 'de' } } },
      { id: 'guest', shipping_address, metadata: { tally_client_id: 'sale2' } },
      { id: 'web', shipping_address: { address_1: 'Web St 3', postal_code: '75001', country_code: 'fr' } },
    ] }));
    const { shipping, editable } = await loadOrderRowDetails(context, ['pos', 'guest', 'web']);
    expect(editable.get('pos')).toEqual({ billing: true, shipping: false });
    expect([...shipping]).toEqual([['pos', 'Home St 2, DE'], ['guest', null], ['web', 'Web St 3, 75001, FR']]);
  });

  it('reads each order\'s register from metadata.tally_register_id, null when absent or blank', async () => {
    const orders = [{ id: 'pos', metadata: { tally_register_id: 'dev-1' } }, { id: 'blank', metadata: { tally_register_id: '  ' } }, { id: 'web' }];
    const { context } = contextWith(json({ orders }));
    const { registers } = await loadOrderRowDetails(context, ['pos', 'blank', 'web']);
    expect([...registers]).toEqual([['pos', 'dev-1'], ['blank', null], ['web', null]]);
  });

  it('reads trimmed string notes and records null for answered orders without one', async () => {
    const orders = [{ id: 'text', metadata: { tally_note: ' Ring the bell ' } }, { id: 'number', metadata: { tally_note: 3 } },
      { id: 'object', metadata: { tally_note: {} } }, { id: 'array', metadata: { tally_note: ['note'] } },
      { id: 'blank', metadata: { tally_note: '  ' } }, { id: 'noKey', metadata: {} }, { id: 'noMetadata' }];
    const { context } = contextWith(json({ orders: [...orders, { id: 'unasked' }] }));
    const { notes } = await loadOrderRowDetails(context, [...orders.map(order => order.id), 'unanswered']);
    expect([...notes]).toEqual([['text', 'Ring the bell'], ['number', null], ['object', null], ['array', null],
      ['blank', null], ['noKey', null], ['noMetadata', null]]);
  });

  it('reads trimmed string cashier refs, null for non-strings, and nothing for unasked ids', async () => {
    const orders = [{ id: 'text', metadata: { tally_cashier_ref: ' ada@example.com ' } }, { id: 'number', metadata: { tally_cashier_ref: 3 } },
      { id: 'object', metadata: { tally_cashier_ref: {} } }, { id: 'blank', metadata: { tally_cashier_ref: ' ' } }, { id: 'noMetadata' }];
    const { context } = contextWith(json({ orders: [...orders, { id: 'unasked', metadata: { tally_cashier_ref: 'bob' } }] }));
    const { cashiers } = await loadOrderRowDetails(context, [...orders.map(order => order.id), 'unanswered']);
    expect([...cashiers]).toEqual([['text', 'ada@example.com'], ['number', null], ['object', null], ['blank', null], ['noMetadata', null]]);
  });

  it('reads one tender\'s tendered and change, null for an answered order without, and nothing for unanswered ids', async () => {
    const orders = [
      { id: 'good', metadata: { tally_payments: [{ method: 'cash', amountMinor: 1550, tenderedMinor: 2000, changeMinor: 450 }] },
        payment_collections: [liveCollection] },
      { id: 'kindOnly', metadata: { tally_payments: [{ method: 'cash' }] }, payment_collections: [liveCollection] }, { id: 'noMetadata' }];
    const { context } = contextWith(json({ orders }));
    const { tendered } = await loadOrderRowDetails(context, [...orders.map(order => order.id), 'unanswered']);
    expect([...tendered]).toEqual([['good', { tenderedMinor: 2000, changeMinor: 450 }], ['kindOnly', null], ['noMetadata', null]]);
  });

  it('maps pictures by line id for each answered order, including orders without pictures', async () => {
    const thumbnail = 'https://store.test/shirt.jpg';
    const orders = [
      { id: 'pictured', items: [{ id: 'l1' }, { id: 'l2', thumbnail }] },
      { id: 'plain', items: [{ id: 'l3' }] },
      { id: 'missing' }, { id: 'malformed', items: {} },
      { id: 'invalid', items: [{ id: 'l4', thumbnail: '  ' }, { id: 'l5', thumbnail: null },
        { id: 'l6', thumbnail: 5 }, { id: 7, thumbnail }] },
    ];
    const { context } = contextWith(json({ orders }));
    const { thumbnails } = await loadOrderRowDetails(context, [...orders.map(order => order.id), 'unanswered']);
    expect([...thumbnails]).toEqual([
      ['pictured', new Map([['l2', thumbnail]])], ['plain', new Map()], ['missing', new Map()],
      ['malformed', new Map()], ['invalid', new Map()],
    ]);
  });

  it('reads the fulfilment status, null when it is missing or not a string', async () => {
    const orders = [{ id: 'sent', fulfillment_status: 'shipped' }, { id: 'missing' }, { id: 'null', fulfillment_status: null }, { id: 'number', fulfillment_status: 5 }];
    const { context } = contextWith(json({ orders }));
    const { fulfilments } = await loadOrderRowDetails(context, [...orders.map(order => order.id), 'unanswered']);
    expect([...fulfilments]).toEqual([['sent', 'shipped'], ['missing', null], ['null', null], ['number', null]]);
  });

  const owing = (pending_difference: unknown, rest: object = {}) => ({ status: 'completed', currency_code: 'eur', summary: { pending_difference }, credit_lines: [], items: [], ...rest });
  const requested = (title: unknown, return_requested_quantity: unknown, rest: object = {}) => ({ id: 'l', title, detail: { return_requested_quantity }, ...rest });
  it.each<[string, object, { owedMinor: number; inReturn?: { name: string; quantity: number }[] } | null]>([
    ['nothing open', owing(0), null],
    ['4.76 to pay', owing(4.76), { owedMinor: 476 }],
    ['3.00 to give back', owing(-3), { owedMinor: -300 }],
    ['less than a cent to give back', owing(-0.004), null],
    ['less than a cent to pay', owing(0.004), null],
    ['yen, without decimals', owing(-3, { currency_code: 'jpy' }), { owedMinor: -3 }],
    ['dinars, with three decimals', owing(-1.234, { currency_code: 'kwd' }), { owedMinor: -1234 }],
    ['items in a return, in the order of the lines', owing(0, { items: [requested('Shirt', 2), requested('Mug', 0), requested(' ', 1, { product_title: 'Cap' }), requested('Sock', '1')] }),
      { owedMinor: 0, inReturn: [{ name: 'Shirt', quantity: 2 }, { name: 'Cap', quantity: 1 }] }],
    ['an item in a return and 10.00 to give back', owing(-10, { items: [requested('Shirt', 1)] }), { owedMinor: -1000, inReturn: [{ name: 'Shirt', quantity: 1 }] }],
    ['a credit of 4.00', owing(-10, { credit_lines: [{ amount: 4 }] }), null],
    ['a credit of 4.00 leaves the item in a return', owing(-10, { credit_lines: [{ amount: 4 }], items: [requested('Shirt', 1)] }), { owedMinor: 0, inReturn: [{ name: 'Shirt', quantity: 1 }] }],
    ['two credits that cancel out', owing(-10, { credit_lines: [{ amount: 4 }, { amount: -4 }] }), null],
    ['a credit of one cent', owing(-10, { credit_lines: [{ amount: 0.01 }] }), null],
    ['a credit of less than a cent', owing(-10, { credit_lines: [{ amount: 0.004 }] }), { owedMinor: -1000 }],
    ['a credit that is not a number', owing(-10, { credit_lines: [{ amount: '4' }] }), null],
    ['a canceled order', owing(-10, { status: 'canceled', items: [requested('Shirt', 1)] }), null],
    ['no summary', owing(-10, { summary: undefined }), null],
    ['a figure that is not a number', owing('-10'), null],
    ['no credits answered', owing(-10, { credit_lines: undefined }), null],
    ['no currency', owing(-10, { currency_code: undefined }), null],
  ])('reads what is still open on an order: %s', async (_name, order, expected) => {
    const { context } = contextWith(json({ orders: [{ id: 'order_1', ...order }] }));
    const { unsettled } = await loadOrderRowDetails(context, ['order_1', 'unanswered']);
    expect([...unsettled]).toEqual([['order_1', expected && { inReturn: [], ...expected }]]);
  });

  it('sends nothing for no ids', async () => {
    const { fetch, context } = contextWith(json({ orders: [] }));
    expect(await loadOrderRowDetails(context, [])).toEqual({ billing: new Map(), kinds: new Map(), notes: new Map(), cashiers: new Map(),
      addresses: new Map(), phones: new Map(), modified: new Map(), paid: new Map(), shipping: new Map(), registers: new Map(), tendered: new Map(),
      thumbnails: new Map(), editable: new Map(), fulfilments: new Map(), unsettled: new Map() });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([[401, 'unauthorized'], [403, 'forbidden']] as const)('HTTP %s is ConnectorUnauthorizedError %s', async (status, code) => {
    const { context } = contextWith(json({}, status));
    const error = await loadOrderRowDetails(context, ['order_1']).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConnectorUnauthorizedError);
    expect(error).toMatchObject({ code, status });
  });

  it('a refused fetch is a network CustomerServiceError', async () => {
    const { context } = contextWith(new TypeError('Failed to fetch'));
    const error = await loadOrderRowDetails(context, ['order_1']).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CustomerServiceError);
    expect(error).toMatchObject({ code: 'network', message: 'Failed to fetch' });
  });

  it('another HTTP failure, or a body without an orders array, is a server CustomerServiceError', async () => {
    for (const answer of [json({}, 500), json({ order: {} }), json({ orders: null })]) {
      const { context } = contextWith(answer);
      const error = await loadOrderRowDetails(context, ['order_1']).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CustomerServiceError);
      expect(error).toMatchObject({ code: 'server' });
    }
  });
});
