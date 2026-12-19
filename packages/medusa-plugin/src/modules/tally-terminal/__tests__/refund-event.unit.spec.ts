import { refundIdempotencyKey } from '../refund-event'

const refund = { id: 're_till', created: 1000 }
const event = { id: 'evt_till', type: 'refund.created', created: 1001, data: { object: { id: refund.id } },
  request: { idempotency_key: 'ref_till' } }
const other = { ...event, id: 'evt_other', data: { object: { id: 're_other' } }, request: { idempotency_key: 'ref_other' } }

it('finds the key on page two using the same window and the last event id', async () => {
  const listRefundEvents = jest.fn()
    .mockResolvedValueOnce({ data: [{ ...other, id: 'evt_first' }, other], has_more: true })
    .mockResolvedValueOnce({ data: [event], has_more: false })
  expect(await refundIdempotencyKey({ listRefundEvents }, refund)).toBe('ref_till')
  const filters = { 'created[gte]': 940, 'created[lte]': 1600 }
  expect(listRefundEvents.mock.calls).toEqual([[filters], [{ ...filters, starting_after: 'evt_other' }]])
})

it('ignores events for other refunds', async () => {
  const listRefundEvents = jest.fn().mockResolvedValue({ data: [event, other], has_more: false })
  expect(await refundIdempotencyKey({ listRefundEvents }, refund)).toBe('ref_till')
})

it('returns a UUID key unchanged', async () => {
  const idempotency_key = '98c7e82f-a692-4271-801c-a6a8f73593ac'
  const listRefundEvents = jest.fn().mockResolvedValue({ data: [{ ...event, request: { idempotency_key } }], has_more: false })
  expect(await refundIdempotencyKey({ listRefundEvents }, refund)).toBe(idempotency_key)
})

it('returns null when no event names the refund', async () => {
  const listRefundEvents = jest.fn().mockResolvedValue({ data: [other], has_more: false })
  expect(await refundIdempotencyKey({ listRefundEvents }, refund)).toBeNull()
})

it('returns null for a second match even on a later page with the same key', async () => {
  const listRefundEvents = jest.fn().mockResolvedValueOnce({ data: [event], has_more: true })
    .mockResolvedValueOnce({ data: [{ ...event, id: 'evt_duplicate' }], has_more: false })
  expect(await refundIdempotencyKey({ listRefundEvents }, refund)).toBeNull()
})

it.each([
  ['missing request', undefined], ['null request', null], ['non-object request', 'req_1'],
  ['missing key', {}], ['null key', { idempotency_key: null }], ['empty key', { idempotency_key: '' }],
  ['non-string key', { idempotency_key: 42 }],
])('returns null for a %s', async (_case, request) => {
  const listRefundEvents = jest.fn().mockResolvedValue({ data: [{ ...event, request }], has_more: false })
  expect(await refundIdempotencyKey({ listRefundEvents }, refund)).toBeNull()
})

it.each([
  ['missing data', { has_more: false }], ['non-array data', { data: {}, has_more: false }],
  ['non-boolean has_more', { data: [], has_more: 0 }], ['no cursor', { data: [], has_more: true }],
  ['non-string event id', { data: [{ ...other, id: 1 }], has_more: false }],
  ['missing object', { data: [{ ...other, data: {} }], has_more: false }],
  ['non-string object id', { data: [{ ...other, data: { object: { id: 1 } } }], has_more: false }],
  ['unexpected event type', { data: [{ ...other, type: 'refund.updated' }], has_more: false }],
])('returns null for a malformed page after a match (%s)', async (_case, page) => {
  const listRefundEvents = jest.fn().mockResolvedValueOnce({ data: [event], has_more: true }).mockResolvedValueOnce(page)
  expect(await refundIdempotencyKey({ listRefundEvents }, refund)).toBeNull()
})

it('returns null when a page cannot be read after a match', async () => {
  const listRefundEvents = jest.fn().mockResolvedValueOnce({ data: [event], has_more: true }).mockRejectedValueOnce(new Error('offline'))
  expect(await refundIdempotencyKey({ listRefundEvents }, refund)).toBeNull()
})

it.each([false, true])('reads at most 20 pages and requires a complete window (page 20 has_more=%s)', async more => {
  const listRefundEvents = jest.fn().mockResolvedValueOnce({ data: [event], has_more: true })
  for (let page = 2; page <= 20; page++) {
    listRefundEvents.mockResolvedValueOnce({ data: [{ ...other, id: `evt_${page}` }], has_more: page < 20 || more })
  }
  expect(await refundIdempotencyKey({ listRefundEvents }, refund)).toBe(more ? null : 'ref_till')
  expect(listRefundEvents).toHaveBeenCalledTimes(20)
})
