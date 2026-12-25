import type { ExecArgs } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { currencyDecimals, minorToMajor } from '../workflows/tally-order-create/money'
import { baselineOrderRefund, listParkedRefunds } from '../workflows/tally-order-refund/admin'
import { applyStripe } from '../workflows/tally-order-refund/apply-stripe'
import { refundFailed } from '../workflows/tally-order-refund/refund-failed'
import { unbaselineOrderRefund } from '../workflows/tally-order-refund/unbaseline'

type ParkedRefundRow = Awaited<ReturnType<typeof listParkedRefunds>>['parked'][number]

export function parkedRefundLine(row: ParkedRefundRow): string {
  const decimals = currencyDecimals(row.currency_code)
  const total = minorToMajor(Number(row.total_minor), decimals)
  const rounding = Number(row.cash_rounding_minor)
  const cashRounding = Number.isSafeInteger(rounding) && rounding !== 0 ? `, cash rounding ${minorToMajor(rounding, decimals)} ${row.currency_code}` : ''
  return `refund ${row.id}, command ${row.command_id}, order ${row.order_id} (#${row.display_id}), session ${row.session_id} (${row.session_status}, closure filed: ${row.closure_filed}), ${total} ${row.currency_code}${cashRounding}, step ${row.step}, reason ${row.reason}, updated_at ${new Date(row.updated_at).toISOString()}`
}

export default async function tallyRefunds({ container, args }: ExecArgs) {
  const [action, orderId, medusaRefundId, flag] = args
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  if (action === 'list' && args.length === 1) {
    const { parked: rows, interrupted, moved, pendingCredits, mismatches } = await listParkedRefunds(container)
    if (!rows.length) logger.info('no parked refunds')
    for (const row of rows) logger.info(parkedRefundLine(row))
    if (interrupted.length) logger.info('interrupted refunds')
    for (const row of interrupted) {
      logger.info(`command ${row.command_id}, order ${row.order_id} (#${row.display_id}), refund ${row.id}; run tally-ledger-resolve ${row.command_id} resume`)
    }
    logger.info('moved refunds')
    for (const row of moved) {
      logger.info(`refund ${row.id}, command ${row.command_id}, order ${row.order_id} (#${row.display_id}), from session ${row.from_session_id}, to session ${row.to_session_id}, at ${row.at}, status ${row.status}`)
    }
    if (pendingCredits.length) logger.info('pending credit lines')
    for (const row of pendingCredits) {
      const hint = row.transaction_count === 1
        ? `run tally-refunds apply-stripe ${row.stripe_refund_id} again`
        : `${row.transaction_count} live order transactions, needs a manual correction; see the operator docs`
      logger.info(`order ${row.order_id} (#${row.display_id}), Medusa refund ${row.refund_id}, credit line ${row.amount} ${row.currency_code} pending; ${hint}`)
    }
    if (mismatches.length) logger.info('refund mismatches')
    for (const row of mismatches) {
      const decimals = currencyDecimals(row.currency_code)
      const suffix = row.resolved ? `, resolved ${row.resolved} at ${row.resolvedAt}` : ''
      logger.info(`order ${row.order_id} (#${row.display_id}), payment ${row.paymentId}, PaymentIntent ${row.paymentIntentId}, ${row.kind}, Stripe ${minorToMajor(row.stripeMinor, decimals)} ${row.currency_code}, Medusa ${minorToMajor(row.medusaMinor, decimals)} ${row.currency_code}, at ${row.at}${suffix}`)
    }
    return
  }
  if (action === 'refund-failed' && args.length === 2 && orderId && !orderId.startsWith('-')) {
    const undone = await refundFailed(container, orderId)
    const { currency_code } = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('payment').where({ id: undone.paymentId }).first('currency_code')
    const warning = undone.unproven ? `. Stripe's own record of which refund this was is no longer available, so check the Stripe Dashboard for ${undone.unproven.join(', ')}.` : ''
    logger.info(`tally refund failed: order ${undone.orderId}, Medusa refund ${undone.refundId} undone, ${minorToMajor(undone.amountMinor, currencyDecimals(currency_code))} ${currency_code}, ${undone.correctionId === null ? 'no closure correction' : `correction ${undone.correctionId}`}${warning}`)
    return
  }
  if (action === 'apply-stripe' && args.length === 2 && orderId && !orderId.startsWith('-')) {
    const applied = await applyStripe(container, orderId)
    const credit = applied.creditLine ? `, credit line ${applied.creditLine.id} ${minorToMajor(applied.creditLine.amountMinor, currencyDecimals(applied.currencyCode))} ${applied.currencyCode}` : ''
    logger.info(`tally refund applied from Stripe: order ${applied.orderId}, Medusa refund ${applied.refundId}, ${minorToMajor(applied.amountMinor, currencyDecimals(applied.currencyCode))} ${applied.currencyCode}, Stripe refund ${orderId}${credit}`)
    return
  }
  if (action === 'unbaseline') {
    const [, commandId, refundId, who, ...words] = args.map(String)
    if (commandId && refundId && who && words.length && !args.some(arg => String(arg).startsWith('-'))) {
      await unbaselineOrderRefund(container, { commandId, medusaRefundId: refundId, who, reason: words.join(' ') })
      logger.info(`tally-ledger-resolve.js ${commandId} apply ${refundId}`)
      return
    }
  }
  const handMade = flag === 'hand-made'
  const reason = args.slice(handMade ? 4 : 3).join(' ').trim()
  if (action !== 'baseline' || !orderId || !medusaRefundId || !reason || args.slice(1).some(arg => String(arg).startsWith('-'))) {
    throw new Error('Usage: tally-refunds.js list | baseline <orderId> <medusaRefundId> [hand-made] <reason words...> | refund-failed <commandId> | apply-stripe <stripeRefundId> | unbaseline <commandId> <medusaRefundId> <who> <reason words...>; nothing written')
  }
  const pending = await baselineOrderRefund(container, orderId, medusaRefundId, handMade, reason)
  logger.info(`tally refund baseline: order ${orderId}, Medusa refund ${medusaRefundId}`)
  if (pending) logger.info(`tally-refunds.js unbaseline ${pending} ${medusaRefundId} <who> <reason words...>`)
}
