import type { PaymentMethodKind } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { MAX_COUNT_NOTE_CODE_POINTS } from '../../modules/tally-register/count-note'
import type { RegisterClosureSubmitPayload, RegisterClosureSubmitV3Payload, RegisterClosureSubmitV4Payload, RegisterClosureSubmitV5Payload, RegisterMovementRecordPayload, RegisterMovementVoidPayload,
  RegisterSessionOpenPayload, RegisterSessionOpenV2Payload, RegisterSessionTransitionPayload } from '../../modules/tally-register/types'
import { MAX_PAYLOAD_ERRORS } from '../tally-order-create/payload-shape'

// Register fields: exactly the payload interfaces in src/modules/tally-register/types.ts; Record<keyof T, true>
// makes tsc refuse a missing or an extra field. The open gains fields in v2; the closure gains approval in v3 and openingFloat in v4.
const fields = <T>(record: Record<keyof T, true>) => Object.keys(record)
const REGISTER_FIELDS = new Map<string, string[]>([
  ['register.session.open', fields<RegisterSessionOpenPayload>({ sessionId: true, registerId: true, storeKey: true,
    businessDay: true, openedAt: true, openedBy: true, expectedFloatMinor: true, countedFloatMinor: true, openingVarianceMinor: true })],
  ['register.session.transition', fields<RegisterSessionTransitionPayload>({ sessionId: true, status: true, at: true,
    counted: true, closedBy: true, approvedBy: true })],
  ['register.movement.record', fields<RegisterMovementRecordPayload>({ movementId: true, sessionId: true, type: true,
    amountMinor: true, reason: true, createdAt: true, createdBy: true })],
  ['register.movement.void', fields<RegisterMovementVoidPayload>({ movementId: true, sessionId: true, voids: true,
    createdAt: true, createdBy: true })],
  ['register.closure.submit', fields<RegisterClosureSubmitPayload>({ closureId: true, sessionId: true, registerId: true,
    number: true, businessDay: true, openedAt: true, closedAt: true, closedBy: true, approvedBy: true, tillExpected: true,
    counted: true, periodSalesTotalMinor: true, periodRefundsTotalMinor: true, perpetualSalesTotalMinor: true,
    perpetualRefundsTotalMinor: true, unsyncedCount: true, unsyncedTotalMinor: true, softwareVersion: true, orderIds: true,
    movementIds: true })],
])
const OPEN_V2_FIELDS = fields<RegisterSessionOpenV2Payload>({ sessionId: true, registerId: true, storeKey: true,
  businessDay: true, openedAt: true, openedBy: true, expectedFloatMinor: true, countedFloatMinor: true,
  openingVarianceMinor: true, deviceName: true, supersedes: true })
const CLOSURE_V3_FIELDS = fields<RegisterClosureSubmitV3Payload>({ closureId: true, sessionId: true, registerId: true,
  number: true, businessDay: true, openedAt: true, closedAt: true, closedBy: true, approvedBy: true, tillExpected: true,
  counted: true, periodSalesTotalMinor: true, periodRefundsTotalMinor: true, perpetualSalesTotalMinor: true,
  perpetualRefundsTotalMinor: true, unsyncedCount: true, unsyncedTotalMinor: true, softwareVersion: true, orderIds: true,
  movementIds: true, approval: true })
const CLOSURE_V4_FIELDS = fields<RegisterClosureSubmitV4Payload>({ closureId: true, sessionId: true, registerId: true,
  number: true, businessDay: true, openedAt: true, closedAt: true, closedBy: true, approvedBy: true, tillExpected: true,
  counted: true, periodSalesTotalMinor: true, periodRefundsTotalMinor: true, perpetualSalesTotalMinor: true,
  perpetualRefundsTotalMinor: true, unsyncedCount: true, unsyncedTotalMinor: true, softwareVersion: true, orderIds: true,
  movementIds: true, approval: true, openingFloat: true })
const CLOSURE_V5_FIELDS = fields<RegisterClosureSubmitV5Payload>({ closureId: true, sessionId: true, registerId: true,
  number: true, businessDay: true, openedAt: true, closedAt: true, closedBy: true, approvedBy: true, tillExpected: true,
  counted: true, periodSalesTotalMinor: true, periodRefundsTotalMinor: true, perpetualSalesTotalMinor: true,
  perpetualRefundsTotalMinor: true, unsyncedCount: true, unsyncedTotalMinor: true, softwareVersion: true, orderIds: true,
  movementIds: true, approval: true, openingFloat: true, countNote: true })
