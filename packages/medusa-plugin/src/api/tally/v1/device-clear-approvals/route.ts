import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { TALLY_REGISTER_MODULE } from '../../../../modules/tally-register'
import type TallyRegisterModuleService from '../../../../modules/tally-register/service'
import { APPROVAL_TTL_MS } from '../../../../modules/tally-register/service'
import { hasTallyPosPermission } from '../../../../policies/manager'
import { checkApprover } from '../approver'
import { deviceClearAttempts } from './attempts'

// The device wipes its own local data, so this approval guards against accidents; it is not a security boundary.
// With RBAC off every admin user counts as a manager.
export async function POST(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const { email, password } = (req.body ?? {}) as Record<string, unknown>
  const errors: string[] = []
  const check = (valid: boolean, field: string, what: string) => {
    if (!valid) errors.push(`${field}: expected ${what}`)
  }
  for (const [field, value] of Object.entries({ email, password }))
    check(typeof value === 'string' && value.length > 0, field, 'a non-empty string')
  if (errors.length) return res.status(400).json({ code: 'invalid_payload', message: errors.join('; ') })

  const attempt = await req.scope.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE).withApprovalBudget(
    req.auth_context.actor_id, email as string, stored => deviceClearAttempts.admit(req.auth_context.actor_id, email as string, stored))
  if (!attempt) return res.status(429).json({ code: 'approval_rate_limited',
    message: 'Too many failed approvals. Try again in a few minutes.' })
  const checked = await attempt.check(() => checkApprover(req.scope, email as string, password as string,
    userId => hasTallyPosPermission(req.scope, userId, 'clear_device')))
  if (!checked.ok && checked.reason === 'mfa') return res.status(401).json({ code: 'approval_mfa_unsupported',
    message: "This manager's login needs a second step, which the POS can't do yet." })
  if (!checked.ok && checked.reason === 'invalid') return res.status(401).json({ code: 'approval_invalid_credentials',
    message: "The manager's email or password is not correct." })
  if (!checked.ok) return res.status(403).json({ code: 'approval_forbidden', message: "This user can't approve clearing this device." })
  const { userId, name: approvedByName } = checked
  return res.status(200).json({ approvedBy: userId, approvedByName,
    expiresAt: new Date(Date.now() + APPROVAL_TTL_MS).toISOString() })
}
