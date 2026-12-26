import type { EntityManager } from '@medusajs/framework/mikro-orm/postgresql'
import type { Context, InferTypeOf } from '@medusajs/framework/types'
import type { CommandResult } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { randomUUID } from 'node:crypto'
import {
  InjectManager,
  MedusaContext,
  MedusaError,
  MedusaService,
} from '@medusajs/framework/utils'
import { TallyCommand } from './models/tally-command'
import { TallyRefund } from './models/tally-refund'
import { parseCommandResult } from './command-result'
import type { StockTopUp } from '../../workflows/tally-order-create/stock'
import type { TallyPluginOptions } from '../../workflows/tally-order-create'

export type TallyCommandRecord = InferTypeOf<typeof TallyCommand>

/** A claim left in_progress this long is presumed abandoned (worker crash);
 *  the same command may then be claimed again. An order.create runs in
 *  seconds; two minutes keeps a retrying register waiting briefly while
 *  staying far above a slow run. See docs/adr/0001-command-ledger-lease.md. */
export const CLAIM_LEASE_SECONDS = 120

export default class TallyLedgerModuleService extends MedusaService({ TallyCommand, TallyRefund }) {
  private readonly options: TallyPluginOptions

  constructor(container: Record<string, unknown>, options: TallyPluginOptions = {}) {
    super(...arguments)
    this.options = options
  }

  getPluginOptions(): TallyPluginOptions {
    return this.options
  }

  @InjectManager()
  async assertClaim(
    id: string,
    claimToken: string,
    @MedusaContext() sharedContext: Context = {}
  ): Promise<void> {
    const rows = await (sharedContext.manager as EntityManager).execute(
      `select "id" from "tally_command" where "id" = ? and "status" = 'in_progress' and "claim_token" = ?`,
      [id, claimToken]
    )
    if (rows.length === 0) throw new MedusaError(MedusaError.Types.CONFLICT, 'claim lost')
  }

  @InjectManager()
  async claim(
    input: { id: string; type: string; fingerprint: string },
    @MedusaContext() sharedContext: Context = {}
  ): Promise<
    | { claimed: true; claimToken: string; command: TallyCommandRecord }
    | { claimed: false; command: TallyCommandRecord }
  > {
    const claimToken = randomUUID()
    const inserted = await (sharedContext.manager as EntityManager).execute(
      `insert into "tally_command" ("id", "type", "fingerprint", "claim_token") values (?, ?, ?, ?)
       on conflict ("id") do update set "claim_token" = excluded."claim_token", "updated_at" = now()
         where "tally_command"."status" = 'in_progress'
           and "tally_command"."fingerprint" = excluded."fingerprint"
           and "tally_command"."updated_at" < now() - make_interval(secs => ?)
       returning "id"`,
      [input.id, input.type, input.fingerprint, claimToken, CLAIM_LEASE_SECONDS]
    )
    let command: TallyCommandRecord
    try {
      command = await this.retrieveTallyCommand(input.id, {}, sharedContext)
    } catch (error) {
      if (error instanceof MedusaError && error.type === MedusaError.Types.NOT_FOUND) {
        throw new MedusaError(MedusaError.Types.CONFLICT, `Tally command ${input.id} was released; retry the claim`)
      }
      throw error
    }
    if (command.result !== null) command.result = { ...parseCommandResult(command.result) }
    return inserted.length > 0 ? { claimed: true, claimToken, command } : { claimed: false, command }
  }

