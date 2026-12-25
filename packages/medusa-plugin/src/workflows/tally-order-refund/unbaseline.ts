import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { refundWithinWindowOfStart } from '../../modules/tally-terminal/refund-check'
import { refundIdempotencyKey } from '../../modules/tally-terminal/refund-event'
import { minorToMajor } from '../tally-order-create/money'
import { stripeFor } from '../tally-order-create/terminal-legs'
import { loadRefundOrder, rowPlan, type RefundRow } from './execute'
import { medusaSumMinor } from './price'

// PRE_TILL_REFUND_REASON in execute.ts marks automatic baselines.
const PRE_TILL_REFUND_REASON = 'Admin refund before the first till refund of this order'
type Baseline = { refundId: string; amountMinor: number; at: string; reason: string; stripeRefundId?: string }

export async function unbaselineOrderRefund(container: MedusaContainer, input: {
  commandId: string; medusaRefundId: string; who: string; reason: string; now?: Date
}): Promise<{ orderId: string; refundId: string }> {
  const { commandId, medusaRefundId: refundId, now = new Date() } = input, by = input.who?.trim()
  const refuse = (message: string): never => { throw new Error(`Command ${commandId}, Medusa refund ${refundId}: ${message}; nothing written`) }
  if (!by || by.length > 64 || /[\p{Cc}\u2028\u2029]/u.test(input.who))
    return refuse('Give your name in 1 to 64 characters without control characters or line breaks')
  const removalReason = input.reason?.trim()
  if (!removalReason) return refuse('Give a reason for removing the baseline')

  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  return knex.transaction(async trx => {
    const initial = await trx('tally_refund').where({ command_id: commandId }).first('order_id')
    const notParked = 'This is not a parked order.refund; check the command with tally-refunds list'
    if (!initial) return refuse(notParked)
    const orderId = initial.order_id
    const { rows: [{ locked }] } = await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [orderId])
    if (!locked) return refuse(`Order ${orderId} is busy with another refund; try again`)
    const command = await trx('tally_command').where({ id: commandId }).first('type', 'status')
    const row: (RefundRow & { created_at: Date }) | undefined = await trx('tally_refund').where({ command_id: commandId, order_id: orderId }).first()
    if (command?.type !== 'order.refund' || command.status !== 'needs_admin' || row?.status !== 'needs_admin')
      return refuse(notParked)
    const order = await loadRefundOrder(container, orderId)
    if (!order) return refuse(`Order ${orderId} of refund ${row.id} is missing; check Medusa Admin`)
    const { metadata, currency_code } = await trx('order').where({ id: orderId }).forUpdate().first('metadata', 'currency_code')
    const baselines: Baseline[] = metadata?.tally_refund_baselines ?? []
    const matches = baselines.filter(entry => entry.refundId === refundId)
    if (!matches.length) return refuse(`No baseline on order ${orderId}; check the refund id`)
    if (matches.length > 1) return refuse(`Multiple baselines on order ${orderId}; correct them manually`)
    const [entry] = matches, { stripeRefundId } = entry
    const refund = await trx('refund').where({ id: refundId }).whereNull('deleted_at')
      .whereIn('payment_id', order.payments.map(payment => payment.id)).first('payment_id', 'raw_amount', 'created_at', 'metadata')
    if (!refund) return refuse(`No live refund on order ${orderId}'s payments; check Medusa Admin`)
    const amount = medusaSumMinor(order.decimals, [refund.raw_amount.value])
    const matching = (candidate: RefundRow) => rowPlan(candidate, order).filter(part =>
      part.paymentId === refund.payment_id && part.totalMinor === amount && !part.refundId)
    const [part, ...sameRow] = matching(row)
    if (!part) return refuse(`Refund ${row.id} has no matching unrecorded part on payment ${refund.payment_id}; check the refund id`)
    const recorded = await trx('tally_refund').whereRaw('medusa_refund_id = ? or medusa_refunds @> ?::jsonb',
      [refundId, JSON.stringify([{ refundId }])]).first('id')
    if (recorded) return refuse(`Already recorded by refund ${recorded.id}; check Medusa Admin`)
    if (row.lines.length && !row.received_at)
      return refuse(`Refund ${row.id} has not been received. If Medusa refund ${refundId} paid for it, run tally-ledger-resolve ${commandId} resume to receive the goods and park again without paying, or return <returnId> same if its goods were returned in Medusa Admin. Then run this command again`)
    if (refund.created_at.getTime() < row.created_at.getTime() - 60_000)
      return refuse(`Created more than 60 seconds before refund ${row.id}; check the refund id`)
    if (entry.reason === PRE_TILL_REFUND_REASON)
      return refuse(`Automatic baseline before the first till refund of order ${orderId}; leave it in place`)

    const others: RefundRow[] = await trx('tally_refund').where({ order_id: orderId }).whereIn('status', ['in_progress', 'needs_admin']).whereNot({ id: row.id })
    const rivals = others.filter(candidate => matching(candidate).length)
    if (stripeRefundId !== undefined) {
      if (refund.metadata?.tally_credit_line?.status === 'pending')
        return refuse(`Credit line pending; run tally-refunds apply-stripe ${stripeRefundId} to finish it`)
      const manual = `Stripe refund ${stripeRefundId} needs a manual correction; see the operator docs`
      if (!part.startedAt) return refuse(`Refund ${row.id} has not started; ${manual}`)
      const stripe = await Promise.resolve().then(() => stripeFor(container)).catch(() => null)
      const re = await stripe?.retrieveRefund(stripeRefundId).catch(() => null)
      if (!stripe || !re || re.id !== stripeRefundId || re.status !== 'succeeded' || re.amount !== amount || !Number.isSafeInteger(re.created))
        return refuse(manual)
      if (!refundWithinWindowOfStart(re.created, part.startedAt)) return refuse(`Created outside -60 s/+5 min of refund ${row.id} starting; ${manual}`)
      const key = await refundIdempotencyKey(stripe, re)
      if (!key) return refuse(manual)
      if (!key.startsWith('ref_')) return refuse(`The baseline is right because ${stripeRefundId} is a separate Dashboard refund; leave it in place`)
      const inWindow = (other: typeof part) => other.startedAt && refundWithinWindowOfStart(re.created, other.startedAt)
      const rival = sameRow.some(inWindow) ? row : rivals.find(candidate => matching(candidate).some(inWindow))
      if (rival) return refuse(`Refund ${rival.id} of command ${rival.command_id} could also have sent ${stripeRefundId}; check both refunds manually`)
    }

    const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
    const major = (minor: number) => `${minorToMajor(minor, order.decimals)} ${currency_code}`
    logger.info(`Baseline ${refundId}, ${major(entry.amountMinor)}, at ${entry.at}, reason ${entry.reason}${stripeRefundId ? `, Stripe refund ${stripeRefundId}` : ''}; parked refund ${row.id}, command ${commandId}, ${major(Number(row.total_minor))}, ${part.startedAt ?? 'not started'}`)
    for (const other of rivals) logger.info(`Refund ${other.id}, command ${other.command_id} also has an unrecorded ${major(amount)} on payment ${refund.payment_id}`)
    const removed = { entry, commandId, by, at: now.toISOString(), removalReason }
    await trx('order').where({ id: orderId }).update({ metadata: trx.raw(`jsonb_set(jsonb_set(metadata,
      '{tally_refund_baselines}', (metadata->'tally_refund_baselines') - ?::int),
      '{tally_refund_baselines_removed}', coalesce(metadata->'tally_refund_baselines_removed', '[]'::jsonb) || ?::jsonb)`,
    [baselines.indexOf(entry), JSON.stringify([removed])]) })
    return { orderId, refundId }
  })
}
