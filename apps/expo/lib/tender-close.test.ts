import { createOrderBuilder, type Payment } from '@tallyui/pos';
import { expect, it } from 'vitest';
import { takenToCancelMinor } from './tender-close';

const order = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } }).getSnapshot();
const leg: Payment = { id: 'cash', method: 'cash', amountMinor: 500, takenAt: '2026-11-29T09:00:00Z' };

it('sums the applied amounts of taken legs', () => {
  expect(takenToCancelMinor({ ...order, payments: [leg, { ...leg, id: 'second', amountMinor: 125, tenderedMinor: 200 }] })).toBe(625);
});

it.each(['voided', 'pending', 'failed', 'authorized'] as const)('ignores a %s leg', status => {
  expect(takenToCancelMinor({ ...order, payments: [{ ...leg, status }] })).toBe(0);
});

it.each(['locked', 'reopened'] as const)('ignores a %s leg', flag => {
  expect(takenToCancelMinor({ ...order, payments: [{ ...leg, [flag]: true }] })).toBe(0);
});

it('ignores a leg without takenAt', () => {
  expect(takenToCancelMinor({ ...order, payments: [{ ...leg, takenAt: undefined }] })).toBe(0);
});

it('ignores only matching after-close payments', () => {
  expect(takenToCancelMinor({ ...order, payments: [leg, { ...leg, id: 'new', amountMinor: 250 }],
    afterClose: { sessionId: 'closed', createdAt: order.createdAt, payments: [leg], taxMinor: 0, fees: [], shipping: [] } })).toBe(250);
});
