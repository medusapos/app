import type { TaxRounding } from '@tallyui/core' with { 'resolution-mode': 'import' }

// The order.create versions this plugin accepts: /info advertises them and processBatch enforces them (one source).
// Version 8 refuses taxAddress and customer addresses (desk ruling R, #781).
// Version 9 adds per-line coupon shares, checked exactly against the till's own split (#781 rungs 9a, 9b);
// an inclusive line's coupon base is recovered from its net till discount.
// Version 10 records each payment's optional platform methodId without changing its tender method.
// Version 11 accepts informational customer addresses without changing the sale's tax address.
// Version 12 records order meta, customer tax IDs and edited catalogue SKUs without changing the sale's figures.
// Version 17 adds payment sessionId. The till uses the highest version and sends 13–16 only to stores
// that advertise their features. This plugin leaves that gap deliberately.
export const SUPPORTED_ORDER_CREATE_VERSIONS: readonly number[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 17]
// ADR 0021: Medusa cannot preserve per-line exemptions and has no tax classes.
export const LINE_TAX = { none: false, classes: false }
// Version 2 adds take-over fields to the open (ADR to follow).
// Version 3 adds approval to the closure (ADR 0023); the other commands are unchanged at 3.
// Version 4 adds the optional openingFloat to the closure (TallyUI 6.11.0, desk ruling 2026-12-04); the other commands are unchanged at 4.
// Version 5 adds the optional countNote to the closure (TallyUI #1218, desk ruling 2026-12-14); the other commands are unchanged at 5.
// Version 7 adds heldPayments and refundIds to the closure. Version 6 is reserved for money in store units.
// Version 8 adds leftOut and latePayments to the closure (TallyUI 6.58.0); the other commands are unchanged at 8.
export const SUPPORTED_REGISTER_VERSIONS: readonly number[] = [1, 2, 3, 4, 5, 7, 8]
// The order.refund versions this plugin accepts (TallyUI ADR-080, ADR 0026).
// Version 2 adds cashRoundingMinor (TallyUI#1530, ADR 0026 decision 9).
export const SUPPORTED_ORDER_REFUND_VERSIONS: readonly number[] = [1, 2]
// ADR 0023: the default when the option is unset.
export const DEFAULT_APPROVAL_THRESHOLD_MINOR = 500
// The version of the contract between this plugin and the MedusaPOS app, advertised on /info as `pluginContract`.
// Bump it when the app comes to need a route, field or behaviour an older plugin lacks, and raise the app's
// MIN_PLUGIN_CONTRACT (apps/expo/lib/plugin-contract.ts) in the same change. The order.create/register lists stay
// TallyUI's per-command negotiation; this one is the app's.
// Contract 1 includes GET /tally/v1/registers/{id}/closures' `cashier` filter (#446); an older plugin ignores the key.
// Contract 2 adds POST /tally/v1/device-clear-approvals (#280).
// Contract 3 adds GET /tally/v1/orders
// Contract 4 adds allChannels=true on GET /tally/v1/orders
// Contract 5 adds order.refund v1 (ADR 0026)
// Contract 6 adds region_id and terminal on GET /tally/v1/payment-providers, and ids= with refunds[].lines on GET /tally/v1/orders (TallyUI#1324)
// Contract 7 adds soldTotalMinor, soldTaxMinor and returnedQuantity on each GET /tally/v1/orders line (medusapos/app#636)
// Contract 8 adds GET /tally/v1/promotions, the till's usable coupon codes (item 44 step 2)
// Contract 9 adds openingFloatMinor on each GET /tally/v1/registers/{id}/closures row (DEMO 13b)
// Contract 10 adds cashRoundingMinor on each GET /tally/v1/orders order and on order.refund v2 (AUDIT 11)
// Contract 11 adds cashRoundingMinor on each GET /tally/v1/orders refund that handed back cash rounding (#765)
// Contract 12 adds GET /tally/v1/permissions (editProducts; row 78)
// Contract 13 adds a refund entry on GET /tally/v1/orders for each till refund that handed back only cash rounding (#780)
// Contract 14 adds GET /tally/v1/display/info, the display advertisement for a paired display (#684)
// Contract 15 adds chargeTaxMode on /info: order.create fees[] and shipping[] take their own amountIncludesTax (row 315)
// Contract 16 adds GET /tally/v1/closures/{id} and POST /tally/v1/closures/{id}/recount, appended corrections (AUDIT 17)
// Contract 17 adds all=true on GET /tally/v1/promotions: every code with id, status, startsAt, usage and usable (AUDIT 32, row 104)
// Contract 18 adds expected and variance on each GET /tally/v1/registers/{id}/closures row when the store judged the closure (#927)
// Contract 19 adds GET and POST /tally/v1/stock-levels, the till's stock count at its one location (AUDIT 30)
// Contract 20 adds order.refund on a same-channel web order, to its own payment only, reported as ownPaymentMinor (ae12/ae13, #1033)
// Contract 21 adds terminal card legs on order.create and terminal on /info, the store's Stripe reader (ADR 0027)
// Contract 22 adds order.refund to a terminal card leg's own Stripe payment, card first; cash refunds capped at the cash part (ADR 0027 PR 3)
// Contract 23 adds modifiedAfter on GET /tally/v1/orders: an order is returned when anything this endpoint's response carries about its money changed at or after the instant (#1283)
// Contract 24 adds countNote on each GET /tally/v1/registers/{id}/closures row and on GET /tally/v1/closures/{id} (register 5, TallyUI #1218)
// Contract 25 adds GET /tally/v1/terminal/find (a card leg's payment by clientPaymentId alone) and amountMinor, the capturable amount, on authorized terminal answers (TallyUI#2466)
// Contract 26 adds GET /tally/v1/refund-checks, the till channel's open card-refund checks from the refund sweep (#1387)
// Contract 27 adds grossMajor on each GET /tally/v1/orders line and the cumulative floor cap on part refunds (#1407)
// Contract 28 adds POST /tally/v1/orders/{id}/refund-quote: the order.refund command's checks and price, run without writes (refund quote P2)
// Contract 29 makes GET /tally/v1/orders search match every word and find the receipt reference, #n and customer names (audit 19b B1/B2)
// Contract 30: GET /tally/v1/orders rows carry `cashierId` (the Medusa user id matching the order's `tally_cashier_ref`, case-insensitive) and the route accepts a `cashierId` filter (TallyUI#1961).
// Contract 31 adds editOrders on GET /tally/v1/permissions: Medusa's own order read and update permission for this login (AUDIT 18, desk 2026-12-20)
// Contract 32 adds editVariants on GET /tally/v1/permissions: Medusa's own product_variant update permission for this login (AUDIT 30, desk 2026-12-21)
// Contract 33 adds q, offset and limit on GET /tally/v1/promotions with an exact count, so the Coupons area reaches past 100 coupons (AUDIT 32, desk 2026-12-20)
// Contract 34: customerId=guest on GET /tally/v1/orders, orders with no customer (AUDIT 18)
// Contract 35 adds GET and POST /tally/v1/orders/:id/note: read and change metadata.tally_note of a finished order (AUDIT 18)
// Contract 36 adds editProductDetails on GET /tally/v1/permissions: Medusa's own product update permission for this login (AUDIT 30, desk 2026-12-24)
// Contract 37 adds POST /tally/v1/release-approvals for parked refunds and reader payments
// Contract 38 adds POST /tally/v1/payment-outcomes for card payments taken on the store reader
// Contract 39 adds leftOut and latePayments on each GET /tally/v1/registers/{id}/closures row and on GET /tally/v1/closures/{id} (register 8)
// Contract 40 adds unlisted on GET /tally/v1/closures/{id}: the session's sales, refunds and cash movements the closure did not count (#1986)
// Contract 41 adds corrections on each corrected GET /tally/v1/registers/{id}/closures row, in the shape of GET /tally/v1/closures/{id}
// Contract 42 adds GET /tally/v1/register-names: each till's device id with its newest name
// Contract 43 adds openStoreCreditMinor and openPaymentMinor to order.refund version 2 and to the refund quote: what stays open on an order part-paid with store credit
// `pluginVersion` (row 36) is informational and needs no bump.
export const PLUGIN_CONTRACT = 43

