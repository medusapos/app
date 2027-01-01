import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { Modules } from '@medusajs/framework/utils'
import { TALLY_REGISTER_MODULE } from '../../../../../../modules/tally-register'
import type TallyRegisterModuleService from '../../../../../../modules/tally-register/service'
import { mayApproveVariance } from '../../../../../../policies/manager'
import { checkApprover, userDisplayName } from '../../../approver'
import { deviceClearAttempts } from '../../../device-clear-approvals/attempts'
import { CLOSURE_NOT_FOUND, parseRecountBody, recountBasis, sameRecount, toClosureDetail } from '../../recount'

const CONFLICT = { code: 'invalid', message: 'This correctionId was already used with other figures or another reason.' }

/** Appends a recount to a closure (ADR-093); the closure row is never changed. Replay-safe by correctionId. */
export async function POST(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const service = req.scope.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE)
  const stored = await service.getClosureWithCorrections(req.params.id)
  if (!stored) return res.status(404).json(CLOSURE_NOT_FOUND)
  const parsed = parseRecountBody(req.body, Object.keys(recountBasis(stored)))
  if (!parsed.ok) return res.status(400).json({ code: 'invalid', message: parsed.message })
  const body = parsed.body
  // Replay first, so a retry never spends an approval attempt.
  const prior = stored.corrections.find(c => c.correction_id === body.correctionId)
  if (prior) return sameRecount(prior, body) ? res.json({ closure: toClosureDetail(stored) }) : res.status(409).json(CONFLICT)
  const actorId = req.auth_context.actor_id
  let approver: { userId: string; name: string } | null = null
  if (!await mayApproveVariance(req.scope, actorId)) {
    if (!body.approval) return res.status(409).json({ code: 'approval_required',
      message: 'A manager approval is needed to recount this closure.' })
    const { username, password } = body.approval
    // One budget with register approvals and device clears (desk condition 1).
    const attempt = await service.withApprovalBudget(actorId, username,
      budget => deviceClearAttempts.admit(actorId, username, budget))
    if (!attempt) return res.status(429).json({ code: 'approval_locked',
      message: 'Too many failed approvals. Try again in a few minutes.' })
    const checked = await checkApprover(req.scope, username, password, userId => mayApproveVariance(req.scope, userId))
    if (!checked.ok && checked.reason === 'forbidden') return res.status(403).json({ code: 'approval_forbidden',
      message: "This user can't approve a closure recount." })
    if (!checked.ok) return res.status(401).json({ code: 'approval_invalid',
      message: "The manager's email or password is not correct, or the login needs a second step." })
    attempt.succeed()
    approver = checked
  }
  const actorName = userDisplayName(await req.scope.resolve(Modules.USER).retrieveUser(actorId))
  const outcome = await service.appendRecount({ closureId: stored.id, correctionId: body.correctionId, counted: body.counted,
    afterRecount: body.afterRecount,
    reason: body.reason, actorId, actorName, approverId: approver?.userId ?? null, approverName: approver?.name ?? null })
  if (outcome === 'not_found') return res.status(404).json(CLOSURE_NOT_FOUND)
  if (outcome === 'conflict') return res.status(409).json(CONFLICT)
  if (outcome === 'newer_recount') return res.status(409).json({ code: 'newer_recount',
    message: 'This closure was recounted again in the meantime. Check the newest recount first.' })
  const closure = await service.getClosureWithCorrections(stored.id)
  return closure ? res.json({ closure: toClosureDetail(closure) }) : res.status(404).json(CLOSURE_NOT_FOUND)
}
