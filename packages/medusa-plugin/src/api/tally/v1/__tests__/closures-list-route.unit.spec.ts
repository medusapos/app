import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import type { StoredClosure } from '../../../../modules/tally-register/types'
import { toClosureHistoryRow } from '../closure-history'
import { GET } from '../registers/[id]/closures/route'

it('adds the corrections count to every list row without changing its other fields or order', async () => {
  const stored: StoredClosure[] = [3, 2, 1].map(number => ({
    id: `closure_${number}`, session_id: `session_${number}`, register_id: 'register_1', number,
    business_day: '2026-01-01', opened_at: '2026-01-01T08:00:00Z', closed_at: '2026-01-01T10:00:00Z',
    opened_by: 'opener', closed_by: 'closer', approved_by: null, approval_id: null, store_key: null, device_name: null,
    opening_float_minor: 10, till_expected: { cash: 110 }, counted: { cash: 110 },
    count_note: null,
    period_sales_total_minor: 100, period_refunds_total_minor: 0, perpetual_sales_total_minor: number * 100,
    perpetual_refunds_total_minor: 0, till_period_refunds_total_minor: null, unsynced_count: 0, unsynced_total_minor: 0,
    software_version: '1.0', order_ids: [], movement_ids: [],
  }))
  const closures = stored.map((row, count) => ({ ...row, corrections_count: count }))
  const req = { query: {}, params: { id: 'register_1' }, scope: { resolve: () => ({ closureHistory: async () => ({ closures, more: true }) }) } }
  const json = jest.fn()
  await GET(req as unknown as MedusaRequest, { json } as unknown as MedusaResponse)
  expect(json.mock.calls).toStrictEqual([[{ closures: stored.map((row, count) => ({ ...toClosureHistoryRow(row), correctionsCount: count })), more: true }]])
})
