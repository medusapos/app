import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'

// How long a caller waits for legs another request holds before giving up with TerminalLegBusyError. The driver polls
// every second and retries a retryable refusal, so a short wait is enough and no request parks for long.
export const LEG_LOCK_WAIT_MS = 5000
// The pause between try-lock attempts; the connection goes back to the pool for the pause, so waiting pins nothing.
export const LEG_LOCK_RETRY_MS = 100

/** Another request held one of the legs' locks for longer than LEG_LOCK_WAIT_MS. */
export class TerminalLegBusyError extends Error {
  constructor(readonly clientPaymentIds: string[]) {
    super('Another request is working on this card payment.')
    this.name = 'TerminalLegBusyError'
  }
}

const KEY = "hashtext('tally_terminal'), hashtext($1)"

/**
 * Runs `fn` holding the session-level advisory lock of every card leg in `clientPaymentIds` (ADR 0027 amendment A1).
 * Each attempt takes one pooled connection and try-locks the legs in sorted order, as order.create does
 * (`workflows/tally-order-create/execute.ts`, `pg_try_advisory_lock`). If one is taken it unlocks the rest, releases
 * the connection and tries again after LEG_LOCK_RETRY_MS, until LEG_LOCK_WAIT_MS has passed; then it throws
 * TerminalLegBusyError. Every terminal route takes its one leg; order.create (PR 2) takes all of an order's legs.
 */
export async function withTerminalLegLocks<T>(
  container: MedusaContainer, clientPaymentIds: string[], fn: () => Promise<T>,
): Promise<T> {
  const ids = [...new Set(clientPaymentIds)].sort()
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const deadline = Date.now() + LEG_LOCK_WAIT_MS
  for (;;) {
    const connection = await knex.client.acquireConnection()
    const held: string[] = []
    try {
      for (const id of ids) {
        const { rows: [{ locked }] } = await connection.query(`select pg_try_advisory_lock(${KEY}) as locked`, [id])
        if (!locked) break
        held.push(id)
      }
      if (held.length === ids.length) return await fn()
    } finally {
      await unlockAndRelease(knex, connection, held)
    }
    if (Date.now() >= deadline) throw new TerminalLegBusyError(ids)
    await new Promise(resolve => setTimeout(resolve, LEG_LOCK_RETRY_MS))
  }
}

async function unlockAndRelease(knex: any, connection: any, held: string[]): Promise<void> {
  try {
    for (const id of [...held].reverse()) await connection.query(`select pg_advisory_unlock(${KEY})`, [id])
  } catch (error) {
    // The connection may still hold a lock, so it must not serve another request. knex 3.2.10's pool `validate`
    // refuses a connection carrying `__knex__disposed` (node_modules/knex/lib/client.js:289 and :351), so tarn destroys
    // it instead of handing it out again, and ending the session drops its advisory locks.
    connection.__knex__disposed = error
    throw error
  } finally {
    await knex.client.releaseConnection(connection)
  }
}
