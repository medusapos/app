import type { StoredClosure, StoredClosureCorrection } from '../../../../modules/tally-register/types'
import { toClosureDetail } from '../closures/recount'
import { parseClosuresQuery, toClosureHistoryRow } from '../closure-history'

describe('parseClosuresQuery', () => {
  it('defaults limit to 50 with no before, from or to', () => {
    expect(parseClosuresQuery({})).toStrictEqual({ ok: true, query: { limit: 50 } })
  })

  it('reads limit, before, from and to, and accepts limits 1 and 100', () => {
    expect(parseClosuresQuery({ limit: '10', before: '7', from: '2026-01-01', to: '2026-01-31' }))
      .toStrictEqual({ ok: true, query: { limit: 10, before: 7, from: '2026-01-01', to: '2026-01-31' } })
    expect(parseClosuresQuery({ limit: '1' })).toStrictEqual({ ok: true, query: { limit: 1 } })
    expect(parseClosuresQuery({ limit: '100' })).toStrictEqual({ ok: true, query: { limit: 100 } })
    expect(parseClosuresQuery({ from: '2026-01-01', to: '2026-01-01' }))
      .toStrictEqual({ ok: true, query: { limit: 50, from: '2026-01-01', to: '2026-01-01' } })
  })

  it('reads cashier, and accepts a 200-character id', () => {
    expect(parseClosuresQuery({ cashier: 'user_1', before: '5' }))
      .toStrictEqual({ ok: true, query: { limit: 50, before: 5, cashier: 'user_1' } })
    const long = 'u'.repeat(200)
    expect(parseClosuresQuery({ cashier: long })).toStrictEqual({ ok: true, query: { limit: 50, cashier: long } })
  })

  it.each([
    [{ cashier: '' }],
    [{ cashier: ['a', 'b'] }],
    [{ cashier: 'u'.repeat(201) }],
  ])('refuses cashier %j', (query) => {
    expect(parseClosuresQuery(query)).toStrictEqual({ ok: false, message: 'cashier must be a user id' })
  })

  it.each([
    [{ limit: '0' }, 'limit must be an integer from 1 to 100'],
    [{ limit: '101' }, 'limit must be an integer from 1 to 100'],
    [{ limit: '1.5' }, 'limit must be an integer from 1 to 100'],
    [{ limit: 'ten' }, 'limit must be an integer from 1 to 100'],
    [{ limit: ['1', '2'] }, 'limit must be an integer from 1 to 100'],
    [{ before: '0' }, 'before must be an integer >= 1'],
    [{ before: '-1' }, 'before must be an integer >= 1'],
    [{ before: 'x' }, 'before must be an integer >= 1'],
    [{ from: '2026-1-1' }, 'from must be a day (YYYY-MM-DD)'],
    [{ from: 'today' }, 'from must be a day (YYYY-MM-DD)'],
    [{ to: '20260101' }, 'to must be a day (YYYY-MM-DD)'],
    [{ from: '2026-01-02', to: '2026-01-01' }, 'from must not be after to'],
    [{ limit: '0', from: 'bad' }, 'limit must be an integer from 1 to 100'],
  ])('refuses %j with %s', (query, message) => {
    expect(parseClosuresQuery(query)).toStrictEqual({ ok: false, message })
  })
})

