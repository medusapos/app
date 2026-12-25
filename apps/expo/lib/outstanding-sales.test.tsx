// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createRxDatabase, deepEqual, randomToken, type RxCollection, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { addPosOrderCollection, createOrderBuilder, finalizeOrder, markAttentionHandled, type PosOrder } from '@tallyui/pos';
import { OutstandingSalesProvider, useOutstandingSales } from './outstanding-sales';

const warnings: PosOrder['warnings'] = [{ code: 'total_mismatch', expectedMinor: 1200, serverMinor: 1000 }];
function sale(id: string, extra: Partial<PosOrder> = {}): PosOrder {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 1200 });
  return { ...finalizeOrder(builder.getSnapshot()), id, saleId: id, syncStatus: 'applied', ...extra };
}
const dbs: RxDatabase[] = [];
async function openStore(...sales: PosOrder[]) {
  const db = await createRxDatabase({ name: `attention${randomToken(8)}`, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }) });
  dbs.push(db);
  const orders = await addPosOrderCollection(db);
  await orders.bulkInsert(sales);
  return orders;
}
afterEach(async () => { cleanup(); await Promise.all(dbs.splice(0).map(db => db.remove())); });

function mount(orders: RxCollection<PosOrder>) {
  const seen = vi.fn<(sales: PosOrder[]) => void>();
  function Probe() {
    seen(useOutstandingSales());
    return null;
  }
  const tree = (collection: RxCollection<PosOrder>) =>
    <OutstandingSalesProvider orders={collection}><Probe /></OutstandingSalesProvider>;
  const view = render(tree(orders));
  const ids = () => seen.mock.lastCall![0].map(order => order.id).sort();
  return { seen, ids, unmount: view.unmount, changeStore: (other: RxCollection<PosOrder>) => view.rerender(tree(other)) };
}

// Hold the actual storage result so later writes cannot change what the first read saw.
function holdAcceptedRead(orders: RxCollection<PosOrder>) {
  const query = orders.storageInstance.query.bind(orders.storageInstance);
  const captured = vi.fn();
  let release!: () => void;
  let reject!: (error: Error) => void;
  vi.spyOn(orders.storageInstance, 'query').mockImplementation(async prepared => {
    const result = await query(prepared);
    if (deepEqual(prepared.query.selector.syncStatus, { $eq: 'applied' })) {
      await new Promise<void>((resolve, fail) => {
        release = resolve;
        reject = fail;
        captured();
      });
    }
    return result;
  });
  return { captured, release: () => release(), reject: () => reject(new Error('read failed')) };
}

it('lists a previously accepted sale with a warning and omits an ordinary sale', async () => {
  const view = mount(await openStore(sale('warned', { warnings }), sale('ordinary')));
  await waitFor(() => expect(view.ids()).toEqual(['warned']));
});

it('keeps a pending sale continuously when accepted with a warning and drops one accepted without', async () => {
  const orders = await openStore(sale('warned', { syncStatus: 'pending' }), sale('ordinary', { syncStatus: 'pending' }));
  const view = mount(orders);
  await waitFor(() => expect(view.ids()).toEqual(['ordinary', 'warned']));
  view.seen.mockClear();
  await act(async () => {
    await (await orders.findOne('warned').exec())!.incrementalPatch({ syncStatus: 'applied', warnings });
    await (await orders.findOne('ordinary').exec())!.incrementalPatch({ syncStatus: 'applied' });
  });
  await waitFor(() => expect(view.ids()).toEqual(['warned']));
  expect(view.seen.mock.lastCall![0][0]).toMatchObject({ syncStatus: 'applied', warnings });
  expect(view.seen.mock.calls.every(([sales]) => sales.some(order => order.id === 'warned'))).toBe(true);
});

it('removes a handled warning and omits it when the store is opened again', async () => {
  const orders = await openStore(sale('handled', { warnings }), sale('open', { warnings }));
  const view = mount(orders);
  await waitFor(() => expect(view.ids()).toEqual(['handled', 'open']));
  await act(async () => { await markAttentionHandled(orders, 'handled'); });
  await waitFor(() => expect(view.ids()).toEqual(['open']));
  view.unmount();
  const reopened = mount(orders);
  await waitFor(() => expect(reopened.ids()).toEqual(['open']));
});

