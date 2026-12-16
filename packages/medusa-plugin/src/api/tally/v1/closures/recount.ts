import type { StoredClosure, StoredClosureCorrection } from '../../../../modules/tally-register/types'
import { toClosureHistoryRow } from '../closure-history'

export const CLOSURE_NOT_FOUND = { code: 'not_found', message: 'This closure is not known to the store.' }

// The longest replay key a till may send.
export const CORRECTION_ID_MAX = 64
// The longest recount reason, after trimming.
export const RECOUNT_REASON_MAX = 500

export type RecountBody = {
  correctionId: string; counted: Record<string, number>; reason: string
  approval?: { username: string; password: string }
}
type Tenders = Record<string, number>

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)

/** The close-time basis: the server's expected figures when stored, else the till's. Never the old count. */
export function recountBasis(closure: { expected?: Tenders | null; till_expected: Tenders }): Tenders {
  return closure.expected ?? closure.till_expected
}

export function recountVariance(counted: Tenders, closure: { expected?: Tenders | null; till_expected: Tenders }): Tenders {
  const basis = recountBasis(closure)
  return Object.fromEntries(Object.keys(counted).map(tender => [tender, counted[tender] - (basis[tender] ?? 0)]))
}

/** Error messages name fields, never values: the body carries an approver's password. */
export function parseRecountBody(body: unknown, basisTenders: string[]):
  { ok: true; body: RecountBody } | { ok: false; message: string } {
  const { correctionId, counted, reason, approval } = (isPlain(body) ? body : {}) as Record<string, unknown>
  const errors: string[] = []
  const check = (valid: boolean, field: string, what: string) => {
    if (!valid) errors.push(`${field}: expected ${what}`)
  }
  check(typeof correctionId === 'string' && correctionId.length > 0 && correctionId.length <= CORRECTION_ID_MAX,
    'correctionId', `a non-empty string of at most ${CORRECTION_ID_MAX} characters`)
  if (!isPlain(counted)) check(false, 'counted', 'an object')
  else {
    const keys = Object.keys(counted)
    check(keys.length === basisTenders.length && keys.every(key => basisTenders.includes(key)),
      'counted', `exactly the closure's tenders (${basisTenders.join(', ')})`)
    for (const tender of basisTenders) if (Object.prototype.hasOwnProperty.call(counted, tender))
      check(Number.isSafeInteger(counted[tender]) && (counted[tender] as number) >= 0, `counted.${tender}`, 'a safe integer >= 0')
  }
  const trimmed = typeof reason === 'string' ? reason.trim() : ''
  check(trimmed.length > 0 && trimmed.length <= RECOUNT_REASON_MAX, 'reason',
    `a non-empty string of at most ${RECOUNT_REASON_MAX} characters`)
  if (approval !== undefined) {
    const { username, password } = (isPlain(approval) ? approval : {}) as Record<string, unknown>
    check(typeof username === 'string' && username.length > 0, 'approval.username', 'a non-empty string')
    check(typeof password === 'string' && password.length > 0, 'approval.password', 'a non-empty string')
  }
  if (errors.length) return { ok: false, message: errors.join('; ') }
  return { ok: true, body: { correctionId: correctionId as string, counted: { ...(counted as Tenders) }, reason: trimmed,
    ...(approval === undefined ? {} : { approval: approval as RecountBody['approval'] }) } }
}

/** A stored correction replays a request when its counted and reason are the same. */
export function sameRecount(stored: Pick<StoredClosureCorrection, 'figures' | 'reason'>, input: { counted: Tenders; reason: string }): boolean {
  const prior = stored.figures.counted
  const keys = Object.keys(input.counted)
  return stored.reason === input.reason && Object.keys(prior).length === keys.length
    && keys.every(key => prior[key] === input.counted[key])
}

/** The GET /tally/v1/closures/:id shape, which the connector maps onto TU's StoreClosure. */
export function toClosureDetail(stored: StoredClosure & { corrections: StoredClosureCorrection[] }) {
  return {
    ...toClosureHistoryRow(stored),
    ...(stored.expected == null ? {} : { expected: stored.expected }),
    ...(stored.variance == null ? {} : { variance: stored.variance }),
    corrections: stored.corrections.map(c => ({
      id: c.sequence, correctionId: c.correction_id, type: c.type, createdAt: new Date(c.created_at).toISOString(),
      actor: { id: c.actor_id, name: c.actor_name },
      approver: c.approver_id === null ? null : { id: c.approver_id, name: c.approver_name ?? c.approver_id },
      reason: c.reason, figures: { counted: c.figures.counted, variance: c.figures.variance,
        ...Object.fromEntries(Object.entries(c.figures).filter(([key]) => ['expected_delta', 'sales_delta', 'refunds_delta', 'cash_delta'].includes(key))) },
    })),
    correctionsCount: stored.corrections.length,
  }
}
