// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRxDatabase, randomToken, type RxCollection, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { addPosOrderCollection, createOrderBuilder, finalizeOrder, type PosOrder } from '@tallyui/pos';
import { useOlderSales } from './older-sales';

function sale(id: string, extra: Partial<PosOrder> = {}): PosOrder {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 1200 });
  return { ...finalizeOrder(builder.getSnapshot()), id, syncStatus: 'applied', ...extra };
}
const newest = sale('new');
const dbs: RxDatabase[] = [];
async function openStore(...sales: PosOrder[]) {
  const db = await createRxDatabase({ name: `older${randomToken(8)}`, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }) });
  dbs.push(db);
  const orders = await addPosOrderCollection(db);
  await orders.bulkInsert(sales);
  // Every subscription reads once at its start and once per write, so the reads tell whether one is open.
  return { orders, reads: vi.spyOn(orders.storageInstance, 'query') };
}
type Props = { orders: RxCollection<PosOrder> | null; ids: string[]; recent?: PosOrder[] };
// `renders` holds the ids of every render, not only the last.
function mount(initialProps: Props) {
  const renders: string[][] = [];
  const view = renderHook(({ orders, ids, recent = [newest] }: Props) => {
    const older = useOlderSales(orders, recent, ids);
    renders.push(older.map(order => order.id));
    return older;
  }, { initialProps });
  return { ...view, renders, found: () => view.result.current.map(order => order.id).sort() };
}
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
let store: Awaited<ReturnType<typeof openStore>>;

beforeEach(async () => { store = await openStore(newest, sale('old-1'), sale('old-2')); });
afterEach(async () => { cleanup(); await Promise.all(dbs.splice(0).map(db => db.remove())); });

it('returns a stored sale that is not recent, and neither a recent one nor one the till does not hold', async () => {
  const view = mount({ orders: store.orders, ids: ['new', 'old-1', 'another-till'] });
  await waitFor(() => expect(view.found()).toEqual(['old-1']));
});

it('does not subscribe when nothing is missing or there is no store', async () => {
  const view = mount({ orders: store.orders, ids: ['new'] });
  mount({ orders: null, ids: ['old-1'] });
  await act(async () => { await store.orders.insert(sale('later')); });
  await settle();
  expect(store.reads).not.toHaveBeenCalled();
  expect(view.found()).toEqual([]);
});

it('does not subscribe again for the same set in new arrays', async () => {
  const view = mount({ orders: store.orders, ids: ['old-1', 'old-2'] });
  await waitFor(() => expect(view.found()).toEqual(['old-1', 'old-2']));
  const { current } = view.result;
  view.rerender({ orders: store.orders, ids: ['old-2', 'new', 'old-1', 'old-1'], recent: [{ ...newest }] });
  await settle();
  expect(store.reads).toHaveBeenCalledOnce();
  expect(view.result.current).toBe(current);
});

it('keeps a found sale in every render while a larger set is read, and drops one no longer asked for', async () => {
  const view = mount({ orders: store.orders, ids: ['old-1'] });
  await waitFor(() => expect(view.found()).toEqual(['old-1']));
  view.renders.length = 0;
  view.rerender({ orders: store.orders, ids: ['old-1', 'old-2'] });
  await waitFor(() => expect(view.found()).toEqual(['old-1', 'old-2']));
  expect(view.renders.every(ids => ids.includes('old-1'))).toBe(true);
  view.rerender({ orders: store.orders, ids: ['old-2'] });
  expect(view.found()).toEqual(['old-2']);
});

it('returns nothing of the old store in any render after the store changes', async () => {
  const other = await openStore(sale('old-2'));
  const view = mount({ orders: store.orders, ids: ['old-1', 'old-2'] });
  await waitFor(() => expect(view.found()).toEqual(['old-1', 'old-2']));
  view.renders.length = 0;
  view.rerender({ orders: other.orders, ids: ['old-1', 'old-2'] });
  expect(view.renders.flat()).toEqual([]);
  await waitFor(() => expect(view.found()).toEqual(['old-2']));
  view.rerender({ orders: null, ids: ['old-1', 'old-2'] });
  expect(view.found()).toEqual([]);
});

it('passes on a change to the stored sale, and reads nothing after unmount', async () => {
  const view = mount({ orders: store.orders, ids: ['old-1'] });
  await waitFor(() => expect(view.found()).toEqual(['old-1']));
  const change = (note: string) => act(async () => { await (await store.orders.findOne('old-1').exec())!.incrementalPatch({ note }); });
  await change('Ring');
  await waitFor(() => expect(view.result.current[0].note).toBe('Ring'));
  view.unmount();
  store.reads.mockClear();
  await store.orders.insert(sale('later'));
  await settle();
  expect(store.reads).not.toHaveBeenCalled();
});

it('returns nothing, without throwing, when the read fails', async () => {
  store.reads.mockRejectedValueOnce(new Error('storage'));
  const view = mount({ orders: store.orders, ids: ['old-1'] });
  await settle();
  expect(store.reads).toHaveBeenCalledOnce();
  expect(view.found()).toEqual([]);
  expect(mount({ orders: {} as RxCollection<PosOrder>, ids: ['old-1'] }).found()).toEqual([]);
});