const CLOSURE_V7_FIELDS = [...CLOSURE_V5_FIELDS, 'heldPayments', 'refundIds']
const CLOSURE_V8_FIELDS = [...CLOSURE_V7_FIELDS, 'leftOut', 'latePayments']
// The only keys of the declared maps counted and tillExpected: PaymentMethodKind (@tallyui/core 2.0.0 src/types/commands.ts:68).
const PAYMENT_METHODS = Object.keys({ cash: true, external: true } satisfies Record<PaymentMethodKind, true>)

/** Shape errors before a register command claims a ledger row. Fields undeclared by its type and version are refused. */
export function registerPayloadErrors(type: string, payload: unknown, version = 1): string[] {
  const errors: string[] = []
  const object = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  const check = (valid: boolean, field: string, expected: string) => {
    if (!valid && errors.length < MAX_PAYLOAD_ERRORS) errors.push(`payload.${field}: expected ${expected}`)
  }
  if (!object(payload)) return ['payload: expected an object']
  for (const key of Object.keys(payload)) {
    const known = (type === 'register.session.open' && version >= 2 ? OPEN_V2_FIELDS
      : type === 'register.closure.submit' && version >= 8 ? CLOSURE_V8_FIELDS
      : type === 'register.closure.submit' && version >= 7 ? CLOSURE_V7_FIELDS
      : type === 'register.closure.submit' && version >= 5 ? CLOSURE_V5_FIELDS
      : type === 'register.closure.submit' && version >= 4 ? CLOSURE_V4_FIELDS
      : type === 'register.closure.submit' && version >= 3 ? CLOSURE_V3_FIELDS : REGISTER_FIELDS.get(type))?.includes(key) ?? false
    if (!known && errors.length < MAX_PAYLOAD_ERRORS) errors.push(`payload.${key}: unknown field for ${type} version ${version}`)
  }
  const string = (field: string, optional = false) => {
    const value = payload[field]
    if (optional && value === undefined) return
    check(typeof value === 'string' && (optional || value.length > 0), field, optional ? 'a string' : 'a non-empty string')
    if (typeof value === 'string' && (field.endsWith('Id') || field === 'voids')) check(value.length <= 64, field, 'at most 64 characters')
    if (typeof value === 'string' && ['openedAt', 'at', 'createdAt', 'closedAt'].includes(field)) check(!Number.isNaN(Date.parse(value)), field, 'a valid date')
  }
  const integer = (field: string, min = -Infinity) =>
    check(Number.isSafeInteger(payload[field]) && (payload[field] as number) >= min, field, `a safe integer >= ${min}`)
  const record = (field: string) => {
    const value = payload[field]
    check(object(value), field, 'a record of integers')
    if (object(value)) for (const [key, amount] of Object.entries(value)) {
      check(PAYMENT_METHODS.includes(key), `${field}.${key}`,'a payment method (cash or external)')
      check(Number.isSafeInteger(amount), `${field}.${key}`, 'a safe integer')
    }
  }
  const known = (value: Record<string, unknown>, field: string, keys: string[]) => {
    for (const key of Object.keys(value)) if (!keys.includes(key) && errors.length < MAX_PAYLOAD_ERRORS)
      errors.push(`payload.${field}.${key}: unknown field for ${type} version ${version}`)
  }
  const id = (value: unknown, field: string, seen?: Set<unknown>) => {
    check(typeof value === 'string' && value.length > 0 && value.length <= 64 && !value.includes('\0') && !seen?.has(value),
      field, `a ${seen ? 'unique ' : ''}string of 1 to 64 characters without NUL`)
    seen?.add(value)
  }
  string('sessionId')
  switch (type) {
    case 'register.session.open':
      for (const field of ['registerId', 'openedAt']) string(field)
      for (const field of ['storeKey', 'businessDay', 'openedBy']) string(field, true)
      integer('countedFloatMinor', 0)
      for (const field of ['expectedFloatMinor', 'openingVarianceMinor']) if (payload[field] !== undefined) integer(field)
      if (version >= 2 && payload.deviceName !== undefined) check(typeof payload.deviceName === 'string'
        && payload.deviceName.trim().length >= 1 && payload.deviceName.trim().length <= 64 && !payload.deviceName.includes('\u0000'),
      'deviceName', 'a string of 1 to 64 characters after trim')
      if (version >= 2 && payload.supersedes !== undefined) check(typeof payload.supersedes === 'string'
        && payload.supersedes.length > 0 && payload.supersedes.length <= 64, 'supersedes', 'a non-empty string of at most 64 characters')
      break
    case 'register.session.transition':
      string('at')
      check(['open', 'counting', 'closed'].includes(payload.status as string), 'status', 'open, counting or closed')
      for (const field of ['counted', 'closedBy', 'approvedBy']) if (payload[field] !== undefined) {
        check(payload.status === 'closed', field, 'a closing transition')
        if (field === 'counted') record(field)
        else string(field, true)
      }
      break
    case 'register.movement.record':
    case 'register.movement.void':
      for (const field of ['movementId', 'createdAt']) string(field)
      string('createdBy', true)
      if (type === 'register.movement.void') string('voids')
      else {
        check(typeof payload.reason === 'string' && payload.reason.trim().length > 0 && payload.reason.length <= 500,
          'reason', 'a non-empty string after trim of at most 500 characters')
        check(['paid_in', 'paid_out', 'no_sale'].includes(payload.type as string), 'type', 'paid_in, paid_out or no_sale')
        integer('amountMinor', payload.type === 'no_sale' ? 0 : 1)
        if (payload.type === 'no_sale') check(payload.amountMinor === 0, 'amountMinor', '0 for no_sale')
      }
      break
    case 'register.closure.submit':
      if (version >= 3 && payload.approval !== undefined) check(typeof payload.approval === 'string'
        && payload.approval.length > 0 && payload.approval.length <= 128, 'approval', 'a non-empty string of at most 128 characters')
      for (const field of ['closureId', 'registerId', 'openedAt', 'closedAt', 'softwareVersion']) string(field)
      for (const field of ['businessDay', 'closedBy', 'approvedBy']) string(field, true)
      integer('number', 1)
      for (const field of ['periodSalesTotalMinor', 'periodRefundsTotalMinor', 'perpetualSalesTotalMinor',
        'perpetualRefundsTotalMinor', 'unsyncedCount', 'unsyncedTotalMinor']) integer(field, 0)
      for (const field of ['number', 'unsyncedCount'])
        check((payload[field] as number) <= 2147483647, field, 'at most 2147483647')
      for (const field of ['tillExpected', 'counted']) record(field)
      // Contract 3: the approved variance is built over counted's keys, so it must carry the cash line.
      if (version >= 3 && object(payload.counted)) check(Object.prototype.hasOwnProperty.call(payload.counted, 'cash'),
        'counted.cash', 'a safe integer; a contract 3 closure counts the cash drawer')
      if (version >= 4 && payload.openingFloat !== undefined) {
        const float = payload.openingFloat
        check(object(float), 'openingFloat', 'an object')
        if (object(float)) {
          const { countedMinor, expectedMinor, varianceMinor } = float
          check(Number.isSafeInteger(countedMinor) && (countedMinor as number) >= 0, 'openingFloat.countedMinor', 'a safe integer >= 0')
          if (expectedMinor !== undefined) check(Number.isSafeInteger(expectedMinor) && (expectedMinor as number) >= 0,
            'openingFloat.expectedMinor', 'a safe integer >= 0')
          if (varianceMinor !== undefined) check(Number.isSafeInteger(varianceMinor), 'openingFloat.varianceMinor', 'a safe integer')
        }
      }
      if (version >= 5 && payload.countNote !== undefined) {
        const note = payload.countNote
        check(typeof note === 'string' && note.trim().length > 0 && Array.from(note).length <= MAX_COUNT_NOTE_CODE_POINTS,
          'countNote', 'a non-blank string of at most 1000 code points')
        if (typeof note === 'string') check(!note.includes('\u0000'), 'countNote', 'a string without NUL characters')
      }
      if (version >= 7 && payload.heldPayments !== undefined) {
        check(Array.isArray(payload.heldPayments), 'heldPayments', 'an array')
        const ids = new Set<string>()
        if (Array.isArray(payload.heldPayments)) for (const [index, payment] of payload.heldPayments.entries()) {
          const field = `heldPayments[${index}]`
          check(object(payment), field, 'an object')
          if (!object(payment)) continue
          for (const key of Object.keys(payment)) {
            if (!['clientPaymentId', 'method', 'amountMinor'].includes(key) && errors.length < MAX_PAYLOAD_ERRORS)
              errors.push(`payload.${field}.${key}: unknown field for ${type} version ${version}`)
          }
          const { clientPaymentId, method, amountMinor } = payment
          check(typeof clientPaymentId === 'string' && clientPaymentId.length > 0 && clientPaymentId.length <= 64
            && !clientPaymentId.includes('\0') && !ids.has(clientPaymentId), `${field}.clientPaymentId`,
          'a unique string of 1 to 64 characters without NUL')
          if (typeof clientPaymentId === 'string') ids.add(clientPaymentId)
          check(PAYMENT_METHODS.includes(method as string), `${field}.method`, 'a payment method (cash or external)')
          check(Number.isSafeInteger(amountMinor) && (amountMinor as number) > 0, `${field}.amountMinor`, 'a positive safe integer')
        }
      }
      if (version >= 7 && payload.refundIds !== undefined) {
        check(Array.isArray(payload.refundIds), 'refundIds', 'an array of ids')
        if (Array.isArray(payload.refundIds)) payload.refundIds.forEach((id, index) =>
          check(typeof id === 'string' && id.length > 0 && id.length <= 64 && !id.includes('\0'),
            `refundIds[${index}]`, 'a string of 1 to 64 characters without NUL'))
      }
      if (version >= 8 && payload.leftOut !== undefined) {
        const leftOut = payload.leftOut
        check(object(leftOut), 'leftOut', 'an object')
        if (object(leftOut)) {
          known(leftOut, 'leftOut', ['orderIds', 'paymentIds'])
          for (const key of ['orderIds', 'paymentIds']) {
            const list = leftOut[key], seen = new Set<unknown>()
            check(Array.isArray(list), `leftOut.${key}`, 'an array of ids')
            if (Array.isArray(list)) list.forEach((value, index) => id(value, `leftOut.${key}[${index}]`, seen))
          }
        }
      }
      if (version >= 8 && payload.latePayments !== undefined) {
        check(Array.isArray(payload.latePayments), 'latePayments', 'an array')
        const seen = new Set<unknown>()
        if (Array.isArray(payload.latePayments)) for (const [index, late] of payload.latePayments.entries()) {
          const field = `latePayments[${index}]`
          check(object(late), field, 'an object')
          if (!object(late)) continue
          known(late, field, ['clientOrderId', 'clientPaymentId', 'sessionId', 'state', 'amountMinor', 'saleCount', 'taxRates'])
          id(late.clientOrderId, `${field}.clientOrderId`)
          id(late.clientPaymentId, `${field}.clientPaymentId`, seen)
          id(late.sessionId, `${field}.sessionId`)
          check(late.state === 'captured' || late.state === 'failed', `${field}.state`, 'captured or failed')
          check(Number.isSafeInteger(late.amountMinor), `${field}.amountMinor`, 'a safe integer')
          if (late.saleCount === undefined && late.taxRates === undefined) continue
          check(late.saleCount === 1 || late.saleCount === -1, `${field}.saleCount`, '1 or -1 together with taxRates')
          check(Array.isArray(late.taxRates), `${field}.taxRates`, 'an array together with saleCount')
          if (Array.isArray(late.taxRates)) for (const [n, rate] of late.taxRates.entries()) {
            const path = `${field}.taxRates[${n}]`
            check(object(rate), path, 'an object')
            if (!object(rate)) continue
            known(rate, path, ['ratePpm', 'code', 'netMinor', 'taxMinor'])
            check(Number.isSafeInteger(rate.ratePpm) && (rate.ratePpm as number) >= 0, `${path}.ratePpm`, 'a safe integer >= 0')
            if (rate.code !== undefined) check(typeof rate.code === 'string' && rate.code.length > 0 && !rate.code.includes('\0'),
              `${path}.code`, 'a non-empty string without NUL')
            for (const key of ['netMinor', 'taxMinor']) check(Number.isSafeInteger(rate[key]), `${path}.${key}`, 'a safe integer')
          }
        }
      }
      for (const field of ['orderIds', 'movementIds']) {
        const value = payload[field]
        check(Array.isArray(value), field, 'an array of ids')
        if (Array.isArray(value)) value.forEach((id, index) =>
          check(typeof id === 'string' && id.length > 0 && id.length <= 64, `${field}[${index}]`, 'a non-empty string of at most 64 characters'))
      }
      break
    default:
      if (errors.length < MAX_PAYLOAD_ERRORS) errors.push('type: expected a register command type')
  }
  return errors
}
