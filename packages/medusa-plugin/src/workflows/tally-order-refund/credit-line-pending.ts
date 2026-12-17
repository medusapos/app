import type { Knex } from '@medusajs/framework/mikro-orm/knex'

export async function pendingCreditLineOn(db: Knex, orderId: string) {
  const refund = await db('refund as r').join('order_transaction as t', 't.reference_id', 'r.id')
    .where({ 't.order_id': orderId, 't.reference': 'refund' }).whereNull('t.deleted_at').whereNull('r.deleted_at')
    .whereRaw("r.metadata->'tally_credit_line'->>'status' = 'pending'").first('r.metadata')
  return refund?.metadata
}
