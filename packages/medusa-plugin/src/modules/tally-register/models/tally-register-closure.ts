import { model } from '@medusajs/framework/utils'

export const TallyRegisterClosure = model.define('tally_register_closure', {
  id: model.text().primaryKey(),
  session_id: model.text(),
  register_id: model.text(),
  number: model.number(),
  business_day: model.text().nullable(),
  opened_at: model.text(),
  closed_at: model.text(),
  closed_by: model.text().nullable(),
  approved_by: model.text().nullable(),
  approval_id: model.text().nullable(),
  till_expected: model.json(),
  counted: model.json(),
  count_note: model.text().nullable(),
  expected: model.json().nullable(),
  variance: model.json().nullable(),
  // The migration uses bigint for this integer; results use JSON numeric values.
  period_sales_total_minor: model.number(),
  // The migration uses bigint for this integer; results use JSON numeric values.
  period_refunds_total_minor: model.number(),
  // The migration uses bigint for this integer; results use JSON numeric values.
  perpetual_sales_total_minor: model.number(),
  // The migration uses bigint for this integer; results use JSON numeric values.
  perpetual_refunds_total_minor: model.number(),
  // The migration uses bigint for this integer; results use JSON numeric values.
  till_period_refunds_total_minor: model.number().nullable(),
  unsynced_count: model.number(),
  // The migration uses bigint for this integer; results use JSON numeric values.
  unsynced_total_minor: model.number(),
  software_version: model.text(),
  held_payments: model.json().nullable(),
  refund_ids: model.json().nullable(),
  left_out: model.json().nullable(),
  late_payments: model.json().nullable(),
  order_ids: model.json(),
  movement_ids: model.json(),
}).indexes([
  { name: 'IDX_tally_register_closure_deleted_at', on: ['deleted_at'], where: 'deleted_at is null' },
  { name: 'IDX_tally_register_closure_session', on: ['session_id'], unique: true, where: null },
  { name: 'IDX_tally_register_closure_number', on: ['register_id', 'number'], unique: true, where: null },
])
