import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, MedusaError } from '@medusajs/framework/utils'
import type { CommandEnvelope, CommandResult } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { TALLY_LEDGER_MODULE } from '../../modules/tally-ledger'
import type TallyLedgerModuleService from '../../modules/tally-ledger/service'
import { parseCommandResult } from '../../modules/tally-ledger/command-result'
import { TALLY_REGISTER_MODULE } from '../../modules/tally-register'
import type TallyRegisterModuleService from '../../modules/tally-register/service'
import type { HeldPayment, RegisterOutcome, RegisterSessionOpenV2Payload, RegisterSessionOpenInput, RegisterSessionTransitionPayload,
  RegisterSessionTransitionInput, RegisterMovementRecordInput, RegisterMovementVoidInput, RegisterClosureSubmitInput,
  RegisterMovementRecordPayload, RegisterMovementVoidPayload, RegisterClosureSubmitV8Payload } from '../../modules/tally-register/types'
import { approvalThresholdMinor } from '../../api/tally/v1/versions'
import type { TallyPluginOptions } from '../tally-order-create/run'
import type { ExecuteOutcome } from '../tally-order-create/execute'
import { commandFingerprint } from '../tally-order-create/fingerprint'
import { envelopeErrors, MAX_PAYLOAD_ERRORS } from '../tally-order-create/payload-shape'
import { clientTimeStageErrors } from '../client-time'
import { registerPayloadErrors } from './payload-shape'
import { holdsEveryOrder, loadSessionFigures, recordedHeldPayments, warnUnlisted } from './figures'

type RegisterResult = CommandResult
const conflictMessages = {
  register_session_already_open: 'This register already has an open session.',
  register_session_closed: 'This register session is closed.',
  register_session_superseded: 'This register session was taken over by another till.',
  register_closure_exists: 'This session already has a closure.',
  register_closure_number_invalid: 'This closure number is not the next register number.',
  register_approval_required: 'A manager approval is needed for this variance.',
  register_approval_invalid: 'This manager approval cannot be used.',
}

/** Read-only replay before the version and shape checks (ADR 0003, 0004): a recorded id answers as recorded. Never claims. */
export async function replayRegisterCommand(container: MedusaContainer, command: CommandEnvelope<unknown>): Promise<ExecuteOutcome | null> {
  const { id } = command
  try {
    const [row] = await container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE).listTallyCommands({ id })
    if (!row) return null
    if (row.fingerprint !== commandFingerprint(command)) return { kind: 'result', result: { id, status: 'rejected', error: {
      code: 'idempotency_mismatch', message: `Command ${id} was already used for a different payload.`,
    } } }
    if (row.status === 'in_progress') return null
    if (row.status === 'needs_admin') return { kind: 'in_progress', id }
    const result = parseCommandResult(row.result)
    return { kind: 'result', result: row.status === 'applied' ? { ...result, status: 'duplicate' } : result }
  } catch (error) {
    return { kind: 'transient', id, message: error.message }
  }
}

