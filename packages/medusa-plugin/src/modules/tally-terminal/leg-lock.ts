import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'

/**
 * Runs `fn` holding the session-level advisory lock of every card leg in `clientPaymentIds` (ADR 0027 amendment A1).
 * The locks are taken in sorted order on one dedicated connection, so two callers over overlapping legs never deadlock,
 * and released in `finally`. Every terminal route takes its one leg; order.create (PR 2) takes all of an order's legs.
 */
export async function withTerminalLegLocks<T>(
  container: MedusaContainer, clientPaymentIds: string[], fn: () => Promise<T>,
): Promise<T> {
  const ids = [...new Set(clientPaymentIds)].sort()
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const connection = await knex.client.acquireConnection()
  const held: string[] = []
  try {
    for (const id of ids) {
      await connection.query("select pg_advisory_lock(hashtext('tally_terminal'), hashtext($1))", [id])
      held.push(id)
    }
    return await fn()
  } finally {
    try {
      for (const id of held.reverse()) {
        await connection.query("select pg_advisory_unlock(hashtext('tally_terminal'), hashtext($1))", [id])
      }
    } finally {
      await knex.client.releaseConnection(connection)
    }
  }
}