// Both src and .medusa/server are inside the package, so its self-reference resolves the root manifest.
export const PLUGIN_VERSION: string | null = (() => {
  try {
    const { version } = require('@medusapos/medusa-plugin/package.json')
    return typeof version === 'string' && version.length > 0 ? version : null
  } catch {
    return null
  }
})()

// The host store's @medusajs/medusa (a peer), advertised on /info as `medusaVersion`: informational, needs no contract bump.
export const MEDUSA_VERSION: string | null = (() => {
  try {
    const { version } = require('@medusajs/medusa/package.json')
    return typeof version === 'string' && version.length > 0 ? version : null
  } catch {
    return null
  }
})()

export function approvalThresholdMinor(options: { approvalThresholdMinor?: number }): number {
  const value = options.approvalThresholdMinor
  return Number.isSafeInteger(value) && value! >= 0 ? value! : DEFAULT_APPROVAL_THRESHOLD_MINOR
}

export function registerVersionAccepted(version: number, options: { minRegisterContract?: number }): boolean {
  return SUPPORTED_REGISTER_VERSIONS.includes(version)
    && (options.minRegisterContract === undefined || version >= options.minRegisterContract)
}

/**
 * How this store rounds tax, advertised on /info as `taxRounding` (TallyUI #309, ADR-071): once per order, half away from zero.
 * - Medusa 2.21 never rounds totals: `@medusajs/utils` `dist/totals/cart/index.js:37-116`, `dist/totals/line-item/index.js:45-92`
 *   and `dist/totals/tax/index.js:7-22` compute BigNumber decimals, kept raw at `toPrecision(20)` (`dist/totals/big-number.js:24-28,137`).
 * - A tax provider returns rates, never amounts: `ITaxProvider.getTaxLines` (`@medusajs/types` `dist/tax/provider.d.ts:166`)
 *   returns tax lines carrying `rate`, `code` and `name`, with no amount (`dist/tax/common.d.ts:440-486`).
 * - The plugin rounds once: `majorToMinor` (`workflows/tally-order-create/money.ts:15-32`, half away from zero) on
 *   `order.raw_total` (`runOrderCreate`'s `serverMinor`).
 * - #133 measured 0 differences in 340,230 sales against the till's per_order + half_away_from_zero (comment 5903926127).
 */
export const TAX_ROUNDING: TaxRounding = { granularity: 'per_order', mode: 'half_away_from_zero' }
