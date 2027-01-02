import type { RefundPricing } from '../execute'
import { quoteRefund } from '../quote'

const line = { orderLineId: 'line_1', quantity: 1, restock: true, netMinor: 840, taxMinor: 160 }
const ready: RefundPricing = { ok: true, totalMinor: 1000, roundingMinor: 0, lines: [line],
  refunds: [], byMethod: {}, medusaRefunds: [] }
const mismatch: RefundPricing = { ok: false, code: 'amount_mismatch', message: "The refund total differs from the store's.",
  data: { expectedMinor: 0, serverMinor: 1000 } }

describe('quoteRefund', () => {
  it('maps a matching price in one pass', async () => {
    const priceAt = jest.fn(async (_total: number) => ready)
    expect(await quoteRefund(priceAt, 1000)).toEqual({ ok: true, totalMinor: 1000, roundingMinor: 0,
      lines: [{ ...line, stockOnly: false }] })
    expect(priceAt.mock.calls).toEqual([[1000]])
  })

  it('prices the store total after an estimate mismatch', async () => {
    const priceAt = jest.fn<Promise<RefundPricing>, [number]>().mockResolvedValueOnce(mismatch).mockResolvedValueOnce(ready)
    expect(await quoteRefund(priceAt, 0)).toMatchObject({ ok: true, totalMinor: 1000 })
    expect(priceAt.mock.calls).toEqual([[0], [1000]])
  })

  it('prices again with the figures that stay open and answers them', async () => {
    const open = { openStoreCreditMinor: 1000, openPaymentMinor: 300 }
    const priceAt = jest.fn<Promise<RefundPricing>, [number, unknown?]>()
      .mockResolvedValueOnce({ ...mismatch, data: { expectedMinor: 1000, serverMinor: 1000, ...open } }).mockResolvedValueOnce({ ...ready, open })
    expect(await quoteRefund(priceAt, 1000)).toEqual({ ok: true, totalMinor: 1000, roundingMinor: 0, ...open, lines: [{ ...line, stockOnly: false }] })
    expect(priceAt.mock.calls).toEqual([[1000], [1000, open]])
  })

  it('returns a second mismatch without a third pass', async () => {
    const cap = { ...mismatch, message: 'Funding cap', data: { expectedMinor: 1000, serverMinor: 900 } }
    const priceAt = jest.fn<Promise<RefundPricing>, [number]>().mockResolvedValueOnce(mismatch).mockResolvedValueOnce(cap)
    expect(await quoteRefund(priceAt, 0)).toEqual(cap)
    expect(priceAt.mock.calls).toEqual([[0], [1000]])
  })

  it('returns an order state refusal on the first pass', async () => {
    const refused: RefundPricing = { ok: false, code: 'order_state', message: 'Store credit', data: { reason: 'credit_line' } }
    const priceAt = jest.fn(async () => refused)
    expect(await quoteRefund(priceAt, 0)).toEqual(refused)
    expect(priceAt).toHaveBeenCalledTimes(1)
  })

  it('adds cash rounding back to the command total', async () => {
    const priceAt = async () => ({ ...ready, totalMinor: 998, roundingMinor: 2 })
    expect(await quoteRefund(priceAt, 1000)).toMatchObject({ ok: true, totalMinor: 1000, roundingMinor: 2 })
  })

  it('marks a line with zero net and tax as stock only', async () => {
    const priceAt = async () => ({ ...ready, totalMinor: 0, lines: [{ ...line, netMinor: 0, taxMinor: 0 }] })
    expect(await quoteRefund(priceAt, 0)).toMatchObject({ ok: true, lines: [{ stockOnly: true }] })
  })

  it('omits data when the refusal has none', async () => {
    const result = await quoteRefund(async () => ({ ok: false, code: 'nothing_to_refund', message: 'Nothing', data: undefined }), 0)
    expect(result).toStrictEqual({ ok: false, code: 'nothing_to_refund', message: 'Nothing' })
  })

  it('returns a cash rounding mismatch unchanged on the first pass', async () => {
    const refused: RefundPricing = { ok: false, code: 'amount_mismatch',
      message: "The cash rounding differs from the sale's.",
      data: { expectedRoundingMinor: 2, requestedRoundingMinor: 3 } }
    const priceAt = jest.fn(async () => refused)
    expect(await quoteRefund(priceAt, 1000)).toStrictEqual(refused)
    expect(priceAt).toHaveBeenCalledTimes(1)
  })
})
