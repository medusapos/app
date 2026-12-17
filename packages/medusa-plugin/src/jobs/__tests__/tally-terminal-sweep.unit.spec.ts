import type { MedusaContainer } from '@medusajs/framework/types'
import { reconcileWebStripeRefunds } from '../../modules/tally-terminal/refund-reconcile'
import { sweepTerminalLegs } from '../../modules/tally-terminal/sweep'
import tallyTerminalSweep from '../tally-terminal-sweep'

jest.mock('../../modules/tally-terminal/sweep', () => ({ sweepTerminalLegs: jest.fn() }))
jest.mock('../../modules/tally-terminal/refund-reconcile', () => ({ reconcileWebStripeRefunds: jest.fn() }))
const container = {} as MedusaContainer
beforeEach(() => { jest.clearAllMocks() })

it('checks web refunds after the terminal sweep resolves', async () => {
  jest.mocked(sweepTerminalLegs).mockResolvedValueOnce(undefined)
  await tallyTerminalSweep(container)
  expect(reconcileWebStripeRefunds).toHaveBeenCalledTimes(1)
  expect(reconcileWebStripeRefunds).toHaveBeenCalledWith(container)
})

it('checks web refunds and propagates the terminal sweep error', async () => {
  const error = new Error('terminal sweep failed')
  jest.mocked(sweepTerminalLegs).mockRejectedValueOnce(error)
  await expect(tallyTerminalSweep(container)).rejects.toBe(error)
  expect(reconcileWebStripeRefunds).toHaveBeenCalledTimes(1)
  expect(reconcileWebStripeRefunds).toHaveBeenCalledWith(container)
})
