import { createHash, randomBytes } from 'node:crypto'
import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { mayApproveVariance } from '../../../../policies/manager'
import { TALLY_REGISTER_MODULE } from '../../../../modules/tally-register'
import type TallyRegisterModuleService from '../../../../modules/tally-register/service'
import { deviceClearAttempts } from '../device-clear-approvals/attempts'
import { checkApprover } from '../approver'

export async function POST(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const { sessionId, variance, email, password } = (req.body ?? {}) as Record<string, unknown>
  const errors: string[] = []
  const check = (valid: boolean, field: string, what: string) => {
    if (!valid) errors.push(`${field}: expected ${what}`)
  }
  check(typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 64,
    'sessionId', 'a non-empty string of at most 64 characters')
  const plain = typeof variance === 'object' && variance !== null &&
    (Object.getPrototypeOf(variance) === Object.prototype || Object.getPrototypeOf(variance) === null)
  check(plain, 'variance', 'an object')
  if (plain) for (const [key, value] of Object.entries(variance)) {
    check(key === 'cash' || key === 'external', `variance.${key}`, 'a payment method (cash or external)')
    check(Number.isSafeInteger(value), `variance.${key}`, 'a safe integer')
  }
  for (const [field, value] of Object.entries({ email, password }))
    check(typeof value === 'string' && value.length > 0, field, 'a non-empty string')
  if (errors.length) return res.status(400).json({ code: 'invalid_payload', message: errors.join('; ') })

  const service = req.scope.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE)
  const admitted = await service.admitApproval({ sessionId: sessionId as string, variance: variance as Record<string, number>,
    requestedBy: req.auth_context.actor_id, email: email as string,
    otherFailures: () => deviceClearAttempts.counts(req.auth_context.actor_id, email as string) })
  if (admitted.kind === 'refused') {
    const messages = {
      approval_session_unknown: 'This register session is not known to the store.',
      approval_session_closed: 'This register session is already closed.',
      approval_rate_limited: 'Too many failed approvals. Try again in a few minutes.',
    }
    return res.status(admitted.code === 'approval_rate_limited' ? 429 : 409)
      .json({ code: admitted.code, message: messages[admitted.code] })
  }
  const checked = await checkApprover(req.scope, email as string, password as string, userId => mayApproveVariance(req.scope, userId))
  if (!checked.ok && checked.reason === 'mfa') return res.status(401).json({ code: 'approval_mfa_unsupported',
    message: "This manager's login needs a second step, which the POS can't do yet." })
  if (!checked.ok && checked.reason === 'invalid') return res.status(401).json({ code: 'approval_invalid_credentials',
    message: "The manager's email or password is not correct." })
  if (!checked.ok) return res.status(403).json({ code: 'approval_forbidden', message: "This user can't approve register variances." })
  const { userId, name: approvedByName } = checked
  const proof = randomBytes(32).toString('base64url')
  const { expiresAt } = await service.issueApproval(admitted.id, {
    tokenHash: createHash('sha256').update(proof).digest('hex'), approvedBy: userId, approvedByName,
  })
  return res.status(200).json({ approval: proof, approvedBy: userId, approvedByName, expiresAt })
}
