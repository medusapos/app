import type { ExecArgs } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'

// This script runs once after Medusa's migrations to create the plugin's refund-checks index on Medusa's "order" table. Its predicate matches REFUND_CHECK_ORDERS_SQL.
export default async function refundChecksOrdersIndex({ container }: ExecArgs): Promise<void> {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  await knex.raw(`create index if not exists "IDX_order_tally_refund_mismatches" on "order" ("sales_channel_id") where deleted_at is null and jsonb_typeof(metadata->'tally_refund_mismatches') = 'array'`)
}
