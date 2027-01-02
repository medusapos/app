import type { Knex } from '@medusajs/framework/mikro-orm/knex'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { currencyDecimals, minorToMajor } from '../tally-order-create/money'
import { orderPendingDifference } from './credit-line-trace'
import { COUNTED_REFUND_STATUSES, loadRefundOrder, rowPlan, type RefundOrder, type RefundRow } from './execute'
import { plainReturn } from './money-not-sent'
import { openAfterRefunds } from './store-credit'
import { cancelUnreceivedReturn, ownReturnFacts, receiptsSql, requestedReturnUnits, unitsBack } from './workflow'

// Node and database clocks can differ when a return is confirmed near the start of the refund.
const CLOCK_SKEW_MINUTES = 5

/** An order edit or a cancelled fulfilment (medusapos/app#1987): it holds no countable units, so it always asks a manager. */
const uncounted = (r: { status: string }) => r.status === 'edit' || r.status === 'fulfillment'

const CAME_BACK = ', only for the units that came back and any shipping or adjustment in it' // Some units may be back and some not (#2211).
/** What to do about units that never came back, or the `rest`. `end` takes only a plain refund that Medusa Admin already paid. */
export const settleInAdmin = (row: RefundRow, commandId: string, check = '', rest = false) => plainReturn(row as RefundRow & Parameters<typeof plainReturn>[0])
  ? `${check}settle ${rest ? 'the rest in Medusa Admin' : `this refund in Medusa Admin${CAME_BACK}`}, then run tally-ledger-resolve ${commandId} end <who> <reason>.`
  : `leave this refund parked${check && `, ${check.trimEnd()}`} and settle ${rest ? 'the rest in Medusa Admin' : `it in Medusa Admin${CAME_BACK}`}.`
// Advice also counts this refund's units on a deleted tagged return that end would ignore (#2239).
const mayEnd = async (db: Knex, row: RefundRow) => !row.received_at && !moneyStarted(row) &&
  !(await ownReturnFacts(db, row)).some(r => r.back > 0 || (r.live && r.hasReceipts))
export const advisedRow = async (db: Knex, row: RefundRow) => await mayEnd(db, row) ? row : { ...row, lines: [] }
export const CHECK_PAID = 'check that the customer was not already paid, '
export const moneyStarted = (row: RefundRow) => row.money_started_at || row.medusa_refund_id || row.medusa_refunds.some(part => part.startedAt || part.refundId)
/** `restIncludes` follows the advice to settle "the rest", `REQUESTED_ONLY` one that looks for a return holding the goods: once per message. */
export const restIncludes = (row: RefundRow) => moneyStarted(row) ? '' : " The rest includes this refund's amount for the units that came back and any shipping or adjustment in it. Take off any money or store credit already given back for it. If other goods were given instead of those units, or a fee or delivery charge was added to the order, take off what they cost too, less any extra money the customer paid for them. If nothing is left, pay nothing."
export const REQUESTED_ONLY = 'A return that is only requested puts its units into stock when it is received.'
export const ownReturns = (ids: string[]) => ids.length ? ` (${ids.join(' and ')})` : ''

type Receipt = { units: number; at: string | null }
const unitsOf = (receipts: Receipt[]) => Math.max(0, receipts.reduce((sum, receipt) => sum + receipt.units, 0))

/**
 * What is left of a line's receipts (oldest first) once each refund took its units, one refund after the other: first from
 * receipts between its start and its recording, then from any other. A unit given to one refund is not given to the next.
 * The recording is written after its goods were seen, so only the start needs the clock margin.
 */
function receiptsLeft(receipts: Receipt[], refunds: { units: number; created_at: Date; received_at: Date | null }[]) {
  // A defensive count.
  const left = receipts.map(receipt => ({ ...receipt, units: Math.max(0, receipt.units) })), skew = CLOCK_SKEW_MINUTES * 60_000
  for (const { units, created_at, received_at } of refunds) {
    const inside = ({ at }: Receipt) => !at || (Date.parse(at) >= created_at.getTime() - skew
      && (!received_at || Date.parse(at) <= received_at.getTime()))
    let missing = units
    for (const receipt of [...left.filter(inside), ...left.filter(other => !inside(other))]) {
      const given = Math.min(missing, receipt.units)
      receipt.units -= given
      missing -= given
    }
  }
  return left
}