export async function executeRegisterCommand(container: MedusaContainer, command: CommandEnvelope<unknown>, upperBound: number,
  options: TallyPluginOptions = {}): Promise<ExecuteOutcome> {
  const { id, payload } = command
  const errors = [...envelopeErrors(command), ...registerPayloadErrors(command.type, payload, command.version)].slice(0, MAX_PAYLOAD_ERRORS)
  if (errors.length) return { kind: 'result', result: { id, status: 'rejected', error: { code: 'invalid_payload', message: errors.join('; ') } } }
  const timeErrors = clientTimeStageErrors(command, upperBound)
  if (timeErrors.length) return { kind: 'result', result: { id, status: 'rejected', error: { code: 'invalid_payload', message: timeErrors.join('; ') } } }
  const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
  try {
    const fingerprint = commandFingerprint(command)
    let claim: Awaited<ReturnType<TallyLedgerModuleService['claim']>>
    try {
      claim = await ledger.claim({ id, type: command.type, fingerprint })
    } catch (error) {
      if (MedusaError.isMedusaError(error) && error.type === MedusaError.Types.CONFLICT) return { kind: 'in_progress', id }
      throw error
    }
    if (!claim.claimed) {
      if (claim.command.fingerprint !== fingerprint) {
        return { kind: 'result', result: { id, status: 'rejected', error: {
          code: 'idempotency_mismatch', message: `Command ${id} was already used for a different payload.`,
        } } }
      }
      if (claim.command.status === 'in_progress' || claim.command.status === 'needs_admin') return { kind: 'in_progress', id }
      const result = parseCommandResult(claim.command.result)
      return { kind: 'result', result: claim.command.status === 'applied' ? { ...result, status: 'duplicate' } : result }
    }
    let completed = false
    try {
      const service = container.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE)
      let outcome: RegisterOutcome
      // The claim check and service transaction aren't atomic, same as order.create; ADR 0001.
      try {
        await ledger.assertClaim(id, claim.claimToken)
      } catch (error) {
        if (MedusaError.isMedusaError(error) && error.type === MedusaError.Types.CONFLICT) return { kind: 'in_progress', id }
        throw error
      }
      switch (command.type as string) {
        case 'register.session.open': outcome = await service.openSession({ ...(payload as RegisterSessionOpenV2Payload),
          deviceId: command.deviceId, contract: command.version } satisfies RegisterSessionOpenInput); break
        case 'register.session.transition': outcome = await service.transition({ ...(payload as RegisterSessionTransitionPayload), contract: command.version } satisfies RegisterSessionTransitionInput); break
        case 'register.movement.record': outcome = await service.recordMovement({ ...(payload as RegisterMovementRecordPayload), contract: command.version } satisfies RegisterMovementRecordInput); break
        case 'register.movement.void': outcome = await service.voidMovement({ ...(payload as RegisterMovementVoidPayload), contract: command.version } satisfies RegisterMovementVoidInput); break
        case 'register.closure.submit': {
          const closing = payload as RegisterClosureSubmitV8Payload
          // ADR 0023 amendment: with every sale synced, the approval gate decides on the server's own expected figures.
          // Desk ruling 2026-11-23: an unsynced claim is false when the server holds every orderIds sale.
          // Loaded once per submit; #544: the same condition decides whether the server's refunds (none applied: 0) replace the till's.
          const loadServerFigures = async () => command.version >= 3
            && (closing.unsyncedCount === 0 || await holdsEveryOrder(container, closing.orderIds))
            ? loadSessionFigures(container, closing.sessionId, closing) : undefined
          let loaded: ReturnType<typeof loadServerFigures> | undefined
          const serverFigures = () => { loaded ??= loadServerFigures(); return loaded }
          const serverExpected = async () => (await serverFigures())?.expected
          const serverRefundsTotalMinor = async () => {
            const figures = await serverFigures()
            return figures ? figures.refundsTotalMinor ?? 0 : undefined
          }
          const recordedHeld = async (held: HeldPayment[]) => (await serverFigures())?.heldPayments ?? recordedHeldPayments(container, held)
          outcome = await service.submitClosure({ ...closing, contract: command.version, commandId: command.id,
            thresholdMinor: approvalThresholdMinor(options), serverExpected, serverRefundsTotalMinor, recordedHeld } satisfies RegisterClosureSubmitInput)
          // A stored closure is returned without requesting figures. Warn about omissions only after a new server decision.
          if (outcome.kind === 'ok' && await loaded) {
            await warnUnlisted(container, closing.sessionId).catch(() => { /* advisory only */ })
          }
          const refunds = outcome.kind === 'ok' ? outcome.register.closure?.refunds : undefined
          if (refunds) container.resolve(ContainerRegistrationKeys.LOGGER).warn(`Closure for session ${closing.sessionId}: the till's `
            + `period refunds ${refunds.tillMinor} differ from the server's ${refunds.serverMinor}; the server's figure is stored.`)
          break
        }
        default: throw new Error('Unknown register command type')
      }
      if (outcome.kind === 'ok') {
        const register = outcome.register
        const figures = await loadSessionFigures(container, register.session?.id ?? (payload as RegisterClosureSubmitV8Payload).sessionId)
        if (figures) {
          if (register.session) Object.assign(register.session, { expected: figures.expected, salesCount: figures.salesCount })
          if (register.closure && register.closure.expected === undefined) Object.assign(register.closure, { expected: figures.expected, variance: figures.variance })
        }
      }
      const result: RegisterResult = outcome.kind === 'ok' ? { id, status: 'applied', register: outcome.register }
        : { id, status: 'rejected', error: outcome.kind === 'conflict'
          ? { code: outcome.code, message: conflictMessages[outcome.code], data: outcome.data }
          : { code: 'invalid_payload', message: outcome.message } }
      // ADR 0004: invalid_payload must be re-evaluated against current state on resend.
      if (outcome.kind === 'invalid') return { kind: 'result', result }
      await ledger.complete(id, claim.claimToken, result)
      completed = true
      return { kind: 'result', result }
    } finally {
      if (!completed) {
        try {
          await ledger.release(id, claim.claimToken)
        } catch (error) {
          container.resolve(ContainerRegistrationKeys.LOGGER).error(`Could not release command ${id}.`, error)
        }
      }
    }
  } catch (error) {
    return { kind: 'transient', id, message: error.message }
  }
}
