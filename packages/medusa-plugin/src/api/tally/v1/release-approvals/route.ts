import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { TALLY_REGISTER_MODULE } from '../../../../modules/tally-register'
import type TallyRegisterModuleService from '../../../../modules/tally-register/service'
import { mayApproveVariance } from '../../../../policies/manager'
import { checkApprover } from '../approver'
import { deviceClearAttempts } from '../device-clear-approvals/attempts'

export async function POST(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const { email, password } = (req.body ?? {}) as Record<string, unknown>
  const errors: string[] = []
  for (const [field, value] of Object.entries({ email, password }))
    if (typeof value !== 'string' || value.length === 0) errors.push(`${field}: expected a non-empty string`)
  if (errors.length) return res.status(400).json({ code: 'invalid_payload', message: errors.join('; ') })

  const actorId = req.auth_context.actor_id
  const attempt = await req.scope.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE).withApprovalBudget(
    actorId, email as string, stored => deviceClearAttempts.admit(actorId, email as string, stored))
  if (!attempt) return res.status(429).json({ code: 'approval_rate_limited',
    message: 'Too many failed approvals. Try again in a few minutes.' })
  const checked = await attempt.check(() => checkApprover(req.scope, email as string, password as string,
    userId => mayApproveVariance(req.scope, userId)))
  if (!checked.ok && checked.reason === 'mfa') return res.status(401).json({ code: 'approval_mfa_unsupported',
    message: "This manager's login needs a second step, which the POS can't do yet." })
  if (!checked.ok && checked.reason === 'invalid') return res.status(401).json({ code: 'approval_invalid_credentials',
    message: "The manager's email or password is not correct." })
  if (!checked.ok) return res.status(403).json({ code: 'approval_forbidden', message: "This user can't approve a release." })
  return res.status(200).json({ approvedBy: checked.userId, approvedByName: checked.name })
}