// A target is resolved even after an "other" note, so the manager can repeat or correct it.
async function refundGoods(db: Knex, row: RefundRow, target: string | null = null, withOther = false) {
  const lineIds = row.lines.map(l => l.orderLineId)
  const { rows: candidates } = await db.raw(`with candidates as (
    select r.id, r.status::text, r.exchange_id, r.claim_id, r.metadata->>'tally_refund_id' as tag, r.deleted_at is not null as deleted, f.since, touch.touched
    from "return" r join (select *, created_at - ? * interval '1 minute' as since from tally_refund) f on f.id = ?
    cross join lateral (select exists (select 1 from order_change c where c.return_id = r.id and c.deleted_at is null and c.status = 'confirmed'
      and c.change_type in ('return_request', 'exchange', 'claim', 'return_receive')
      and (c.confirmed_at is null or c.confirmed_at >= f.since)) as touched) touch
    where r.order_id = f.order_id and r.canceled_at is null and r.status <> 'canceled'
      and (r.deleted_at is null or (r.exchange_id is null and r.claim_id is null))
      and exists (select 1 from order_change c where c.return_id = r.id and c.deleted_at is null
        and c.change_type in ('return_request', 'exchange', 'claim') and c.status = 'confirmed')
      and (?::text = r.id or (r.id is distinct from f.return_id and touch.touched))
    union all
    select c.id, 'edit', null, null, null, false, null, false from order_change c join tally_refund f on f.id = ?
    where c.order_id = f.order_id and c.status = 'confirmed' and c.change_type = 'edit' and c.deleted_at is null
      and (c.confirmed_at is null or c.confirmed_at >= f.created_at - ? * interval '1 minute')
      and exists (select 1 from order_change_action a where a.order_change_id = c.id and a.deleted_at is null
        and a.action = 'ITEM_UPDATE' and a.details->>'reference_id' = any(?::text[])
        and coalesce(a.details#>>'{quantity_diff,value}', a.details->>'quantity_diff')::numeric < 0)
    union all
    select u.id, 'fulfillment', null, null, null, false, null, false from tally_refund f
    join order_fulfillment l on l.order_id = f.order_id and l.deleted_at is null join fulfillment u on u.id = l.fulfillment_id
    where f.id = ? and u.canceled_at >= f.created_at - ? * interval '1 minute'
      -- Without an inventory item Medusa keeps no stock of the line, so the cancellation put nothing back.
      and exists (select 1 from fulfillment_item i where i.fulfillment_id = u.id and i.deleted_at is null
        and i.inventory_item_id is not null and i.line_item_id = any(?::text[])))
    select c.*, o.metadata->'tally_refund_returns' as notes, (select jsonb_object_agg(u.item_id, jsonb_build_object('requested', u.requested, 'receipts', u.receipts))
      from (select i.item_id, sum(i.quantity) requested, ${receiptsSql} receipts from return_item i
        where i.return_id = c.id and (c.deleted or i.deleted_at is null) group by i.return_id, i.item_id) u) as units
    from candidates c join "order" o on o.id = ? where (?::text is null or c.id = ?) order by c.id`,
  [CLOCK_SKEW_MINUTES, row.id, target, row.id, CLOCK_SKEW_MINUTES, lineIds, row.id, CLOCK_SKEW_MINUTES, lineIds, row.order_id, target, target])
  const others = await db('tally_refund as f').join('tally_refund as own', join => join.onVal('own.id', '=', row.id)).whereNot('f.id', row.id)
    .where(q => q.whereIn('f.id', candidates.map(r => r.tag)).orWhereIn('f.return_id', candidates.map(r => r.id)))
    .orderByRaw('f.received_at nulls last, f.id')
    .select('f.id', 'f.command_id', 'f.lines', 'f.return_id', 'f.created_at', 'f.received_at',
      db.raw("f.status = 'applied' and f.updated_at < own.created_at as earlier"))
  return (candidates as { id: string; status: string; exchange_id: string; claim_id: string; tag: string; deleted: boolean; since: Date; touched: boolean
    units: Record<string, { requested: number; receipts: Receipt[] }> | null; notes: { returnId: string; refundId: string; goods: string }[] | null }[]).flatMap(r => {
    const noted = (id: string, goods: string) => r.notes?.some(n => n.returnId === r.id && n.refundId === id && n.goods === goods)
    const tagged = others.find(f => f.id === r.tag), recorded = others.filter(f => f.return_id === r.id)
    const units = row.lines.map(({ orderLineId, quantity }) => {
      const { requested, receipts } = r.units?.[orderLineId] ?? { requested: 0, receipts: [] }
      const total = unitsOf(receipts), all = r.deleted ? total : requested
      const takers = recorded.map(f => ({ ...f, units: f.lines.find(l => l.orderLineId === orderLineId)?.quantity ?? 0 }))
      const taken = takers.reduce((sum, f) => sum + f.units, 0)
      // Units received before this refund began are not its goods, but a manager can still name a return finished by then.
      const oldUnits = (list: Receipt[]) => r.touched || (!r.deleted && requested > total)
        ? unitsOf(list.filter(({ at }) => at && Date.parse(at) < r.since.getTime())) : 0
      // Another refund may have recorded some of the old units: subtract each unit once.
      const old = oldUnits(receipts), gone = taken + Math.min(old, oldUnits(receiptsLeft(receipts, takers)))
      return { orderLineId, quantity, held: Math.max(0, all - old), free: all - gone, received: Math.max(0, total - gone) }
    })
    if ((!target || r.deleted) && !uncounted(r) && !units.some(u => u.held > 0)) return []
    if (!target && ((!withOther && noted(row.id, 'other')) || tagged?.earlier)) return []
    const tillMade = tagged ?? recorded.find(f => !noted(f.id, 'same'))
    const owner = tillMade ?? (!units.some(u => u.free > 0) ? recorded.find(f =>
      units.some(u => u.held > 0 && f.lines.some(l => l.orderLineId === u.orderLineId))) : undefined)
    const short = units.find(u => u.received < u.quantity)
    const hasReceipts = Object.values(r.units ?? {}).some(({ receipts }) => unitsOf(receipts) > 0)
    return [{ ...r, owner, tillMade, partial: !!short && units.some(u => u.free < u.quantity), units, short, hasReceipts }]
  })
}

