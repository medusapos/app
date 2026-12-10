import type { InferTypeOf } from '@medusajs/framework/types'
import { MedusaService } from '@medusajs/framework/utils'
import { TallyTerminalPayment } from './models/tally-terminal-payment'

export type TallyTerminalPaymentRecord = InferTypeOf<typeof TallyTerminalPayment>

// Callers hold the leg's advisory lock (leg-lock.ts) around every read-then-write of a row.
export default class TallyTerminalModuleService extends MedusaService({ TallyTerminalPayment }) {}
