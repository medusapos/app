import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { CLAIM_LEASE_SECONDS } from '../../modules/tally-ledger/service'
import { sessionTakesMoney } from '../../modules/tally-register/session-open'
import { isStripeFamilyProvider } from '../../modules/tally-terminal/webhook-guard'
import { SYSTEM_PROVIDER_ID } from '../tally-order-create/resume'
import { loadRefundOrder, resolveOrderRefund } from './execute'
import { medusaSumMinor } from './price'

export async function moveOrderRefund(container: MedusaContainer, commandId: string, sessionId?: string) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const moved = await knex.transaction(async trx => {
    const initial = await trx('tally_refund').where({ command_id: commandId }).first()
    if (!initial) throw new Error(`Command ${commandId} has no parked refund; nothing written`)
    const { rows: [{ locked }] } = await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [initial.order_id])
    if (!locked) throw new Error(`A refund of order ${initial.order_id} is in progress; try again`)
    const { rows: [current] } = await trx.raw(`select id, register_id from tally_register_session where id = coalesce(
      (select id from tally_register_session where id = ?), (select session_id from tally_register_session_alias where id = ?))`,
    [initial.session_id, initial.session_id])
    if (!current) throw new Error(`Session ${initial.session_id} is missing; nothing written`)
    const target = sessionId
      ? (await trx.raw(`select id from tally_register_session where id = coalesce(
        (select id from tally_register_session where id = ?), (select session_id from tally_register_session_alias where id = ?))`,
      [sessionId, sessionId])).rows[0]
      : await trx('tally_register_session').where({ register_id: current.register_id, status: 'open' }).whereNull('deleted_at').first('id')
    const sessions = await trx('tally_register_session').whereIn('id', [current.id, ...(target ? [target.id] : [])])
      .orderBy('id', 'asc').forUpdate()
    const row = await trx('tally_refund').where({ command_id: commandId }).first()
    const command = await trx('tally_command').where({ id: commandId }).first()
    if (command?.type !== 'order.refund' || command.status !== 'needs_admin' || row?.status !== 'needs_admin') {
      throw new Error(`Command ${commandId} is not an order.refund parked needs_admin; nothing written`)
    }
    const recorded = row.medusa_refund_id ?? row.medusa_refunds.find(entry => entry.refundId)?.refundId
    if (recorded) throw new Error(`Refund ${row.id} already records ${recorded}; its money has moved; nothing written`)
    const query = async (sql: string, params: string[]) => (await trx.raw(sql, params)).rows
    if (await sessionTakesMoney(sessions.find(session => session.id === current.id), query)) {
      throw new Error(`Refund ${row.id}'s current session still takes money; use resume; nothing written`)
    }
    if (!target && !sessionId) throw new Error(`Register ${current.register_id} has no open session; nothing written`)
    const next = sessions.find(session => session.id === target?.id)
    if (next?.status !== 'open' || !await sessionTakesMoney(next, query)) {
      throw new Error(`Target session ${sessionId ?? target?.id} has status ${next?.status ?? 'missing'} and cannot take a new refund; nothing written`)
    }
    await trx('tally_refund').where({ id: row.id }).update({ session_id: next.id, updated_at: trx.fn.now() })
    await trx('order').where({ id: row.order_id }).update({ metadata: trx.raw(`jsonb_set(coalesce(metadata, '{}'::jsonb),
      '{tally_refund_moves}', coalesce(metadata->'tally_refund_moves', '[]'::jsonb) || ?::jsonb)`,
    [JSON.stringify([{ refundId: row.id, commandId, fromSessionId: row.session_id, toSessionId: next.id, at: new Date().toISOString() }])]) })
    return { id: row.id, oldSession: row.session_id, newSession: next.id, oldRegister: current.register_id, newRegister: next.register_id }
  })
  container.resolve(ContainerRegistrationKeys.LOGGER).info(`tally refund ${moved.id}: moved from session ${moved.oldSession} to ${moved.newSession}${
    moved.oldRegister !== moved.newRegister ? `; cash leaves register ${moved.newRegister}'s drawer, not the sale's register ${moved.oldRegister}` : ''}`)
  return resolveOrderRefund(container, commandId, 'resume')
}

