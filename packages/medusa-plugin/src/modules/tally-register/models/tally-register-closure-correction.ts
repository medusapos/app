import { model } from '@medusajs/framework/utils'

// An appended correction to a stored closure (ADR-093); the closure row itself is never changed.
export const TallyRegisterClosureCorrection = model.define('tally_register_closure_correction', {
  id: model.text().primaryKey(),
  closure_id: model.text(),
  // 1, 2, … per closure: TU's Correction.id.
  sequence: model.number(),
  correction_id: model.text(), // the client's replay key
  type: model.text(),
  actor_id: model.text(),
  actor_name: model.text(),
  approver_id: model.text().nullable(),
  approver_name: model.text().nullable(),
  reason: model.text(),
  // { counted, variance }, each tender → integer minor units.
  figures: model.json(),
}).indexes([
  { name: 'IDX_tally_register_closure_correction_deleted_at', on: ['deleted_at'], where: 'deleted_at is null' },
  { name: 'IDX_tally_register_closure_correction_replay', on: ['closure_id', 'correction_id'], unique: true, where: null },
  { name: 'IDX_tally_register_closure_correction_sequence', on: ['closure_id', 'sequence'], unique: true, where: null },
])
