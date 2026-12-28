import type { ExecArgs } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { TALLY_TERMINAL_MODULE } from '../modules/tally-terminal'
import { withTerminalLegLocks } from '../modules/tally-terminal/leg-lock'
import type TallyTerminalModuleService from '../modules/tally-terminal/service'
import { captureTerminalLegs, medusaRecord, receivedAsExpected, stripeFailureReason, stripeFor } from '../workflows/tally-order-create/terminal-legs'

// npx medusa exec <built path>/tally-terminal-resolve.js <clientPaymentId> record <your name>   (books the card payment on the order as well; takes the money first when Stripe only holds it)
// npx medusa exec <built path>/tally-terminal-resolve.js <clientPaymentId> end <your name>   (leaves the order as it is; refunds and cancels nothing at Stripe)
// Ends a card payment that would come on top of an order that already has its full amount (`needs_person`, see the plugin README).
export default async function tallyTerminalResolve({ container, args }: ExecArgs) {
  const [id, action, ...words] = args
  const who = words.join(' ').trim()
  if (!id || (action !== 'record' && action !== 'end') || !who) {
    throw new Error('Usage: medusa exec tally-terminal-resolve.js <clientPaymentId> record|end <your name>; nothing changed')
  }
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const records = container.resolve<TallyTerminalModuleService>(TALLY_TERMINAL_MODULE)
  await withTerminalLegLocks(container, [id], async () => {
    const read = async () => (await records.listTallyTerminalPayments({ client_payment_id: id }))[0]
    const row = await read()
    if (!row) throw new Error(`There is no card payment ${id}; nothing changed`)
    if (row.state !== 'recorded' || !row.order_id || row.capture_state !== 'uncertain' || !row.needs_person) {
      throw new Error(`Card payment ${id} is ${row.state}${row.order_id ? ` on order ${row.order_id}` : ' without an order'}, its capture is ${row.capture_state} and it is not waiting for a person; nothing changed`)
    }
    const pi = await stripeFor(container).retrievePaymentIntent(row.payment_intent_id!).catch((error: unknown) => {
      throw new Error(`Card payment ${id} could not be checked: ${stripeFailureReason(error)}; nothing changed`)
    })
    const [payment] = await container.resolve(Modules.PAYMENT).listPayments({ payment_session_id: row.payment_session_id! })
    if (!payment) throw new Error(`Card payment ${id} has no payment in Medusa; nothing changed`)
    if (action === 'record') {
      if ((payment.captured_at || pi.status === 'succeeded') && !receivedAsExpected(container, row, payment, pi)) {
        throw new Error(`Stripe received another amount for card payment ${id} than the order expects; compare both records; nothing changed`)
      }
      await captureTerminalLegs(container, row.order_id, [row.id], true, pi)
    } else {
      const { onTop, booked } = await medusaRecord(container, row.order_id, payment.id)
      if (booked) throw new Error(`Order ${row.order_id} has card payment ${id} already: the store marks it as captured by itself at the next check; nothing changed`)
      if (!onTop) throw new Error(`Order ${row.order_id} has room for card payment ${id} by now: the store records it by itself at the next check; nothing changed`)
      const ended = pi.status === 'succeeded' ? { capture_state: 'captured' as const }
        : pi.status === 'requires_capture' ? { capture_state: 'failed' as const, hold_released: false }
        : pi.status === 'canceled' ? { capture_state: 'failed' as const, hold_released: true } : null
      if (!ended) throw new Error(`Card payment ${id} is ${pi.status} at Stripe, so it can't be ended; nothing changed`)
      await records.updateTallyTerminalPayments({ selector: { id: row.id }, data: { ...ended, needs_person: null } })
    }
    const after = await read()
    if (after.needs_person) {
      throw new Error(`Card payment ${id} has a capture in Medusa that may still be running; nothing changed. Run this again in ten minutes`)
    }
    if (action === 'record' && after.capture_state === 'uncertain') {
      throw new Error(`Card payment ${id} is not recorded yet: the store tries again at its next check. If it waits for a person again after that, run this command again`)
    }
    const hold = after.capture_state !== 'failed' ? '' : after.hold_released ? ', the hold is released' : ', the hold is not released yet'
    logger.info(`tally_terminal_resolve: order ${row.order_id}, card payment ${id} (${row.payment_intent_id}), ${action} by ${who}: ${after.capture_state}${hold}`)
  })
}