it('drops a warned sale that is deleted from the till', async () => {
  const orders = await openStore(sale('deleted', { warnings }), sale('open', { warnings }));
  const view = mount(orders);
  await waitFor(() => expect(view.ids()).toEqual(['deleted', 'open']));
  await act(async () => { await (await orders.findOne('deleted').exec())!.remove(); });
  await waitFor(() => expect(view.ids()).toEqual(['open']));
});

it('lists a local warning alone and a late session alone', async () => {
  const view = mount(await openStore(sale('local', { localWarnings: [{ code: 'customer_omitted', field: 'email' }] }),
    sale('late', { lateSessionId: 'closed' })));
  await waitFor(() => expect(view.ids()).toEqual(['late', 'local']));
});

it('keeps an older warning across fifty ordinary writes without another accepted read or reader render', async () => {
  const orders = await openStore(sale('warned', { warnings }), sale('pending', { syncStatus: 'pending' }));
  const reads = vi.spyOn(orders.storageInstance, 'query');
  const view = mount(orders);
  await waitFor(() => expect(view.ids()).toEqual(['pending', 'warned']));
  expect(reads.mock.calls.filter(([read]) => deepEqual(read.query.selector.syncStatus, { $eq: 'applied' }))).toHaveLength(1);
  reads.mockClear();
  const renders = view.seen.mock.calls.length;
  await act(async () => {
    for (let i = 0; i < 50; i++) await orders.insert(sale(`later-${i}`));
  });
  expect(view.ids()).toEqual(['pending', 'warned']);
  expect(view.seen).toHaveBeenCalledTimes(renders);
  for (const [read] of reads.mock.calls) {
    expect(read.query.selector).toMatchObject({ syncStatus: { $in: ['rejected', 'pending'] } });
  }
  await act(async () => { await (await orders.findOne('warned').exec())!.incrementalPatch({ note: 'updated' }); });
  await waitFor(() => expect(view.seen.mock.lastCall![0]).toContainEqual(expect.objectContaining({ id: 'warned', note: 'updated' })));
});

it('honours a warning removed after the first read took its snapshot', async () => {
  const orders = await openStore(sale('removed', { warnings }), sale('open', { warnings }));
  const first = holdAcceptedRead(orders);
  const view = mount(orders);
  await waitFor(() => expect(first.captured).toHaveBeenCalledOnce());
  await act(async () => { await (await orders.findOne('removed').exec())!.incrementalPatch({ warnings: [] }); });
  await act(async () => first.release());
  await waitFor(() => expect(view.ids()).toEqual(['open']));
});

it('drops the previous store and ignores its late read', async () => {
  const old = await openStore(sale('late', { warnings }), sale('old', { syncStatus: 'pending' }));
  const other = await openStore(sale('current', { warnings }));
  const first = holdAcceptedRead(old);
  const view = mount(old);
  await waitFor(() => { expect(first.captured).toHaveBeenCalledOnce(); expect(view.ids()).toEqual(['old']); });
  view.seen.mockClear();
  view.changeStore(other);
  expect(view.seen.mock.calls[0][0]).toEqual([]);
  await waitFor(() => expect(view.ids()).toEqual(['current']));
  const renders = view.seen.mock.calls.length;
  await act(async () => { first.release(); await old.insert(sale('another', { warnings })); });
  expect(view.seen).toHaveBeenCalledTimes(renders);
  expect(view.ids()).toEqual(['current']);
});

it('lists refusals while the first read is pending and keeps watching writes after it fails', async () => {
  const orders = await openStore(sale('refused', { syncStatus: 'rejected' }));
  const first = holdAcceptedRead(orders);
  const view = mount(orders);
  await waitFor(() => { expect(first.captured).toHaveBeenCalledOnce(); expect(view.ids()).toEqual(['refused']); });
  await act(async () => first.reject());
  expect(view.ids()).toEqual(['refused']);
  await act(async () => { await orders.insert(sale('warned', { warnings })); });
  await waitFor(() => expect(view.ids()).toEqual(['refused', 'warned']));
});
