import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { mayEditOrders } from '../../../../../../policies/manager'
import { LONE_SURROGATE, ORDER_NOTE_MAX } from '../../../../../../workflows/tally-order-create/payload-shape'

type OrderNote = { note: string | null; expectedNote: string | null }
type OrderNoteRow = { status: string; note: unknown }

const isNote = (value: unknown): value is string | null => value === null || typeof value === 'string'
const trimmed = (note: string | null) => note?.trim() || null
/** The stored note as it is; a blank or non-string value reads as no note. */
const storedNote = (row: OrderNoteRow) => typeof row.note === 'string' && row.note.trim() ? row.note : null

const forbidden = (res: MedusaResponse) =>
  res.status(403).json({ code: 'forbidden', message: 'You do not have permission to edit orders.' })
const notFound = (res: MedusaResponse) =>
  res.status(404).json({ code: 'order_not_found', message: 'This order is not known to the store.' })

export async function GET(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  if (!await mayEditOrders(req.scope, req.auth_context?.actor_id)) return forbidden(res)
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const row: OrderNoteRow | undefined = await db('order').where({ id: req.params.id, is_draft_order: false }).whereNull('deleted_at')
    .first('status', db.raw("metadata->'tally_note' as note"))
  return row ? res.json({ orderId: req.params.id, note: storedNote(row) }) : notFound(res)
}

export async function POST(req: AuthenticatedMedusaRequest<OrderNote>, res: MedusaResponse) {
  if (!await mayEditOrders(req.scope, req.auth_context?.actor_id)) return forbidden(res)
  const orderId = req.params.id
  const body: Partial<Record<keyof OrderNote, unknown>> = req.body ?? {}
  const note = isNote(body.note) ? trimmed(body.note) : undefined
  // A lone surrogate is refused as on order.create: Postgres would store another character, so a resend would not match.
  if (note === undefined || !isNote(body.expectedNote)
    || (note && (note.length > ORDER_NOTE_MAX || note.includes('\0') || LONE_SURROGATE.test(note)))) {
    return res.status(400).json({ code: 'invalid',
      message: `Provide note and expectedNote as text or null, with a note of at most ${ORDER_NOTE_MAX} characters.` })
  }
  const expectedNote = trimmed(body.expectedNote)

  // Refunds and adoptions write other metadata keys under this same row lock, so only the one key is written, in SQL.
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const outcome = await db.transaction(async trx => {
    const row: OrderNoteRow | undefined = await trx('order').where({ id: orderId, is_draft_order: false }).whereNull('deleted_at')
      .forUpdate().first('status', trx.raw("metadata->'tally_note' as note"))
    if (!row) return 'not_found'
    if (row.status === 'canceled') return 'canceled'
    const stored = storedNote(row)
    // Before expectedNote: a resend whose first answer was lost finds its own note and succeeds.
    if (stored === note) return 'saved'
    // GET answers the note as stored, which a till may have sent with outer spaces, so both sides are trimmed.
    if (trimmed(stored) !== expectedNote) return { changed: stored }
    await trx('order').where({ id: orderId }).update({
      metadata: note === null
        ? trx.raw("metadata - 'tally_note'")
        : trx.raw("jsonb_set(coalesce(metadata, '{}'::jsonb), '{tally_note}', to_jsonb(?::text))", [note]),
      // The clock after the lock wait: now() is the transaction's start, which can be older than the writer waited for.
      updated_at: trx.raw('clock_timestamp()'),
    })
    return 'saved'
  })
  if (outcome === 'not_found') return notFound(res)
  if (outcome === 'canceled') return res.status(409).json({ code: 'order_canceled', message: 'This order is canceled.' })
  if (outcome !== 'saved') {
    return res.status(409).json({ code: 'note_changed', message: 'The note has changed since it was read.', note: outcome.changed })
  }
  return res.json({ orderId, note })
}
