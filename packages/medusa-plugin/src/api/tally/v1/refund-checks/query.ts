// IDX_order_tally_refund_mismatches (src/migration-scripts/refund-checks-orders-index.ts) matches the two literal conditions below. They must change together.
export const REFUND_CHECK_ORDERS_SQL = `
    select id, display_id, currency_code, metadata->'tally_refund_mismatches' as entries
    from "order" where sales_channel_id = ? and deleted_at is null
      and jsonb_typeof(metadata->'tally_refund_mismatches') = 'array'`