export async function baselineOrderRefund(container: MedusaContainer, orderId: string, medusaRefundId: string, handMade: boolean, reason: string) {
  if (!reason.trim()) throw new Error('A baseline reason is required; nothing written')
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  return knex.transaction(async trx => {
    const { rows: [{ locked }] } = await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [orderId])
    if (!locked) throw new Error(`A refund of order ${orderId} is in progress; try again`)
    const order = await loadRefundOrder(container, orderId)
    if (!order?.payments.length) throw new Error(`Order ${orderId} is missing or has no payment; nothing written`)
    const ids = order.payments.filter(part => (part.id === order.payment?.id && (part.providerId === SYSTEM_PROVIDER_ID || (!order.tillId && isStripeFamilyProvider(part.providerId)))) || part.terminalClientPaymentId).map(part => part.id)
    const refund = await trx('refund').where({ id: medusaRefundId }).whereIn('payment_id', ids).whereNull('deleted_at').first('payment_id', 'raw_amount')
    if (!refund) throw new Error(`Refund ${medusaRefundId} is not a non-deleted refund of order ${orderId}'s payment; nothing written`)
    const recorded = await trx('tally_refund').whereRaw('medusa_refund_id = ? or medusa_refunds @> ?::jsonb', [medusaRefundId, JSON.stringify([{ refundId: medusaRefundId }])]).first('id')
    if (recorded) throw new Error(`Refund ${medusaRefundId} is till refund ${recorded.id}'s own money; nothing written`)
    const service = container.resolve(Modules.ORDER)
    const { metadata } = await service.retrieveOrder(orderId)
    const baselines = (metadata?.tally_refund_baselines ?? []) as { refundId: string }[]
    if (baselines.some(entry => entry.refundId === medusaRefundId)) throw new Error(`Refund ${medusaRefundId} is already baselined; nothing written`)
    const amount = medusaSumMinor(order.decimals, [refund.raw_amount.value])
    const pending = await trx('tally_refund').where({ order_id: orderId }).whereNull('medusa_refund_id')
      .whereRaw("(medusa_refunds @> ?::jsonb or (medusa_refunds = '[]' and total_minor = ? and ?))", [JSON.stringify([{ paymentId: refund.payment_id, refundId: null, totalMinor: amount }]), amount, refund.payment_id === order.payment?.id])
      .whereIn('status', ['in_progress', 'needs_admin']).first('id', 'command_id')
    if (pending && !handMade) {
      throw new Error(`Refund ${medusaRefundId} may be refund ${pending.id}'s own money (command ${pending.command_id}); use tally-ledger-resolve.js ${pending.command_id} apply ${medusaRefundId} if it is that refund's, or hand-made only if it was made for something else; nothing written`)
    }
    await trx('order').where({ id: orderId }).update({ metadata: trx.raw(`jsonb_set(coalesce(metadata, '{}'::jsonb),
      '{tally_refund_baselines}', coalesce(metadata->'tally_refund_baselines', '[]'::jsonb) || ?::jsonb)`,
    [JSON.stringify([{ refundId: medusaRefundId, amountMinor: amount, at: new Date().toISOString(), reason }])]) })
    return pending?.command_id
  })
}

export async function listParkedRefunds(container: MedusaContainer) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const interrupted = await knex('tally_command as c').innerJoin('tally_refund as r', 'r.command_id', 'c.id')
    .leftJoin('order as o', 'o.id', 'r.order_id').where({ 'c.type': 'order.refund', 'c.status': 'in_progress' })
    .whereRaw('c.updated_at < now() - make_interval(secs => ?)', [CLAIM_LEASE_SECONDS]).orderBy('c.updated_at', 'asc')
    .select('c.id as command_id', 'r.id', 'r.order_id', 'o.display_id', 'c.updated_at')
  const parked = await knex('tally_refund as r').leftJoin('order as o', 'o.id', 'r.order_id')
    .leftJoin('tally_command as c', 'c.id', 'r.command_id').leftJoin('tally_register_session as s', 's.id', 'r.session_id')
    .where('r.status', 'needs_admin').orderBy('r.created_at', 'asc')
    .select('r.id', 'r.command_id', 'r.order_id', 'o.display_id', 'r.session_id', 's.status as session_status',
      'r.total_minor', 'r.cash_rounding_minor', 'o.currency_code', 'r.updated_at', knex.raw(`
        exists(select 1 from tally_register_closure where session_id = s.id) as closure_filed,
        c.needs_admin_reason->>'step' as step, c.needs_admin_reason->>'reason' as reason`))
  const { rows: moved } = await knex.raw(`select m.entry->>'refundId' as id, m.entry->>'commandId' as command_id,
    o.id as order_id, o.display_id, m.entry->>'fromSessionId' as from_session_id,
    m.entry->>'toSessionId' as to_session_id, m.entry->>'at' as at, r.status
    from "order" o cross join lateral jsonb_array_elements(coalesce(o.metadata->'tally_refund_moves', '[]'::jsonb)) as m(entry)
    left join tally_refund r on r.id = m.entry->>'refundId'`)
  const { rows } = await knex.raw(`select o.id as order_id, o.display_id, o.currency_code, m.entry
    from "order" o cross join lateral (
      select distinct on (entry->>'paymentId') entry
      from jsonb_array_elements(coalesce(o.metadata->'tally_refund_mismatches', '[]'::jsonb)) with ordinality as e(entry, ord)
      order by entry->>'paymentId', ord desc
    ) m
    where m.entry->>'kind' is distinct from 'match'`)
  const { rows: pendingCredits } = await knex.raw(`select distinct on (r.id) t.order_id, o.display_id, r.id as refund_id,
    r.metadata->>'stripe_refund_id' as stripe_refund_id, r.metadata->'tally_credit_line'->>'amount' as amount, t.currency_code,
    (select count(*)::int from order_transaction tx
      where tx.reference = 'refund' and tx.reference_id = r.id and tx.deleted_at is null) as transaction_count
    from refund r join order_transaction t on t.reference_id = r.id and t.reference = 'refund' join "order" o on o.id = t.order_id
    where r.deleted_at is null and t.deleted_at is null and r.metadata->'tally_credit_line'->>'status' = 'pending' order by r.id, t.id`)
  return { parked, interrupted, moved, pendingCredits, mismatches: rows.map(({ entry, ...order }) => ({ ...order, ...entry })) }
}