  @InjectManager()
  async complete(
    id: string,
    claimToken: string,
    result: CommandResult,
    @MedusaContext() sharedContext: Context = {}
  ): Promise<TallyCommandRecord> {
    const parsed = parseCommandResult(result)
    if (parsed.id !== id || parsed.status === 'duplicate') {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, parsed.id !== id ? 'Invalid result.id' : 'Invalid result.status')
    }
    const updated = await (sharedContext.manager as EntityManager).execute(
      `update "tally_command" set "status" = ?, "result" = ?::jsonb, "updated_at" = now()
       where "id" = ? and "status" = 'in_progress' and "claim_token" = ?
       returning "id"`,
      [parsed.status, JSON.stringify(parsed), id, claimToken]
    )
    const command = await this.retrieveTallyCommand(id, {}, sharedContext)
    if (updated.length === 0) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        `Tally command ${id} is already finished or its claim was lost`
      )
    }
    command.result = { ...parseCommandResult(command.result) }
    return command
  }

  @InjectManager()
  async recordStockTopUps(
    id: string, claimToken: string, applied: StockTopUp[], pending: StockTopUp[] | null,
    @MedusaContext() sharedContext: Context = {}
  ): Promise<boolean> {
    const rows = await (sharedContext.manager as EntityManager).execute(
      `update "tally_command" set "stock_topups_applied" = ?::jsonb, "stock_topups_pending" = ?::jsonb, "updated_at" = now()
       where "id" = ? and "status" = 'in_progress' and "claim_token" = ? returning "id"`,
      [applied.length ? JSON.stringify(applied) : null, pending?.length ? JSON.stringify(pending) : null, id, claimToken]
    )
    return rows.length > 0
  }

  @InjectManager()
  async restoreStockTopUps(
    id: string, applied: StockTopUp[], pending: StockTopUp[] | null,
    @MedusaContext() sharedContext: Context = {}
  ): Promise<void> {
    await (sharedContext.manager as EntityManager).execute(
      `update "tally_command" set "stock_topups_applied" = ?::jsonb, "stock_topups_pending" = ?::jsonb, "updated_at" = now()
       where "id" = ? and "status" = 'in_progress'`,
      [applied.length ? JSON.stringify(applied) : null, pending?.length ? JSON.stringify(pending) : null, id]
    )
  }

  /** Parks the command for an admin: claim() only reclaims in_progress rows, so the recipe never runs on it again.
   *  An order.refund names its refund and the step that failed (ADR 0026 decision 2). */
  @InjectManager()
  async markNeedsAdmin(
    id: string, claimToken: string,
    reason: { orderId: string; clientOrderId: string; detail: string }
      | { orderId: string; clientRefundId: string; refundId: string; step: string; message: string; reason?: 'refund_unrecorded' | 'session_closed' | 'park_unrecorded' | 'money_unconfirmed' | 'payment_provider' },
    @MedusaContext() sharedContext: Context = {}
  ): Promise<boolean> {
    const rows = await (sharedContext.manager as EntityManager).execute(
      `update "tally_command" set "status" = 'needs_admin', "needs_admin_reason" = ?::jsonb, "updated_at" = now()
       where "id" = ? and "status" = 'in_progress' and "claim_token" = ? returning "id"`,
      [JSON.stringify(reason), id, claimToken]
    )
    return rows.length > 0
  }

  /** By command id, for the order.refund run that holds the order's lock (#543 window 2): a lease takeover cannot stop it. */
  @InjectManager()
  async completeByCommand(id: string, result: CommandResult, @MedusaContext() sharedContext: Context = {}): Promise<boolean> {
    const parsed = parseCommandResult(result)
    return (await (sharedContext.manager as EntityManager).execute(`update "tally_command" set "status" = ?, "result" = ?::jsonb,
      "updated_at" = now() where "id" = ? and "status" = 'in_progress' returning "id"`, [parsed.status, JSON.stringify(parsed), id])).length > 0
  }

  @InjectManager()
  async markNeedsAdminByCommand(id: string, reason: Record<string, unknown>, @MedusaContext() sharedContext: Context = {}): Promise<boolean> {
    return (await (sharedContext.manager as EntityManager).execute(`update "tally_command" set "status" = 'needs_admin',
      "needs_admin_reason" = ?::jsonb, "updated_at" = now() where "id" = ? and "status" = 'in_progress' returning "id"`, [JSON.stringify(reason), id])).length > 0
  }

  @InjectManager()
  async retrieveCommandState(
    id: string,
    @MedusaContext() sharedContext: Context = {}
  ): Promise<{ status: TallyCommandRecord['status']; result: CommandResult | null; stale: boolean } | null> {
    const [row] = await (sharedContext.manager as EntityManager).execute(
      `select "status", "result", "status" = 'in_progress' and "updated_at" < now() - make_interval(secs => ?) as "stale"
       from "tally_command" where "id" = ?`,
      [CLAIM_LEASE_SECONDS, id]
    )
    return row ? { status: row.status, result: row.result === null ? null : parseCommandResult(row.result), stale: row.stale } : null
  }

  @InjectManager()
  async takeOverStaleClaim(
    id: string,
    @MedusaContext() sharedContext: Context = {}
  ): Promise<string | null> {
    const claimToken = randomUUID()
    const rows = await (sharedContext.manager as EntityManager).execute(
      `update "tally_command" set "claim_token" = ?, "updated_at" = now()
       where "id" = ? and "status" = 'in_progress'
         and "updated_at" < now() - make_interval(secs => ?) returning "id"`,
      [claimToken, id, CLAIM_LEASE_SECONDS]
    )
    return rows.length > 0 ? claimToken : null
  }

  @InjectManager()
  async markSuperseded(
    id: string, claimToken: string, supersededBy: string,
    @MedusaContext() sharedContext: Context = {}
  ): Promise<boolean> {
    const rows = await (sharedContext.manager as EntityManager).execute(
      `update "tally_command" set "status" = 'superseded', "superseded_by" = ?, "updated_at" = now()
       where "id" = ? and "status" = 'in_progress' and "claim_token" = ? returning "id"`,
      [supersededBy, id, claimToken]
    )
    return rows.length > 0
  }

  @InjectManager()
  async expireClaim(id: string, claimToken: string, @MedusaContext() sharedContext: Context = {}): Promise<void> {
    await (sharedContext.manager as EntityManager).execute(
      `update "tally_command" set "updated_at" = now() - make_interval(secs => ?)
       where "id" = ? and "status" = 'in_progress' and "claim_token" = ?`,
      [CLAIM_LEASE_SECONDS + 1, id, claimToken]
    )
  }

  @InjectManager()
  async release(
    id: string,
    claimToken: string,
    @MedusaContext() sharedContext: Context = {}
  ): Promise<void> {
    await (sharedContext.manager as EntityManager).execute(
      `delete from "tally_command" where "id" = ? and "status" = 'in_progress' and "claim_token" = ? and "stock_topups_applied" is null`,
      [id, claimToken]
    )
    // ADR 0003 amendment: keep applied top-ups for an immediate retry to carry forward.
    await (sharedContext.manager as EntityManager).execute(
      `update "tally_command" set "updated_at" = to_timestamp(0)
       where "id" = ? and "status" = 'in_progress' and "claim_token" = ? and "stock_topups_applied" is not null`,
      [id, claimToken]
    )
  }
}
