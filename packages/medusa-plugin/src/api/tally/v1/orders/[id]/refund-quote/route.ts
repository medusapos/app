import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { sessionTakesMoney } from '../../../../../../modules/tally-register/session-open'
import { mayApproveVariance } from '../../../../../../policies/manager'
import type { RefundPayloadWithRounding } from '../../../../../../workflows/tally-order-refund/cash-rounding'
import { loadRefundOrder, orderRefundRefusal, refundEligibilityAndPrice } from '../../../../../../workflows/tally-order-refund/execute'
import { refundPayloadErrors } from '../../../../../../workflows/tally-order-refund/payload-shape'
import { quoteRefund } from '../../../../../../workflows/tally-order-refund/quote'

/**
 * An advisory quote takes no lock and does not consult the command ledger. The command
 * handles a resent clientRefundId or command id and reprices under its lock.
 */
export async function POST(req: AuthenticatedMedusaRequest<RefundPayloadWithRounding>, res: MedusaResponse) {
  const { body } = req
  const errors = refundPayloadErrors(body, 2)
  if (errors.length) return res.status(400).json({ code: 'invalid_payload', message: errors.slice(0, 10).join('; ') })
  if (body.orderId !== req.params.id) {
    return res.status(400).json({ code: 'invalid_payload', message: 'orderId: expected the order in the path' })
  }

  const actorId = req.auth_context?.actor_id
  if (!await mayApproveVariance(req.scope, actorId)) {
    return res.status(200).json({ ok: false, code: 'forbidden', message: 'Only a manager may refund a sale.' })
  }
  const order = await loadRefundOrder(req.scope, body.orderId)
  if (!order) return res.status(200).json({ ok: false, code: 'not_till_order', message: 'This order was not taken at a till.' })
  const refusal = orderRefundRefusal(order, body)
  if (refusal) return res.status(200).json(refusal)

  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const quote = await knex.transaction(async trx => {
    await trx.raw('set transaction read only')
    const { rows: [session] } = await trx.raw(`select id, register_id, status from tally_register_session where id = coalesce(
      (select id from tally_register_session where id = ?), (select session_id from tally_register_session_alias where id = ?))`,
    [body.sessionId, body.sessionId])
    const takesMoney = await sessionTakesMoney(session, async (sql, params) => (await trx.raw(sql, params)).rows)
    return quoteRefund((total, open) => refundEligibilityAndPrice(req.scope, trx, order, { ...body, totalMinor: total, ...open },
      session, takesMoney, { writeBaselines: false }), body.totalMinor)
  })
  return res.status(200).json({ ...quote, quotedAt: new Date().toISOString() })
}
