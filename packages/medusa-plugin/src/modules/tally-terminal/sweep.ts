import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { capturePaymentWorkflow } from '@medusajs/medusa/core-flows'
import { cancelLeg } from '../../api/tally/v1/terminal/terminal-service'
import { currencyDecimals } from '../../workflows/tally-order-create/money'
import { medusaSumMinor } from '../../workflows/tally-order-refund/price'
import { captureTerminalLegs, stripeFor } from '../../workflows/tally-order-create/terminal-legs'
import { TALLY_TERMINAL_MODULE } from '.'
import { TALLY_LEDGER_MODULE } from '../tally-ledger'
import type TallyLedgerModuleService from '../tally-ledger/service'
import { TerminalLegBusyError, withTerminalLegLocks } from './leg-lock'
import { reconcileTerminalRefunds } from './refund-reconcile'
import type TallyTerminalModuleService from './service'
import type { TallyTerminalPaymentRecord } from './service'
import { StripeTerminalError, StripeUnavailableError } from './stripe-terminal'

// The capture sweeper (ADR 0027 section 4, amendments A1 and A4, ruling D2).

// A4: a till sends a leg to the reader and polls it within seconds; a row still pending after 15 minutes belongs to a
// till that died or gave up, so its reader and PaymentIntent are released.
export const PENDING_WINDOW_MS = 15 * 60 * 1000
// D2: 36 h leaves 12 h before Stripe's two-day authorization expiry. A cancelled hold whose order arrives late is a
// lost sale with the goods gone, while a hold kept a few hours longer costs the customer nothing permanent.
export const AUTHORIZED_WINDOW_MS = 36 * 60 * 60 * 1000

const FAILED_WINDOW_MS = 30 * 24 * 60 * 60 * 1000

type SweepRow = Pick<TallyTerminalPaymentRecord, 'state' | 'capture_state' | 'hold_released' | 'order_id' | 'created_at'>

/** What the sweeper does with a row, from the row alone. A recorded row is only ever captured, never cancelled. */
export function sweepAction(row: SweepRow, now: Date): 'capture' | 'cancel' | 'check' | null {
  const age = now.getTime() - new Date(row.created_at).getTime()
  if (row.state === 'recorded' && row.capture_state === 'failed') return !row.hold_released && age < FAILED_WINDOW_MS ? 'check' : null
  if (row.state === 'recorded') return row.capture_state === 'none' || row.capture_state === 'uncertain' ? 'capture' : null
  if (row.state === 'pending') return age > PENDING_WINDOW_MS ? 'cancel' : null
  if (row.state === 'authorized' && !row.order_id) return age > AUTHORIZED_WINDOW_MS ? 'cancel' : null
  return null
}

/** Re-read under the leg lock. Medusa may only record a capture that Stripe has already taken in full. */
async function checkFailedLeg(container: MedusaContainer, id: string, now: Date) {
  const records = container.resolve<TallyTerminalModuleService>(TALLY_TERMINAL_MODULE)
  const [row] = await records.listTallyTerminalPayments({ id })
  if (!row || sweepAction(row, now) !== 'check') return
  const pi = await stripeFor(container).retrievePaymentIntent(row.payment_intent_id!)
  if (pi.status === 'canceled') {
    await records.updateTallyTerminalPayments({ id, hold_released: true })
    return
  }
  if (pi.status !== 'succeeded') return
  if (!row.payment_session_id) throw new Error('missing payment session')
  const [payment] = await container.resolve(Modules.PAYMENT).listPayments({ payment_session_id: row.payment_session_id },
    { select: ['id', 'raw_amount', 'currency_code', 'captured_at'] })
  if (!payment) throw new Error(`no payment for session ${row.payment_session_id}`)
  const raw = payment.raw_amount as unknown as { value: string }
  const medusaMinor = medusaSumMinor(currencyDecimals(payment.currency_code), [raw.value])
  if (pi.amount_received !== Number(row.amount_minor) || pi.amount_received !== medusaMinor) {
    container.resolve(ContainerRegistrationKeys.LOGGER).warn(`tally terminal sweep: ${row.client_payment_id} (${pi.id}): received ${pi.amount_received}, expected ${row.amount_minor} on the leg and ${medusaMinor} in Medusa. A person must check this payment.`)
    return
  }
  if (!payment.captured_at) await capturePaymentWorkflow(container).run({ input: { payment_id: payment.id } })
  await records.updateTallyTerminalPayments({ id, capture_state: 'captured' })
}

/**
 * One sweep: captures recorded legs not yet captured, under their leg lock (captureTerminalLegs re-reads the row),
 * reads recently failed legs again until their hold is released (checkFailedLeg), and cancels stale pending and
 * authorized legs through the cancel route's own path, which takes the lock, re-reads and refuses a recorded row. A busy leg is skipped until the next sweep; one row's failure never stops the others.
 */
export async function sweepTerminalLegs(container: MedusaContainer, now = new Date()): Promise<void> {
  if (!container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE).getPluginOptions().terminal) return
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const failed = { state: 'recorded' as const, capture_state: 'failed' as const, created_at: { $gt: new Date(now.getTime() - FAILED_WINDOW_MS) } }
  const rows = await container.resolve<TallyTerminalModuleService>(TALLY_TERMINAL_MODULE).listTallyTerminalPayments(
    { $or: [{ state: 'recorded', capture_state: ['none', 'uncertain'] }, { state: ['pending', 'authorized'] },
      { ...failed, hold_released: false }, { ...failed, hold_released: null }] }, { take: null })
  for (const row of rows) {
    const action = sweepAction(row, now)
    if (!action) continue
    try {
      if (action === 'check') {
        await withTerminalLegLocks(container, [row.client_payment_id], () => checkFailedLeg(container, row.id, now))
        continue
      }
      if (action === 'capture') {
        const warnings = await withTerminalLegLocks(container, [row.client_payment_id],
          () => captureTerminalLegs(container, row.order_id!, [row.id]))
        for (const warning of warnings) logger.warn(`tally terminal sweep: ${row.client_payment_id}: ${warning.code}`)
        continue
      }
      // cancelLeg addresses a leg by its PaymentIntent: a row without one has none on record (a collect retry resumes it).
      if (!row.payment_intent_id) continue
      const answer = await cancelLeg(container, { clientPaymentId: row.client_payment_id, paymentIntentId: row.payment_intent_id })
      if (!answer.ok) logger.info(`tally terminal sweep: cancel of ${row.client_payment_id} skipped: ${answer.code}`)
    } catch (error) {
      // Stripe's messages name reader paths, so only its code reaches the log.
      const reason = error instanceof TerminalLegBusyError ? 'the leg is busy'
        : error instanceof StripeTerminalError ? `Stripe refused (${error.code})`
          : error instanceof StripeUnavailableError ? 'Stripe did not answer' : (error as Error).message
      logger.warn(`tally terminal sweep: ${action} of ${row.client_payment_id} skipped: ${reason}`)
    }
  }
  try { await reconcileTerminalRefunds(container, now) }
  catch { logger.warn('tally terminal sweep: refund reconciliation failed') }
}