describe('toClosureHistoryRow', () => {
  const stored: StoredClosure = {
    id: 'closure_1', session_id: 'session_1', register_id: 'register_1', number: 1,
    business_day: '2026-01-01', opened_at: '2026-01-01T08:00:00.000Z', closed_at: '2026-01-01T10:00:00.000Z',
    opened_by: 'user_opener', closed_by: 'user_closer', approved_by: 'user_approver', approval_id: 'apv_1',
    store_key: 'store-a', device_name: 'Till 1', till_expected: { cash: 1100, card: 500 }, counted: { cash: 1000, card: 500 },
    period_sales_total_minor: 1000, period_refunds_total_minor: 100,
    perpetual_sales_total_minor: 3000, perpetual_refunds_total_minor: 200, till_period_refunds_total_minor: null,
    unsynced_count: 2, unsynced_total_minor: 500, software_version: '1.0',
    order_ids: ['order_1'], movement_ids: ['movement_1'],
    opening_float_minor: null,
    count_note: null,
  }

  it('a stored count_note is returned as countNote; null leaves no key', () => {
    const note = '<b>&"counted"</b>\ntwice'
    expect(toClosureHistoryRow({ ...stored, count_note: note }).countNote).toBe(note)
    expect(toClosureHistoryRow(stored)).not.toHaveProperty('countNote')
  })

  it('toClosureHistoryRow carries openingFloatMinor as a number and omits it when the session float is null', () => {
    expect(toClosureHistoryRow({ ...stored, opening_float_minor: '250' }).openingFloatMinor).toBe(250)
    expect(toClosureHistoryRow(stored)).not.toHaveProperty('openingFloatMinor')
  })

  it('toClosureHistoryRow carries the stored expected and variance and omits them when null', () => {
    const figures = { expected: { cash: 1100, card: 500 }, variance: { cash: -100, card: 0 } }
    const row = toClosureHistoryRow({ ...stored, ...figures })
    expect(row.expected).toEqual(figures.expected)
    expect(row.variance).toEqual(figures.variance)
    expect(toClosureHistoryRow({ ...stored, ...figures, corrections_count: 2 }).variance).toEqual(figures.variance)
    const unjudged = toClosureHistoryRow({ ...stored, expected: null, variance: null })
    expect(unjudged).not.toHaveProperty('expected')
    expect(unjudged).not.toHaveProperty('variance')
  })

  it.each([0, 1, 2])('carries the stored corrections count %i', (count) => {
    expect(toClosureHistoryRow({ ...stored, corrections_count: count }).correctionsCount).toBe(count)
  })

  it("a corrected row carries the detail's corrections, in its shape and order", () => {
    const corrections: StoredClosureCorrection[] = [
      { sequence: 1, correction_id: 'rc-1', type: 'recount', actor_id: 'user_1', actor_name: 'Ada', approver_id: null, approver_name: null,
        reason: 'Again', created_at: '2026-01-01T11:00:00.000Z', figures: { counted: { cash: 1050 }, variance: { cash: -50 } } },
      { sequence: 2, correction_id: 'rc-2', type: 'recount', actor_id: 'user_2', actor_name: 'Grace', approver_id: 'user_1', approver_name: 'Ada',
        reason: 'And again', created_at: '2026-01-01T12:00:00.000Z', figures: { counted: { cash: 1100 }, variance: { cash: 0 } } },
    ]
    const row = toClosureHistoryRow({ ...stored, corrections_count: 2, corrections })
    expect(row.corrections).toStrictEqual(toClosureDetail({ ...stored, corrections }).corrections)
    expect(row.corrections).toHaveLength(2)
    expect(row).toStrictEqual({ ...toClosureHistoryRow({ ...stored, corrections_count: 2 }), corrections: row.corrections })
  })

  it('a row without corrections has no such field', () => {
    expect(toClosureHistoryRow({ ...stored, corrections: [] })).toStrictEqual(toClosureHistoryRow(stored))
    expect(toClosureHistoryRow(stored)).not.toHaveProperty('corrections')
  })

  it('maps every stored field to its wire name, with approvalVerified true when an approval id is stored', () => {
    expect(toClosureHistoryRow(stored)).toStrictEqual({
      correctionsCount: 0,
      closureId: 'closure_1', sessionId: 'session_1', registerId: 'register_1', number: 1,
      businessDay: '2026-01-01', openedAt: '2026-01-01T08:00:00.000Z', closedAt: '2026-01-01T10:00:00.000Z',
      openedBy: 'user_opener', closedBy: 'user_closer', approvedBy: 'user_approver', approvalVerified: true,
      storeKey: 'store-a', deviceName: 'Till 1', tillExpected: { cash: 1100, card: 500 }, counted: { cash: 1000, card: 500 },
      periodSalesTotalMinor: 1000, periodRefundsTotalMinor: 100,
      perpetualSalesTotalMinor: 3000, perpetualRefundsTotalMinor: 200,
      unsyncedCount: 2, unsyncedTotalMinor: 500, softwareVersion: '1.0',
      orderIds: ['order_1'], movementIds: ['movement_1'],
    })
  })

  it('leaves out null optional fields, and approvalVerified is false without an approval id', () => {
    expect(toClosureHistoryRow({ ...stored, business_day: null, closed_by: null, approved_by: null,
      approval_id: null, store_key: null, device_name: null, opened_by: null })).toStrictEqual({
      correctionsCount: 0,
      closureId: 'closure_1', sessionId: 'session_1', registerId: 'register_1', number: 1,
      openedAt: '2026-01-01T08:00:00.000Z', closedAt: '2026-01-01T10:00:00.000Z', approvalVerified: false,
      tillExpected: { cash: 1100, card: 500 }, counted: { cash: 1000, card: 500 },
      periodSalesTotalMinor: 1000, periodRefundsTotalMinor: 100,
      perpetualSalesTotalMinor: 3000, perpetualRefundsTotalMinor: 200,
      unsyncedCount: 2, unsyncedTotalMinor: 500, softwareVersion: '1.0',
      orderIds: ['order_1'], movementIds: ['movement_1'],
    })
  })

  it('C544-history: a stored till figure comes back as tillPeriodRefundsTotalMinor beside the server\'s period refunds', () => {
    expect(toClosureHistoryRow({ ...stored, till_period_refunds_total_minor: 0 })).toMatchObject({
      periodRefundsTotalMinor: 100, tillPeriodRefundsTotalMinor: 0 })
  })

  it('C544-history: a null till figure leaves tillPeriodRefundsTotalMinor out', () => {
    expect(toClosureHistoryRow(stored)).not.toHaveProperty('tillPeriodRefundsTotalMinor')
  })
})