/** `withOther` keeps the goods a manager already marked `other` for this refund. */
export async function goodsReturned(container: MedusaContainer, order: RefundOrder, row: RefundRow, withOther = false) {
  const outside = await refundGoods(container.resolve(ContainerRegistrationKeys.PG_CONNECTION), row, null, withOther)
  const own = row.return_id ? (await requestedReturnUnits(container, [row.return_id])).get(row.return_id) : undefined
  const noRoom = row.lines.flatMap(({ orderLineId, quantity }) => {
    const line = order.lines.find(candidate => candidate.id === orderLineId)
    const left = line ? line.quantity - line.returnedQuantity + (own?.get(orderLineId) ?? 0) : 0
    return left < quantity ? [{ orderLineId, left: Math.max(0, left) }] : []
  })
  return { outside, noRoom }
}

export async function recordRefundReturn(container: MedusaContainer, commandId: string, returnId: string, goods: 'same' | 'other') {
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  return db.transaction(async trx => {
    const initial = await trx('tally_refund').where({ command_id: commandId }).first('order_id')
    if (!initial) throw new Error(`Command ${commandId} has no parked refund; nothing written`)
    const orderId = initial.order_id
    const { rows: [{ locked }] } = await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [orderId])
    if (!locked) throw new Error(`A refund of order ${orderId} is in progress; try again`)
    const row: RefundRow | undefined = await trx('tally_refund').where({ order_id: orderId, command_id: commandId }).first()
    const command = await trx('tally_command').where({ id: commandId }).first()
    if (row?.status !== 'needs_admin' || command?.type !== 'order.refund' || command.status !== 'needs_admin')
      throw new Error(`Command ${commandId} is not an order.refund parked needs_admin; nothing written`)
    if (row.received_at) throw new Error(`Refund ${row.id}'s goods are already recorded; nothing written`)
    if (!row.lines.length) throw new Error(`Refund ${row.id} has no goods; nothing written`)
    if (moneyStarted(row))
      throw new Error(`Refund ${row.id}'s money has started or been recorded; nothing written`)

    const [r] = await refundGoods(trx, row, returnId)
    if (!r || (goods === 'same' && r.tillMade) || (returnId === row.return_id && !(goods === 'same' && r.tag === row.id && !r.deleted)))
      throw new Error(`Return ${returnId} is not a confirmed Admin return of order ${orderId} that this command can record; nothing written`)
    const resume = `tally-ledger-resolve ${commandId} resume`
    let next = `Run ${resume}, or tally-ledger-resolve ${commandId} receive if the customer was already paid: it records the goods and pays nothing.`
    let warning: string
    if (goods === 'same') {
      if (uncounted(r)) throw new Error(`${r.status === 'edit' ? 'Order edit' : 'Fulfillment'} ${returnId} cannot be recorded as this refund's goods; nothing written`)
      const own = await trx('return').where({ order_id: orderId }).whereNot('id', returnId).where(prior => prior.whereNull('deleted_at').orWhere({ id: row.return_id })).whereNull('canceled_at')
        .whereIn('status', ['open', 'requested', 'received', 'partially_received']).where(builder => builder.where({ id: row.return_id }).orWhereRaw("metadata->>'tally_refund_id' = ?", [row.id]))
      for (const prior of own) {
        const { back, total } = await unitsBack(trx, prior.id, row.lines)
        if (prior.deleted_at && back && back < total) throw new Error(`This refund's own return ${prior.id} was deleted in Medusa after some of its units came back; leave this refund parked and settle the rest in Medusa Admin. Nothing written.`)
        if (back || (!prior.deleted_at && ['received', 'partially_received'].includes(prior.status)))
          throw new Error(`This refund's own return ${prior.id} is ${back === total || prior.status === 'received' ? 'already received;' : 'partly received; receive the rest in Medusa first, then'} run ${resume}. Nothing written.`)
      }
      if (r.exchange_id || r.claim_id) throw new Error(`Return ${returnId} belongs to an exchange or claim; nothing written`)
      const short = r.short
      if (short && !r.deleted && r.status !== 'received') {
        if (r.hasReceipts) {
          const direction = r.units.some(u => u.received > 0) ? `Return ${returnId} has too few received units of ${short.orderLineId}. Receive only those still missing in Medusa.`
            : `Receive return ${returnId} in Medusa first, and receive only those still missing.`
          throw new Error(`${direction} If they did not come back, ${settleInAdmin(await advisedRow(trx, row), commandId, CHECK_PAID)} Nothing written.`)
        }
        throw new Error(`Receive return ${returnId} in Medusa first; nothing written`)
      }
      if (short) throw new Error(`Return ${returnId} has too few received units of ${short.orderLineId}; nothing written. Do not use other for it if some of its units are this refund's goods.${
        r.deleted ? ` If the rest did not come back, ${settleInAdmin(await advisedRow(trx, row), commandId, CHECK_PAID)}` : ''}`)
      for (const prior of own) if (!prior.deleted_at) await cancelUnreceivedReturn(container, prior.id)
      // Node's clock, which also writes Medusa's receipts: receiptsLeft compares the two times.
      await trx('tally_refund').where({ id: row.id }).update({ return_id: returnId, received_at: new Date(), updated_at: trx.fn.now() })
      next = `If the customer is still owed this refund, run ${resume}: it pays. If Medusa already shows this refund's money, run tally-ledger-resolve ${commandId} apply <medusaRefundId>. If the customer was already paid another way, run neither: leave this refund parked; a manager can end it on the till that made it.`
      const { currency_code } = await trx('order').where({ id: orderId }).first('currency_code')
      const decimals = currencyDecimals(currency_code)
      const order = await loadRefundOrder(container, orderId)
      let openMajor = ''
      if (order?.storeCredit) {
        const rows: RefundRow[] = await trx('tally_refund').where({ order_id: orderId }).whereIn('status', COUNTED_REFUND_STATUSES)
        const unpaidMinor = rows.flatMap(entry => rowPlan(entry, order)).reduce((sum, part) => sum + (part.refundId ? 0 : part.totalMinor), 0)
        openMajor = minorToMajor(openAfterRefunds(order, order.storeCredit, rows, unpaidMinor), decimals)
      }
      const owed = Math.max(0, -Number(await orderPendingDifference(trx, orderId)) - Number(openMajor))
      warning = `Before you resume, check that the customer was not already paid another way. Medusa shows ${owed.toFixed(decimals)} owed on this order${openMajor && `, without the ${openMajor} that stays open as store credit`}. Resume pays ${minorToMajor(Number(row.total_minor), decimals)}. Resume stops before paying if Medusa owes less than the returned goods are worth.`
    } else {
      const order = await loadRefundOrder(container, orderId)
      if (!order) throw new Error(`Order ${orderId} of refund ${row.id} is missing`)
      const { noRoom, outside } = await goodsReturned(container, order, row, true)
      if (noRoom.length) throw new Error(`Order line ${noRoom[0].orderLineId} has ${noRoom[0].left} ${noRoom[0].left === 1 ? 'unit' : 'units'} left; this refund's units do not fit; nothing written`)
      if (row.return_id && (await trx('return').where({ id: row.return_id }).first('status'))?.status === 'canceled')
        await trx('tally_refund').where({ id: row.id }).update({ return_id: null, updated_at: trx.fn.now() })
      const count = row.lines.reduce((sum, line) => sum + line.quantity, 0)
      const noted = new Set([...(r.notes ?? []).filter(n => n.refundId === row.id && n.goods === 'other').map(n => n.returnId), returnId])
      const kept = [...noted].flatMap(id => (id === returnId ? r : outside.find(other => other.id === id)) ?? [])
      const about = (ids: typeof kept, text: string) => kept.length > 1
        ? ` For ${ids.map(k => `${k.status === 'edit' ? 'order edit' : k.status === 'fulfillment' ? 'fulfillment' : 'return'} ${k.id}`).join(' and ')}: ${text}`
        : ` ${text[0].toUpperCase()}${text.slice(1)}`
      const more = count === 1 ? 'one more unit' : `${count} more units`
      warning = `Resume will return ${more} and pay for ${count === 1 ? 'it' : 'them'}. Receive will return ${more} too, and pay nothing.`
      for (const fulfillment of new Set(kept.map(k => k.status === 'fulfillment'))) {
        const ids = kept.filter(k => (k.status === 'fulfillment') === fulfillment)
        // With several returns or edits, "a second unit" is also true when one of them holds this refund's own unit.
        const broughtBack = ids.length > 1 ? `${more}, which ${count === 1 ? 'is' : 'are'} in none of them` : count === 1 ? 'a second unit' : `${count} other units`
        warning += about(ids, `use other only when ${fulfillment ? "all of this refund's units are part of another fulfillment that still stands" : `the customer brought back ${broughtBack}`}.`)
      }
      const partial = kept.filter(k => !uncounted(k) && k.partial && !k.owner)
      if (partial.length) {
        const settle = settleInAdmin(await advisedRow(trx, row), commandId, '', true)
        for (const k of partial) warning += about([k], `if some of its units are this refund's goods, run neither resume nor receive: ${settle}`)
        warning += restIncludes(row)
      }
    }

    const note = { refundId: row.id, returnId, goods }
    await trx('order').where({ id: orderId }).whereRaw("not (coalesce(metadata->'tally_refund_returns', '[]'::jsonb) @> ?::jsonb)", [JSON.stringify([note])])
      .update({ metadata: trx.raw(`jsonb_set(coalesce(metadata, '{}'::jsonb), '{tally_refund_returns}',
        coalesce(metadata->'tally_refund_returns', '[]'::jsonb) || ?::jsonb)`, [JSON.stringify([{ ...note, at: new Date().toISOString() }])]) })
    const decision = goods === 'same' ? `Goods recorded from return ${returnId}` : `${r.status === 'edit' ? 'Order edit' : r.status === 'fulfillment' ? 'Fulfillment' : 'Return'} ${returnId} recorded as other goods`
    const report = `${decision} for refund ${row.id}. This command moved no money and no stock. ${next}`
    const reason = command.needs_admin_reason
    if (reason?.reason === 'goods_returned') await trx('tally_command').where({ id: commandId }).update({
      needs_admin_reason: { ...reason, ...(goods === 'same' && { step: 'refund' }), message: goods === 'same' ? report : `${next} ${warning}` }, updated_at: trx.fn.now(),
    })
    return `${report} ${warning}`
  })
}
