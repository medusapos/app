import { model } from '@medusajs/framework/utils'

// One card leg on a Stripe smart reader, keyed by the till's clientPaymentId (ADR 0027 section 2). It is inserted
// before the first Stripe call, so a crash leaves a row a retry can resume. The migration uses bigint for amount_minor.
export const TallyTerminalPayment = model.define('tally_terminal_payment', {
  id: model.id({ prefix: 'tterm' }).primaryKey(),
  client_payment_id: model.text(),
  // The contract carries no register yet; stays null until a later PR sends one.
  register_id: model.text().nullable(),
  payment_collection_id: model.text().nullable(),
  payment_session_id: model.text().nullable(),
  payment_intent_id: model.text().nullable(),
  amount_minor: model.number(),
  currency_code: model.text(),
  reader_id: model.text(),
  state: model.enum(['pending', 'authorized', 'declined', 'cancelled', 'recorded']).default('pending'),
  order_id: model.text().nullable(),
  capture_state: model.enum(['none', 'captured', 'failed', 'uncertain']).default('none'),
  hold_released: model.boolean().nullable(),
  // Set on an uncertain payment that would come on top of the order's full amount: `received` when Stripe has taken the
  // money, `held` when it only holds it. A person decides with the tally-terminal-resolve script.
  needs_person: model.text().nullable(),
  // Set once process_payment_intent was accepted (or may have reached the reader), so a retry knows whether to resend.
  processed_at: model.dateTime().nullable(),
  // set when find saw no PaymentIntent; the leg is closed for good (#1423)
  closed_at: model.dateTime().nullable(),
}).indexes([
  { name: 'IDX_tally_terminal_payment_payment_intent_id', on: ['payment_intent_id'], where: 'deleted_at is null' },
  { name: 'IDX_tally_terminal_payment_client_payment_id', on: ['client_payment_id'], unique: true, where: null },
  { name: 'IDX_tally_terminal_payment_deleted_at', on: ['deleted_at'], where: 'deleted_at is null' },
])
