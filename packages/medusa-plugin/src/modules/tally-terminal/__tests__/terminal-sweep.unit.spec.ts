import type { MedusaContainer } from '@medusajs/framework/types'
import { config } from '../../../jobs/tally-terminal-sweep'
import { TALLY_LEDGER_MODULE } from '../../tally-ledger'
import { AUTHORIZED_WINDOW_MS, PENDING_WINDOW_MS, sweepAction, sweepTerminalLegs } from '../sweep'

const now = new Date('2026-12-10T12:00:00.000Z')
const ago = (ms: number) => new Date(now.getTime() - ms)
const MINUTE = 60 * 1000
const row = (state: string, extra: { capture_state?: string; hold_released?: boolean | null; order_id?: string | null; age?: number } = {}) => ({
  state, hold_released: extra.hold_released ?? null, capture_state: extra.capture_state ?? 'none', order_id: extra.order_id ?? null, created_at: ago(extra.age ?? 0),
}) as Parameters<typeof sweepAction>[0]

describe('the capture-sweeper selection', () => {
  it('has the ADR windows: 15 minutes pending (A4), 36 hours authorized with no order (D2)', () => {
    expect(PENDING_WINDOW_MS).toBe(15 * MINUTE)
    expect(AUTHORIZED_WINDOW_MS).toBe(36 * 60 * MINUTE)
    expect(config).toEqual({ name: 'tally-terminal-sweep', schedule: '*/15 * * * *' })
  })

  it('captures a recorded row with capture none or uncertain, whatever its age; never cancels a recorded row', () => {
    for (const age of [0, 15 * MINUTE + 1000, 36 * 60 * MINUTE + MINUTE, 30 * 24 * 60 * MINUTE]) {
      expect(sweepAction(row('recorded', { capture_state: 'none', order_id: 'order_1', age }), now)).toBe('capture')
      expect(sweepAction(row('recorded', { capture_state: 'uncertain', order_id: 'order_1', age }), now)).toBe('capture')
      expect(sweepAction(row('recorded', { capture_state: 'captured', order_id: 'order_1', age }), now)).toBeNull()
    }
  })

  it('checks a failed leg with an outstanding hold only during its first 30 days', () => {
    const limit = 30 * 24 * 60 * MINUTE
    for (const age of [0, limit - 1, limit, limit + 1]) {
      for (const hold_released of [false, null, true]) {
        expect(sweepAction(row('recorded', { capture_state: 'failed', hold_released, age }), now))
          .toBe(!hold_released && age < limit ? 'check' : null)
      }
    }
  })

  it('cancels a pending row only past 15 minutes', () => {
    expect(sweepAction(row('pending', { age: 15 * MINUTE - 1000 }), now)).toBeNull()
    expect(sweepAction(row('pending', { age: 15 * MINUTE }), now)).toBeNull()
    expect(sweepAction(row('pending', { age: 15 * MINUTE + 1000 }), now)).toBe('cancel')
  })

  it('cancels an authorized row with no order only past 36 hours', () => {
    expect(sweepAction(row('authorized', { age: 36 * 60 * MINUTE - MINUTE }), now)).toBeNull()
    expect(sweepAction(row('authorized', { age: 36 * 60 * MINUTE }), now)).toBeNull()
    expect(sweepAction(row('authorized', { age: 36 * 60 * MINUTE + MINUTE }), now)).toBe('cancel')
    expect(sweepAction(row('authorized', { order_id: 'order_1', age: 36 * 60 * MINUTE + MINUTE }), now)).toBeNull()
  })

  it('leaves declined and cancelled rows alone', () => {
    for (const state of ['declined', 'cancelled']) expect(sweepAction(row(state, { age: 40 * 60 * MINUTE }), now)).toBeNull()
  })
})

it('terminal leg sweep is a no-op without a terminal option', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch')
  const resolve = jest.fn((key: string) => {
    if (key === TALLY_LEDGER_MODULE) return { getPluginOptions: () => ({ experimentalSync: true }) }
    throw new Error(`resolved ${key}`)
  })
  await sweepTerminalLegs({ resolve } as unknown as MedusaContainer)
  expect(resolve.mock.calls).toEqual([[TALLY_LEDGER_MODULE]])
  expect(fetch).not.toHaveBeenCalled()
  fetch.mockRestore()
})
