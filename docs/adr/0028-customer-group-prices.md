# 0028. Customer-group prices at the till

Status: Proposed. The desk ruled on 2026-12-12 at 15:05 (Q2.3): write the short ADR first, and build only if a target merchant uses group price lists.
Date: 2026-12-13
Source: audit 12o, row G3 (`~/agent/handoff/medusapos-refill-2026-12-12o.md:161`).
Contract: 23 (one-way). Cites were read against main at 3452c48e.

## Context

In Medusa, a price list can carry a `customer.groups.id` rule, as a sale or an override. Medusa applies it whenever a price is calculated with the customer's groups in the context. Its own `createOrderWorkflow` loads the customer's groups for that reason (`@medusajs/core-flows` 2.21 `order/workflows/create-order.js:178-191`). A storefront shopper in a VIP or B2B group sees the group price.

The till never does:
- **The catalogue is priced without a customer.** TallyUI's Medusa connector calls `/store/products` with the publishable key and `region_id` only (TU `connectors/medusa/src/pricing/calculated.ts:22-60`). There is no customer in that context, so group lists never apply.
- **Order create stores the till's price.** It writes `unit_price` from `line.unitPriceMinor` (`packages/medusa-plugin/src/workflows/tally-order-create/plan.ts:222`). That is by design: the till's totals are the fiscal record (ADR 0012), and the server never re-prices a sale.
- **Nothing reprices a sale when its customer changes.** TU's `useSale` has `setCustomer` and `setUnitPrice(lineId, amountMinor)` (`packages/pos/src/sale/use-sale.ts:1058`), but nothing links the two.

The result: a group customer pays the list price at the till and the group price online.

## Decision

1. **The plugin prices for a customer: `POST /tally/v1/prices` (contract 23).**
   - Body: `{ customerId, variantIds }`, at most 100 ids.
   - The server resolves the region, the currency and the sales channel from the till's session, exactly as the coupon context does (`workflows/tally-coupons/coupon-context.ts:37,75`). It reads the customer's groups itself (`coupon-context.ts:47`). The till never sends a region or group ids.
   - It prices with Query `product_variant.calculated_price` under `QueryContext({ region_id, currency_code, customer: { groups: { id } } })`, the context Medusa's own order workflow uses.
   - Reply: `{ variants: [{ variantId, calculatedMinor, originalMinor, taxInclusive, priceListType, priceListId }] }`. A variant with no price for that context is left out.
   - Same auth as the promotions preview (a signed-in POS user). `/info` gains `customerPricing: true`.
2. **The till reprices on the customer, online only.** A TallyUI option on `useSale`, `priceForCustomer(customer, variantIds)`, which the Medusa connector implements with the route above:
   - When a customer is set, each catalogue line takes the customer's price through `setUnitPrice`.
   - A line added later is priced the same way.
   - Clearing the customer returns each line to its catalogue price.
   - A line whose price the cashier edited by hand keeps that price.
   - A `sale` list price shows the original price as the line's regular ("was") price (`updateLine` `regularUnitPriceMinor`), as it does online.
3. **Offline keeps the catalogue price.** The till cannot reach the price list, so the line stays at its list price. A cashier who knows the group price edits it by hand, as today. Customer prices are never cached per customer on the device.
4. **No server check.** Order create keeps storing the till's figures (ADR 0012). A group price is a price like any other, and a cashier can already edit prices.
5. **Coupons need nothing new.** Coupon pricing already uses the till's line nets (`price-coupons.ts`), so a coupon on a group-priced line applies to the group price.

## Consequences

- One TallyUI slice: the `useSale` option and the connector call. That is TU-lane work and needs a TU ask. On the plugin side, about 120 lines of route and tests. In the app, about 15 lines of wiring at the customer chip (`apps/expo/app/index.tsx:830`) and the other `setCustomer` sites.
- A price list that changes during a sale is not re-read until the customer is set again.
- Stores without group price lists see no change. The route answers each variant's ordinary calculated price, which equals the catalogue price.

## Alternatives rejected

- **The server reprices at order create.** That contradicts ADR 0012: the receipt the customer holds would differ from the stored order. It also cannot work offline.
- **Sync a catalogue priced per group.** That multiplies the catalogue by the number of groups, and the till would still need to pick the customer's group.
- **Price through the store API as the customer.** The till holds no customer token, and minting one for each customer is a new auth surface.

## Open, for the desk

- The build gate: does a target merchant use group price lists?
- Whether TallyUI wants the option in this shape for other platforms. WooCommerce role pricing comes from plugins, and Vendure has customer-group price strategies. If so, the TU ask goes to the tallyui lane first.
