# Till refunds are Medusa returns plus one payment refund, priced and split by the store

Status: Accepted (front desk rulings A–F, 2026-11-22; approved by the front desk 2026-11-22 at 0204c3d7)
Date: 2026-11-22
Supersedes: none. It implements TallyUI ADR-080 (order.refund v1) for Medusa.
Amended by: ADR 0027 (2026-12-10). A till card leg on a Stripe smart reader is its own Medusa payment, so an order may carry more than one payment. Refunds then run one `refundPaymentWorkflow` per payment the split touches, with per-payment refund rows. The provider guard is lifted only for payments a `tally_terminal_payment` row owns. A cash refund of the card part is refused (ruling D1). The details are in ADR 0027 section 5, and they land in its PR 3.

## Context

v2 parity row 10.3 / 13.1 is the refund a cashier starts from the Orders sheet. TallyUI 4.1.0 (pinned in #517) ships every client piece:
- `OrderDetail.onRefund`, `RefundModal` and `RefundForm`;
- pos `submitOrderRefund`, `posRefundCollection` and `priceRefund`;
- `ServerCapabilities.orderRefund`.

ADR-080 (TallyUI `docs/DECISIONS.md`) fixes the `order.refund` v1 command:
- its payload (`clientRefundId`, `orderId`, `lines: [{ orderLineId, quantity, restock }]`, `shippingMinor`, `adjustmentMinor`, `totalMinor`, `destination`, `reason`, `registerId`, `sessionId`);
- the shared shape check `refundPayloadErrors`;
- the applied result `refund: { totalMinor, byMethod, refunds: [{ id, paymentId, totalMinor, state }] }`;
- the refusal codes: `nothing_to_refund`, `quantity_exceeds`, `amount_mismatch`, `order_state`, `not_till_order`, `forbidden` and `no_open_session`;
- decision 6, the register figures;
- Amendment 3: a new command id carrying an already-applied `clientRefundId` is answered `invalid_payload` with "clientRefundId: <id> is already refund <refundId>".

The Medusa side has nothing yet:
- `commands/process.ts` accepts only `order.create` and `register.*`, and refuses the batch on any other type.
- `tally-ledger/command-result.ts` refuses an applied result that carries neither server refs nor register figures.

Medusa 2.21 facts this design rests on:
- **One payment per till order.** A till order has one Medusa payment (`pp_system_default`). The till's tenders exist only in `order.metadata.tally_payments`. A sale discounted to 0 has no payment collection (ADR-062).
- **Money moves alone.** `refundPaymentWorkflow({ payment_id, amount, note })` refunds money and restocks nothing.
- **Stock comes back only through a return.** Medusa restocks only through the return order-change chain: begin return, request items, confirm request, begin receive, receive items, confirm receive. Each is its own workflow and transaction. `createAndCompleteReturnOrderWorkflow` does not restock. A damaged receive records the item without restocking it.
- **Where the sale happened.** The till's stock location is the `locationId` the sale was created with (`tally-order-create`).
- **The connector's line split.** connector-medusa splits a line as `net = round(gross − tax)`. The plugin's own `orders/list.ts` uses `round(gross) − round(tax)`, and the two differ by one minor unit on some lines.

## Decisions

### 1. v1 is a full-order refund in the app; the plugin takes the general payload (ruling A)
The app offers only "Refund all": every line, every unit, the shipping, and no adjustment.

The plugin still accepts and prices ADR-080's general payload: any line quantities, shipping and an adjustment. It answers `quantity_exceeds` against what earlier refunds already took back. So partial refunds need only app work and the per-line read (decision 3). They are the next queue item.

### 2. One plugin workflow runs Medusa's own return chain, then one payment refund (ruling B)
`order.refund` runs one plugin workflow, serialised per order:

1. **Return.** Begin a return on the order, request the refunded lines and quantities, and confirm the request.
2. **Receive.** Receive at the till's stock location, the sale's `locationId`, and confirm the receive.
   - A line with `restock: true` is received normally, so its items go back into stock.
   - A line with `restock: false` is received as damaged: recorded on the return, not restocked.
   - A refund with no lines (shipping or adjustment only) skips steps 1 and 2.
3. **Money.** One `refundPaymentWorkflow` on the order's payment, for the refund's total, with `note` set to the reason.
   - A sale with no payment collection (discounted to 0) has no money to refund, so its refund is refused `nothing_to_refund` before step 1.
4. **Record.** Mark the `tally_refund` row applied (decision 3), and the ledger command applied, with the result.

**A failure before step 1 confirms** rolls back with the step's own compensation. Nothing has changed in Medusa, and the command is refused with the error's code.

**A failure after the return request confirms goes to `needs_admin`.** A retry with the same `clientRefundId` resumes from the recorded step, or answers the same result. It never refunds twice:
- **How it resumes.** Each step writes its outcome to the `tally_refund` row before the next step starts: `return_id`, then `received_at`, then `medusa_refund_id`. A retry reads the row and runs only the steps that are missing.
- **A crash or timeout.** The ledger claim stays `in_progress`. After the stale-claim window, the till's retry takes the claim over, as order.create's does, and resumes.
  - 2026-11-24 (#543 window 2): a retry that takes over a stale claim while the order is locked keeps the command row when its refund row exists; the outcome is written by command id, only under the order lock, so the first run's result still lands.
- **A failure that will not clear on retry.** The workflow parks the command as `needs_admin`, with the failing step in `needs_admin_reason`. Until an admin resolves it, the till's retry is answered `409 needs_admin` with a fixed reason and message, as for order.create (#545). The reason is `session_closed` only when, at answer time, no money can have moved. The admin uses `tally-ledger-resolve` with one of two actions:
  - `resume` runs the missing steps;
    - 2026-12-20 (#1501): before the first unpaid part, a refund that continues (`resume`, `move`, or the till's retry of a stale claim) checks that the customer wasn't paid back another way since, with the rule of `resume money-not-sent`. If they may have been, or Stripe can't be read, it parks at step `refund` with the goods received and nothing paid. Cash-only orders are checked too. A first run isn't.
  - `apply` records a refund the admin made by hand, with its Medusa refund id;
  - `move [<sessionId>]` (#542, desk ruling 2026-11-24) changes a parked refund whose session no longer takes money to an open session, then resumes it.
    - By default the target is the sale register's own open session. Another register's session must be named, because the cash then leaves a different drawer, and the log line says so.
    - It refuses while the old session still takes money (use `resume`), once the row records its Medusa refund, and for a target that is not open.
    - Each move appends `{ refundId, commandId, fromSessionId, toSessionId, at }` to the order's metadata `tally_refund_moves`, in the same transaction, merged into the metadata. No migration.

  There is no `reject` once stock has moved.

  Two more admin actions live in `tally-refunds` (#542):
  - `baseline <orderId> <medusaRefundId> [hand-made] <reason>` records a Medusa refund made outside the plugin, so the never-twice check stops counting it as unrecorded.
    - The entry is `{ refundId, amountMinor, at, reason }` in the order's metadata `tally_refund_baselines`, merged into the metadata. A reason is required.
    - The check reads each baselined refund's amount live from Medusa. A lost or cleared key fails closed: the refund counts as unrecorded again and the check refuses.
    - A refund whose amount equals a pending till refund's needs `hand-made`, because it may be that refund's own money, which `apply` records instead.
  - `list` prints the parked refunds, then the moved ones with their current status. It is a script only, with no Admin route.
- **Never refund twice.** The workflow compares the payment's refunded amount in Medusa with the sum of the `medusa_refund_id` amounts that `tally_refund` already records for it. If Medusa shows more, a refund happened without being recorded, and the command goes to `needs_admin` with the reason `refund_unrecorded`.
  - The check runs before step 2, so stock never moves when the money won't (amended 2026-11-23, desk ruling).
  - It runs again before step 3, for a resume whose receive is already recorded.
  - A refund with no lines runs it once, before step 3.

**Required tests.** The plugin PR tests these rows explicitly:
- Fail after the receive confirms and before the money moves, then retry with the same command and `clientRefundId`: exactly one Medusa refund, and stock received once.
- Fail after `refundPaymentWorkflow` returns and before the row records it, then retry: no second Medusa refund, and the command is in `needs_admin` with `refund_unrecorded`.
- A new command id with the `clientRefundId` of an applied refund: `invalid_payload` per Amendment 3.
- A new command id with the `clientRefundId` of a refund still in progress or in `needs_admin`: answered `in_progress`, with no second workflow.

**Why the return chain.** The alternative was money only, with stock fixed through inventory levels. It would skip Medusa's returns, and Admin would show no return on the order.

### 3. A `tally_refund` table keyed by `clientRefundId` (ruling C)
A new model in the plugin's ledger module.

**Columns:**
- `id`, the refund id returned to the till;
- `client_refund_id`, with a unique index;
- `command_id`, `order_id` and `session_id`;
- `status` (`in_progress`, `applied`, `needs_admin`);
- `lines` as `[{ orderLineId, quantity, restock, netMinor, taxMinor }]`;
- `shipping_minor`, `adjustment_minor`, `total_minor` and `reason`;
- `by_method` and `refunds`, the result's split (decision 4);
- `return_id`, `received_at` and `medusa_refund_id`, the resume points (decision 2);
- `created_at` and `updated_at`.

**Readers:**
- `GET /tally/v1/orders` fills each order's `refunds` from the applied rows. Their per-line quantities are what partial refunds will need for `RefundForm`'s earlier refunds.
- The register figures read it too (decision 6).

This is a migration: one-way storage. The desk accepted it (ruling C).

### 4. With `original_method`, non-cash tenders are refunded first, the rest goes on cash (ruling D)
**`destination: cash`** puts the whole refund on cash.

**`destination: original_method`** splits the refund over the sale's tenders in `tally_payments`, in the order they were taken:
1. Each non-cash tender is refunded first, up to the amount it took less what earlier refunds already gave back to it. The amount a tender took is its `amountMinor`, never `tenderedMinor`, so change given on a cash tender is never refundable. In a sale with a reader payment, the tenders the reader didn't take share one Medusa payment: together they give back at most what that payment has left, and the next tender in the order gives the rest (#2244). A reader refund that failed and was undone gave nothing back, so it isn't counted: the reader's payment has that money again (#2278).
2. Whatever is left goes on cash.

Each `refunds[]` entry names the till's own payment id (`paymentId`) and its amount. `byMethod` sums them by method.

Medusa sees one `refundPaymentWorkflow` for the total, on the order's single payment. The split is the till's view, and `tally_refund` keeps it.

**Where the order comes from.** Neither ADR-080 nor pos `priceRefund` states an order across tenders:
- ADR-080 decision 4 says only that `byMethod` is "cash for a cash destination, else the original payment's method".
- `priceRefund` prices lines and has no tender logic.

So this order is ours (ruling D). If a later TallyUI ADR states one, it wins, and this decision follows it.

**Required tests:**
- A card + cash sale, refunded in full: the card gets back what it took, and cash takes the rest.
- A cash tender that gave change: the refund on cash is at most its `amountMinor`, never its `tenderedMinor`.
- A second refund attempt after a full one: `quantity_exceeds`, and no Medusa write.

### 5. The store re-prices with the connector's split (must be right: money)
The plugin prices the refund with ADR-080's cumulative-share rule, net and tax separately, the way pos `priceRefund` does. It compares the result with the till's `totalMinor` and answers `amount_mismatch` on any difference, or when it exceeds the order's refundable money. An order without `tally_client_id` metadata is refused `not_till_order`, and one that is a draft or canceled is refused `order_state`.

Each line's net is `round(gross − tax)`, the connector's split, never `round(gross) − round(tax)`. The till prices from the connector's figures, so any other split would refuse a correct refund by one minor unit.

Shipping methods and fee items are rounded per item for the same reason (amended 2026-11-24): the order's shipping is the sum of each method's rounded gross, and ruling A's lines' money is the rounded payment less each shipping method's and each fee's rounded gross, not one rounding over their raw sum.

**The last units take the remainder** (amended 2026-11-23, desk ruling). Per-line rounding can ask for more than the till took. Take three one-unit lines at 0.99 ex 19%: each line is 1.18, which sums to 3.54, but the sale was paid 3.53.

So a refund that leaves every product line fully refunded prices its lines at the money left for the lines. The difference from the per-line sum goes on one of the request's lines. The till prices the same way. TallyUI 4.1.0's `priceRefund` does not, so the app sends the remainder for its full-order refund.

**Desk rulings of 2026-11-23 on the money review of #540 (A to E).**
- **A. The lines' money.** For the last units, the lines' money is: payment amount − the order's shipping (gross) − the order's till fees (gross) − Σ the line money (net + tax) of every earlier `tally_refund` row of the order. The payment and each shipping method and fee are rounded on their own (decision 5, amended 2026-11-24).
  - **Earlier rows.** Rows count when they have moved money or still can: `in_progress`, `applied` and `needs_admin`. A refund that fails before its money moves deletes its row, so it never counts.
  - **Fees.** Fee items (`metadata.tally_fee_uuid`) are not lines here. They are not in the "every line refunded" set, and they are not in the bound's line count. A fee goes back only as `adjustmentMinor`, under the overall cap.
  - **Never in the remainder.** Adjustments and shipping refunds.
- **B. Which line takes the difference.** The request's last line whose net covers the difference (net ≥ |difference|). If no line does, the line with the largest net, with ties going to the later line. A net is never negative. The till applies the same rule.
  - **Ruling N1** (desk, 2026-11-23, review 2). A negative difference that no net in the request covers goes on the tax of the request's line with the largest gross (net + tax); ties go to the later line. The tax takes it only if it covers it.
  - Otherwise, within D's bound, the difference is dropped and the lines price at their own figures; no net or tax is ever negative. Beyond the bound it is money drift. The till applies the same rule.
  - **Accepted limit:** a dropped difference over-refunds the lines by at most one minor unit per line; the payment cap still bounds the order's refunds.
    - Example: 3 × 0.99 ex 19% plus a free line z, with 5.95 of shipping (paid 9.48). Refunding a, b and c singly takes 1.18 each, 3.54 against 3.53 of line money.
    - z alone then prices at 0 and is a stock-only return (#546), received with no Medusa refund.
- **C. A resume or takeover after the session has closed.** The refund parks again as `needs_admin`, reason `session_closed`, with no money and no stock moved. The closed session's figures never move.
  - On the till, the refund reads as in progress, never as paid. TallyUI's wire has no message for a parked command; the plain "not paid" wording on the till is a TallyUI contract change: TallyUI/tallyui#1280.
  - The admin finishes such a refund with `move` (decision 2, #542).
- **D. Money drift.** A difference of more than one minor unit per product line means the payment and the order disagree by more than rounding. It is refused `order_state` with `{ state: 'money_drift' }`, for an admin. `amount_mismatch`, which carries `serverMinor`, is only for a till total that differs from the server's price.
  - **A product added later** (2026-12-31, #2227, #2252). When a till order without an exchange or a claim drifts, has product lines added after its first version and has nothing left to pay, the refund is priced once more over the lines sold with the order, for ruling A and for the cash rounding check of decision 9 too. That answer is final, unless it is `money_drift` too: the order is then priced over all its lines, as without an addition. A request that names an added line is refused `order_state` with `{ reason: 'product_added_later' }`; a manager refunds it in Medusa Admin. While the customer still owes for the addition, a refund that doesn't fit the sale's money is refused `order_state` with `{ reason: 'added_not_paid' }`: it is settled in Medusa Admin first, then refunded at the till. An open amount under half a minor unit (half a cent in EUR) doesn't count as owed, and neither does the sale's own card money that was never captured. When the order's credit is at most 0.01 in its currency, in every currency, as the rounding of earlier refunds or an extra cent can leave it, that much of the open amount doesn't count as owed either. So a debt of less than one and a half cents (with three decimals, 0.0105) can be missed: after refunds of 10.00 and 10.01, the second with an extra cent, and a payment of that cent, 0.01 of unpaid shipping isn't seen. The other way round, what the sale and the till's refunds were rounded by can still show as open when a product came back outside the till without its money, the till then refunded another one, and something was added after it. So while the open amount is at least half and less than one and a half minor units, the till compares the goods instead (#2311): the added goods, a changed price (#2336) and the added shipping at their exact amounts, less the goods that came back outside the till, plus the extra amounts and the shipping the till gave back. Under half a minor unit, nothing added is unpaid. The comparison reads the units of the till's refunds, not the money: when a refund also paid back a cent or more that the order owed the customer, that money isn't counted, and a debt of less than one and a half cents can be missed. The same can happen where today's price counts for units that were refunded at another price (#2339). The limit keeps the amount a refund could settle by mistake under one and a half minor units. The comparison only counts when everything else on the order is accounted for: every product of the sale is there in at least its old quantity, the units of a product whose price was changed are known with the price they had when they came back (when they aren't for one product, or when such a product costs nothing today, today's price counts for every product of the order, but only while every product of the sale costs what it was sold for), nothing has a discount, no return is waiting, no cash was rounded, the order has no credit, all its money is the sale's own and captured, every refund was made at the till and is finished, and the sale adds up to what was paid within half a minor unit. Otherwise the open amount decides as before. A settled order is then still refused, as it is when the till gave an extra amount; its goods are refunded in Medusa Admin. With a product added later, the check that the products fit the sale's money also runs after a return made outside the till. Web orders and orders with an exchange or a claim keep the answers they had.
- **E. Shipping basis.** `shippingMinor` is gross: net + tax, the orders list's two shipping figures added.

**The overall cap.** A refund's total may not exceed the payment's amount less Medusa's refunds, less the totals of earlier rows that have not yet reached Medusa.

**Refund all after goodwill** (2026-11-24, #547, desk ruling). Let T be the request's priced total and C the money left (the cap). Refund all passes at C when the overrun O = T − C is at most the goodwill G that earlier recorded rows refunded without lines or shipping. An overrun beyond G is line or shipping money already taken, or a dropped N1 difference, and still refuses.
- Guards: the request has priced lines; O ≤ the lines' sum; every earlier row has its Medusa refund; Medusa's returned quantity on each line ≤ the tally rows'.
- The split: each line takes the floor of O × gross ÷ Σ gross, and the units left go one each by largest remainder, then larger gross, then the later line; net and tax split within a line.
- A refund made outside the till (on no `tally_refund` row and not baselined) is refused up front, `order_state` with `{ reason: 'refunded_outside_till', outsideMinor }`, before any row or return. The recorded figure is the receive check's own (decision 2), so the clamp serves till-recorded or baselined goodwill only.
- The app offers Refund all at `min(full, paid − Σ refunds)`.

**Medusa credit lines.** Medusa 2.21's `refundPaymentWorkflow` records any refund above the order's pending difference as an order credit line. So a shipping-only refund, an adjustment, or a line priced up by rounding shows in Admin as a credit line on the order.

**Required tests.**
- **Per-line rounding.** A line where `round(gross) − round(tax)` and `round(gross − tax)` differ by one minor unit: the refund is accepted, and its amounts are the connector's.
- **Per-order rounding.** Refunding all three lines of the 3.53 sale above gives 3.53. Refunding two of them gives 2.36, and the last line then gets 1.17.
- **The rulings' cases** (2026-11-23):
  - The 3.53 sale with a 1.19 fee, paid 4.72: refunding all three lines gives 3.53.
  - +1 goodwill first: the last units still get 3.53. −3 withheld on the first line: the last two get 2.35.
  - A parked earlier refund does not block the last units.
  - A free last line keeps a net ≥ 0.
  - Money drift answers `order_state` `money_drift`, with no `serverMinor`.
  - A resume after the session closed parks `session_closed` with nothing moved.

### 6. Register figures follow ADR-080 decision 6
- **The session.** A refund counts in its own `sessionId`, which must be open, not counting, and have no filed closure. Anything else is refused `no_open_session`.
  - A refund already started may finish (resume or `apply`) while its session is counting, as cash movements may, until a closure is filed (ruling F3, 2026-11-23).
  - A till that counted before it finished shows the difference as a variance at the gate. The check holds the session row lock, as the register commands do (`lockSession`), so a close cannot interleave with a refund.
- **Expected per tender.** `deriveSessionFigures` takes the session's applied refunds, `[{ byMethod }]`, and each tender's expected figure falls by that refund's `byMethod`.
- **Closure totals.**
  - `periodRefundsTotalMinor` is the sum of the session's applied refunds.
  - `perpetualRefundsTotalMinor` accumulates across sessions.
  - **2026-11-24 (#544):** when the server holds every sale (the ADR 0023 condition of 2026-11-22/23), the session's applied refunds are stored as the period, and a differing till figure is kept in `till_period_refunds_total_minor`. The stored perpetual is the register counter plus the stored period, read and written under the register lock. The result carries `closure.refunds = { tillMinor, serverMinor }`, the difference is logged as a warning, and there is no gate. The till adopts the counters raise-only, so its own counter can stay high on its screen until TallyUI adopts a lowered counter.
- **Contract.** The register contract version does not change.

**Amendment, 2026-12-25.** A version 7 closure may send `refundIds`. Its expected figure deducts each named applied refund once, by its stored till methods, whichever session the refund names. An empty list deducts nothing. A closure without the list uses its session’s applied refunds. In either case it skips refunds already named by another closure. The period and perpetual refund totals still follow the refund’s own session, even when another drawer pays it out.

### 7. Who may refund: the closure-approval manager check (ruling E)
Under ADR 0023, a refund needs a user whose roles grant `tally_pos:approve_variance`, read live with `hasPermission`, as for closure approval. With RBAC off, every admin counts.

Anyone else is refused `forbidden`, and the app shows the store's message for that refusal.

### 8. Contract and capability
- `/info` advertises `contracts['order.refund'] = [1]`, and `PLUGIN_CONTRACT` goes from 4 to 5.
- The app sets `REFUND_PLUGIN_CONTRACT = 5` and turns on `ServerCapabilities.orderRefund` only against a plugin at 5 or above.
- Against an older plugin, Refund stays hidden.

### 9. A cash-rounded sale's rounding goes back on the emptying refund (AUDIT 11, front desk 2026-11-30, D2/D3)
A rounded cash sale (ADR-094) stores `tally_cash_roundings` and captures the exact total in Medusa. Its refunds follow rule B:
- **The field.** `order.refund` version 2 is version 1 plus an optional signed `cashRoundingMinor` (TallyUI#1530, T3; the result-side note is #1531, T4). `totalMinor` is then the exact money plus the rounding. The plugin advertises order.refund `[1, 2]`. A version 1 envelope carrying the field is refused `invalid_payload` as an unknown field (front desk, 30 Nov). A v2 till sends the field on every emptying refund of a rounded sale, whatever the destination.
- **Checks**, under the order lock and before pricing:
  - it equals the sum of the stored entries;
  - it goes only on the refund that takes every line's remaining quantity;
  - it goes back once per order.

  Failures are `amount_mismatch` with `{ expectedRoundingMinor, requestedRoundingMinor }`, or `order_state` `cash_rounding_refunded`.
- **Money.** The exact part is priced and capped as in decision 5, and Medusa refunds only that. `tally_refund.total_minor` stays the exact money, and `cash_rounding_minor` records the rounding.
- **Split.** The rounding is placed on the stored cash leg, else the last cash entry, else a new `<orderId>:cash` entry. `by_method`, `refunds` and the result's `totalMinor` include it, so the session's cash figures move by the cash actually handed back. With `original_method` and a negative rounding, the split can cap the exact money at the cash leg first, leaving two cash entries; the cash total is the same.
  - **When no cash entry can take a negative rounding** (front desk, 30 Nov), the plugin does not refuse. A v2 till cannot see the split, so a refusal would strand the refund. Examples: no cash entry after an earlier cash refund used up the leg, or a cash entry smaller than the rounding.
    - The negative rounding comes off the last split entry that can take it whole, whatever its method. If none can, it comes off the entries from last to first, taking each down to zero at most.
    - The customer gets back exactly what they paid over the order's refunds, and Medusa still refunds the exact money.
    - The affected entries together record |rounding| less than Medusa's exact refund.
    - Placements that work the first way are kept unchanged. Roundings are placed one at a time in stored order when that works. Otherwise, non-negative roundings are placed first, and the refund is refused `order_state` `cash_rounding_unpayable` only when the whole split is smaller than the magnitude of the net negative rounding (#772).
    - **Never off a card reader's entry** (#2219). The reader refunds that amount to the card, so a negative rounding comes off the other entries only, also when it is stored on the reader's tender: the entry it is stored on if that isn't a reader's, else the last cash entry, then as above. This narrows the two rules above: "whatever its method" means any entry but a reader's, and the refund is refused `cash_rounding_unpayable` when those other entries together are smaller than the rounding. A sale of 20.04 paid with 20.00 on the reader, with 0.04 written off, gives back 20.00 on the card and no cash. When those other entries are too small but the order's own payment still has the whole written-off amount left, the missing cents move from the reader's entry, the last reader first, to that payment, so the reader refunds that much less and the refund isn't refused (#2237). It is still refused when some of the written-off amount went back in cash or belongs to a refund that hasn't finished, and when the refund gives back less on the reader than the cents that must move.
- **Old tills.** A refund without the field, which is every version 1 refund, is an exact refund (D3).
- **Reading it.** `GET /tally/v1/orders` carries `cashRoundingMinor` per order, and `PLUGIN_CONTRACT` goes from 9 to 10. From contract 11, each refund on `GET /tally/v1/orders` also carries its own `cashRoundingMinor` (#765). From contract 13, a refund that handed back only cash rounding has its own entry, after the Medusa refunds, with the `tally_refund` id, `amountMinor` 0, its lines and its `cashRoundingMinor`, so each rounding and each refunded line the till handed back sits on exactly one refund entry (#780).

## Consequences
- **Three PRs** (ruling F), none of them needs-paul:
  1. this ADR, which the desk approves;
  2. the plugin: intake, `tally_refund`, the workflow, figures and contract 5. It is must-be-right money: an independent Opus reviewer re-derives the refund amounts and reruns the tests, then the desk reads it;
  3. the app, last.
- **One-way storage.** The `tally_refund` migration cannot be undone without losing refund records.
- **Admin sees the real thing.** Each till refund appears in Admin as a Medusa return plus a refund on the order's payment. The till's per-tender split is visible only through the plugin.
- **Repair is by hand.** A `needs_admin` refund waits for an admin with `tally-ledger-resolve`, and meanwhile the till shows the manager notice for its `needs_admin` reason (#545).
- **Partial refunds** are app work plus the per-line read, on this plugin. They are the next queue item.

## Amendment — 2026-12-25

Under the order lock, the plugin records a refund refusal with `released: true` when it holds the command claim and no refund row for that command exists. This applies to order checks, eligibility and pricing, and a rejected first attempt whose begun row was removed. Every later copy with the same payload gets the stored refusal. If recording fails, the answer omits the mark.

Payload, client time and version checks, fingerprint mismatches, and reuse of another refund's client id never record or mark a refusal. (A permission refusal is recorded and marked since the amendment "may not refund" is final, below.) Busy and transient outcomes remain retryable. A parked refund may already have moved stock or money. It stays parked for a manager and never carries the mark.

## Amendment — 2026-12-25 — goods returned in Medusa Admin

A continued refund parks as `goods_returned` when something else took units of its lines since it began: a return confirmed or received in Medusa Admin (including the refund's own return finished there), another till refund that wasn't finished before this one began, or an order edit that lowered a line. It also parks when its units no longer fit, or when its own return has fewer units back than the refund and is partly received or finished. Once its own goods are received, in its own return or by `same`, it no longer asks. Returns confirmed up to five minutes before the refund began also count, because the clocks can differ. A Medusa Admin return that was deleted after units came back on it counts too, because those units stay in stock; one deleted with nothing back doesn't. Units received on a return more than those five minutes before the refund began are not its goods, also when the return was asked for again since. A deleted return of an exchange or claim isn't seen.
Under the order lock, `return <returnId> same` cancels the till refund's outstanding return and records the Admin return's received units. Multiple refunds can use distinct units from that return. It refuses an order edit, an exchange or claim, a return of another till refund, a return with too few free units, and any return when the refund's own return was already received.
`return <returnId> other` records different goods only when the refund's own units still fit, and forgets the refund's own return if that was cancelled. Either decision is recorded on the order and leaves the refund parked.
Before paying, a continued refund also parks when a credit line that settles money owed (a negative amount, as Medusa Admin's store credit writes it) was added to the order after it began, whatever its reference. The plugin can't tell whether that line is this refund's money.
A cancelled fulfilment is not looked at (#1987; changed by the amendment of 2026-12-30). Neither decision receives goods or pays. After checking whether the customer was already paid, the manager continues with `resume` or records the existing Medusa refund with `apply`.

## Amendment — 2026-12-26 — a recorded refund keeps its command

A resend from a login without refund permission reports an unfinished refund as still in progress and a parked one as needing a manager. It looks for the record, then for the command in any status, then once more for the record: a command is claimed before its record is written, so a refund that finishes between two looks is still found. It can restore a missing command, after which a manager's resend waits for the two-minute lease, and finish the command from an applied refund. Only a login with refund permission may start, continue or park the refund.
Once a refund has a record, releasing its claim keeps its command. The release locks the command row before it looks for the record, so it waits for an insert that is still being committed. If a run started by the till loses its order lock, it expires its own claim so the interrupted refund appears in the operator’s list and a resend or `resume` can take it over immediately. A `resume` that loses its connection keeps its claim for the two-minute lease.
Writing the first refund record requires that the command is still running, still has this run's claim token and has no record yet. The insert checks all three and locks the command row until the record commits, independently of the order transaction.

## Amendment — 2026-12-26 — the order balance before a continued payment

Before each payment of a continued refund, compare the amount Medusa owes on the latest order summary with the value of the goods still to be paid (#1988). Subtract recorded payments from the refund lines' net and tax, and cap the result at the remaining payout. Skip the comparison when no goods value remains. Park at step `refund` when the shortfall exceeds one minor currency unit per refund line plus one. The till rounds the net and the tax of a line separately, each by at most half a minor unit, while Medusa keeps exact values; the one on top covers what earlier refunds of the same lines rounded.
The message names the payment to refund on, because `apply` records a refund only on the payment of the part it settles.
The first attempt skips this comparison. A second unpaid return or a failed card refund on the same order can cover a shortfall and allow payment. Money or goods missing from Medusa and changes between the read and payment are invisible. An earlier unpaid amount or an open exchange can stop a valid refund for review.
Medusa writes a refund in two steps, first on the payment and then on the order. When the second fails, `apply` can still record the refund, but the order doesn't show it. For returned goods the balance then stays too high by its amount; for goodwill or shipping it was right without it. The comparison takes off what each refund on the order's payments is missing on the order (#1994). It compares amounts per refund: Medusa's next refund on the same payment books the missing ones too, each with the amount of the refund being made, so a booked refund can still be short or too large. Too large is never added to what is owed. The plugin doesn't write the missing transaction.

Nothing in Medusa says whether a missing refund was for goods, so the comparison assumes it was. A refund that is right then stops when the missing one was for goodwill or shipping, when a refund for goods was booked with a smaller amount, or when a credit line already corrects it. This is a decision: a manager looking at a stopped refund is better than paying the customer twice, and setting one refund's surplus against another refund stays ruled out. The message therefore gives Medusa's balance and the balance without the missing refunds, and when each is right. Neither fits when a missing refund for goodwill or shipping, or one with a credit line, was booked in part; when a credit line covers only a part of a missing refund; or when another refund on the order was for goodwill or shipping or was booked with a wrong amount, so the message also says how to work it out: the value of the returned goods, less the refunds already made for them, less any charge on the order that the customer has not paid, such as a return fee or added goods. It names the way to pay the customer: a refund in Medusa Admin, then `apply`, and `resume` for the rest of a split refund.

## Amendment — 2026-12-26 — "may not refund" is final

A login that may not refund could resend a manager's refund before the manager's copy had claimed its command. It was told `forbidden` and nothing was stored, so the copy could still pay after the till had ended the refund on that answer, and the refund made again paid a second time (#1992).
Now the store claims the command, looks once more for a refund row by command id or refund id, stores the refusal with `released: true` and only then answers. The manager's late copy gets the stored refusal. If the store can't write the refusal, it tries to give the claim back and answers `transient`. When only the connection was lost and the refusal is stored after all, the manager's copy gets that refusal and a new command pays.
The stored message is read by the cashier and by a manager, so it says what happened and not who is reading: "The login that sent this refund may not refund. Nothing was paid back. A manager must make the refund again."
A refused command id stays refused, also for a manager. The refund id stays free, so a manager's new command for it runs normally.
The command table holds no refund id. The same refund under a new command, while the first one runs without a row, is therefore refused although the first still pays. A till makes a new command for a refund only after the first was refused, and after this change such a command can't pay. When the process dies between the claim and the stored refusal, or the store can write neither the refusal nor the release of the claim, the command stays `in_progress`. After two minutes a manager's resend of it runs and pays; a login that may not refund keeps getting `in_progress`, and no list shows the command. The fingerprint stored with a refusal is that of the refused copy, so a manager's copy with other contents under the same id gets `idempotency_mismatch`. The till resends a refund unchanged.

## Amendment — 2026-12-26 — receive a parked refund's goods

`tally-ledger-resolve <commandId> receive` runs only the goods steps of a parked refund (#1972). Until now they ran only on the way to a payment, so a refund that `resume` may not pay could never have its goods recorded, and `apply` and `unbaseline` need them recorded. The goods steps exist once and are shared with a refund run.
It takes the order's refund lock, reads the row again under it and checks the lock before each Medusa step. It asks about goods returned meanwhile exactly as `resume` does. It does not look at the register session, the payments, or refunds and credits made elsewhere, because it moves no money; `resume` and `apply` still make those checks.
It never removes the refund's record or releases its command, also when Medusa refuses the return: somebody may already have paid the customer by hand. A return it began and cancelled is taken off the row, and a row that still names a return that is gone (cancelled, deleted or missing) is cleared by the next `receive`, which begins a new one if the units still fit on the order. It does so only when that return brought nothing back. The received units decide, not the return's status: Medusa can delete a return with received units or ask for it again, and its units stay in stock. When all of the refund's units came back on it, `receive` and `resume` record the goods from it and receive nothing again. For a return made in Medusa Admin the received units decide as well: `return <returnId> same` takes it when those received since the refund began, less those other till refunds recorded, cover every line of the refund, whatever its status and also when it was deleted, and nothing is received again. A return that is complete or deleted, and on which nothing was received or asked for since the refund began, isn't named, but a manager can still name it, and then all its units count, older ones too. When several refunds share a return, the time tells whose unit is whose: a refund that recorded its goods is given the oldest units between its start (less the same five minutes) and that moment, then the oldest others. That moment and the receipts are both written with Node's clock, so a difference with the database's clock doesn't matter there. Medusa doesn't store more, so a unit that belongs to no till refund can be taken for one refund's, and that refund's real unit then counts for the next. The units are the sum of the return's confirmed receipts, damaged ones included. A live return with receipts but too few units asks for those that are still missing; one that was deleted can't receive them any more. When only some of the units came back on the refund's own return, both park with `goods_returned`; on a deleted return the rest can't be received any more, so no command can record that refund. `resume` clears nothing: it parks and names `receive`. When the goods are recorded, the command stays parked with step `refund` and its reason, except `goods_returned`, which no longer applies.
Medusa accepts a return request for more units than are left once the others were received. If somebody receives those units in Medusa Admin while `receive` starts its return, the goods check before the receiving stops it. The refund's own return then stays requested, and `return <returnId> same` cancels it.
Two Medusa refunds for one part and a refund on another payment of the sale still can't be recorded (#2001), nor can a refund that exists only at Stripe (#1975). A server stop inside Medusa's own confirm can count a unit twice or never (#2000).

## Amendment — 2026-12-27 — a manager ends a parked refund in the store

A parked refund whose goods were refunded another way could never be cleared: the store kept it listed, and its units and money kept counting as refunded for the till (#1985). `tally-ledger-resolve <commandId> end <who> <reason>` ends one that moved nothing. No goods are recorded, no unit came back on its own return, and no part of its money was started or recorded. A run commits the start of a part before it calls the provider, so `end` needs to ask no provider.
Under the order's refund lock it reads and locks the command and the refund row again. It cancels the refund's own unreceived return first, then deletes the row and stores the command's refusal in one transaction. If the process stops in between, the return is cancelled and the refund still parked: `end` finishes it, and `resume` parks without paying. The other order could free the units while a return for them is still open.
The row is deleted and gets no new status, because every reader of `tally_refund` counts a row's units and money as refunded or in flight. The command keeps the trace: `needs_admin_reason.ended` holds who, why, when and the row as it was. The stored result is `rejected` with `released: true` and `platformCode` `TALLY_ADMIN_REJECTED`; the name and the reason are not in it, because the till shows its message to a cashier.
Money that Medusa shows and no till refund or baseline records blocks the end, because it may be this refund's. If something outside the refund took units of its lines, that may explain the money: `end` then names it and asks for `other-money`, and prints how to record it. It can't tell which of the two it was. A Medusa Admin return that was received and then deleted counts as such a return, unless it belongs to an exchange or claim.
Ending a refund frees money the till can pay again, so `end` first asks whether the customer may have this money already. It refuses on a credit line added since the refund began, on a till refund begun since then that isn't a plain goods return, on a refund in Medusa made since then that belongs to such a till refund begun earlier or that a baseline records, and on a refund in Medusa that nothing records, even when other goods explain it. It asks on till orders and web orders alike: on a web order the next till refund can baseline unrecorded money by itself, and on a till order the baseline command that `end` prints does the same, so nobody would be asked again. `end` doesn't compare the order's balance, as `resume` does. A new refund is checked against the order's lines and money at its first attempt, but not at all once one line of the order, whichever it is, has more units returned in Medusa than till refunds took; a replacement sent in Medusa Admin without a return isn't noticed then. That check is older than `end`. The refund's own return is no proof that its goods are accounted for, because `end` cancels it; another return in Medusa has to hold them. A manager who has made sure of that, or knows the money was for something else, adds `other-money`; what was found is kept in `needs_admin_reason.ended`. The word skips only this question. Money paid at the payment provider and unknown to Medusa isn't seen, because `end` asks no provider.
There is no end for a refund with received goods. Medusa can't take back a received return, and freeing the refund's money would let the till overpay the last unit. Ending a refund on the till still tells the store nothing.

## Amendment — 2026-12-30 — an interrupted refund on an order the till can't refund any more is parked

The rule under "A crash or timeout" has an exception. When the till sent a refund again that had begun and been cut off, and its order could no longer be refunded at the till (a web order canceled in Medusa Admin meanwhile, for example), the answer was "still in progress" for good: the first check of the order refused it before the retry could take the claim over, and nothing parked the row (#2019).

A resend by a login that may refund now takes the order lock, then the stale claim after the usual two minutes, and reads the row and the order again. If the refund is applied by then, or the order can be refunded again, it changes nothing and the answer stays as it was. Otherwise it parks the refund as `needs_admin`. It never pays, returns or receives anything, and never takes over a claim that is still running. A login that may not refund still only reads how the refund stands.

The park uses the reasons that exist. A sale with a payment the plugin does not refund through is `payment_provider`; on such a sale it is `refund_unrecorded` instead when Medusa shows more refunded than the till recorded, and `session_closed` when the register session no longer takes money. A part whose money was started and not recorded is `money_unconfirmed`, a park that had not reached the ledger is `park_unrecorded`. Any other, a canceled order with a closed session among them, has no reason word, only the message. There is no new contract version: tills already know a parked refund.

`resume` can't begin a return on a canceled order. Such a refund is ended with `end`. When Medusa shows the refund it made at the cancellation, that one is recorded with `baseline … hand-made` first, and `end` then takes `other-money`. If its goods came back or its money was started, `end` refuses, and it can stay parked for good; the README says how the customer is settled then.

## Amendment — 2026-12-30 — a cancelled fulfillment asks a manager

Medusa puts the units of a fulfillment back into stock when it is cancelled, and leaves them on the order as units the customer still has. A refund that was cut off and continued after that began its own return and added the same units again (#1987).

A continued refund therefore also looks for fulfillments of its order that were cancelled since it began, five minutes of clock difference allowed as for returns, and that hold stock-managed units of its lines. It parks as `goods_returned` and names them. A cancelled fulfillment has no countable units: Medusa doesn't say which unit of a line it was, so it always asks, like an order edit. `other` records that all of this refund's units are part of another fulfillment that still stands. `same` is refused, because the refund would take the fulfillment for a return.

The way on is `end`. A return in Medusa Admin would put the units into stock again, so `end` names an order edit instead, and says that later refunds of the order may have to go through Medusa Admin after it.

When only some of the refund's units are in a fulfillment that still stands, those are returned in Medusa Admin without a refund, unless another return already holds them, and the rest is settled there before `end`.

What stays open:

- The first attempt of a refund isn't checked.
- Once the refund's own return is received, a cancelled fulfillment isn't seen, whichever came first and whether the refund or somebody in Medusa Admin received it.
- A fulfillment cancelled by itself through the API, not through its order, moves no stock in Medusa. The refund asks all the same, and its message says the units are back.
- An `other` noted for a fulfillment by mistake can't be taken back, because `same` is refused.

## Amendment — 2026-12-30 — shipping and payments added after the sale

Where decisions 3 and 5 and rulings A, B and E say "the order's shipping" and "the payment", they mean the shipping sold with the order and the payments that paid the sale (#2180).

- **Shipping sold with the order.** On a till order: a method that was on the order's first version. On any other order: also one that is not younger than the payment that paid it, so the shipping of the store's own checkout counts. A method that belongs to a return, an exchange or a claim never counts.
- **Payments of the sale.** On a till order: every payment taken on a card reader, and the oldest other one, unless the reader took every tender that has an amount and cash rounding wrote off no rest. (A rest written off is recorded in the store as a payment, so it is that oldest other one.) A sale whose exact total is 0 has none; a cash sale rounded down to 0 has the rest that was written off. On any other order: its oldest payment.
- **Added later.** A refund that asks for more shipping than is left of what was sold is refused `order_state` with `{ reason: 'shipping_added_later' }` when the order has shipping added later. It is refused before any money moves. Other checks can answer first: a refund made outside the till, nothing left to refund, more units than are left, or, for some goods, `money_drift`. On an order that isn't from a till, the record of an earlier Medusa Admin refund can be written first. A manager refunds it in Medusa Admin, on the payment that paid for it. While shipping added later isn't paid, a refund of goods that gives money back is refused `order_state` with `{ reason: 'added_not_paid' }` (#2252). One of an extra amount only, which includes the sale's own shipping, is still made. The exception is a sale with a card refund that was undone (`refund-failed`) and not paid back in full: while shipping or a product added later isn't paid, an extra amount above a limit is refused in the same way, with or without goods. The limit is the undone amount that isn't paid back yet, less what is still unpaid on the additions, and never less than what the order's balance shows as owed to the customer. The sale's own shipping and returned goods are outside it. Extra amounts at the till and refunds of the sale's payments in Medusa Admin after the undoing count as paid back. The message names the limit. Accepted limits: when the order owes the customer money for another reason, the balance raises the limit by it, so an unpaid addition can go unnoticed; any other payment added in Medusa Admin counts towards the additions, also one that was refunded again; a refund of the sale's payments in Medusa Admin for something else counts as paid back too, so when the sale's own shipping was also refunded the limit can be lower than what is still due, and when the customer doesn't have to pay for the addition a manager refunds the rest in Medusa Admin, from the payment's own menu, after the till has paid its part, and the message names what is open beyond the limit when something is, and says when nothing is open any more (#2313); money given back before the undoing doesn't count as paid back, so the message can name more than is still due; such a refund also covers the addition, as far as the money still due to the customer goes, and when more was added the order keeps asking for the difference; a refund begun before the addition and finished after it isn't checked again.
  On a till order without an exchange or a claim, a sold product is raised only if its line was there in version 1 and its current quantity is higher than it was then, or its current unit price is higher than the price it was sold at (#2307). While the increase is unpaid, the till refuses a priced refund that includes goods and pays more than zero with the same `added_not_paid` answer as for unpaid added shipping, but the increase neither holds up a refund without goods nor counts towards the limit on an extra amount after an undone card refund. When the order is out of balance, only an unpaid added product or unpaid added shipping replaces `money_drift` with `added_not_paid`, because paying for a raised quantity or price alone can still leave the order out of balance.
- **What still looks at every payment.** Going on with a stopped refund and ending one look at all payments of the order. Pricing a refund looks for money paid back outside the till only on the payments of the sale.
- **Accepted limits.** A product added in Medusa Admin and paid there makes the order and the sale's payments differ. A till order without an exchange or a claim then follows decision 5's bullet on products added later (#2227); other orders keep the answers they had. An unpaid added product inside the tolerance of decision 5, which grows with the number of lines, doesn't stop a refund: the till then refunds, and can give that much less. When a sold product's quantity was also changed in Medusa Admin, or a failed card payment of the sale was replaced there, and the added product came back, the order is priced over all its lines, as before. Settling the addition doesn't help an order that doesn't fit its money for another reason, such as a raised quantity nobody paid: the goods are then refused with `money_drift`. A refund that began before the addition is continued without the check for an unpaid addition, and one that is parked with its goods back can hide the debt from the next refund. When the sale's own card payment failed and was replaced in Medusa Admin, the amount it never captured is still left out of what counts as owed for the addition, so after a return outside the till the addition itself, paid or not, is then paid from the sale. When a card payment failed after the order was made and the customer then paid another way in Medusa Admin, that later payment isn't the sale's: the till never refunds it, and it is refunded in Medusa Admin. When nothing else of the sale was paid, the till refuses the goods with `nothing_to_refund`. When another part of the sale was paid, a refund that doesn't fit the order's money is refused (`money_drift` or `amount_mismatch`); while the failed payment is still open on the order, goods can be refunded up to the part that was paid. A stopped refund can't be ended by a baseline while Medusa Admin has paid back a payment that isn't the sale's own (#2001).

## Amendment — 2027-01-02 — web orders part-paid with store credit

The till refunds such an order when every item still on it comes back. Nothing changes for an order without store credit, and a till sale never follows these rules.

- **What counts as back.** For each line, the larger of two counts: the units refunded at the till before, and the units received or dismissed in Medusa. The units of this refund are added to it. Every line must then be back in full. Otherwise a refund that moves money is refused `order_state` with `{ state: 'store_credit' }`.
- **What has to be settled first.** A return that is only requested in Medusa Admin is refused with `{ reason: 'return_requested' }`, and an order where another payment still holds money with `{ reason: 'other_payment' }`.
- **What the refund pays.** The price of the units coming back, at most the money left on the payment less the shipping and the extra amount asked. When the cap applies, the reduction is spread over the lines as for an earlier goodwill refund. If the payment holds less than the shipping and the extra amount, the refund is refused.
- **What stays open.** Add the money left on the payment after this refund and the store credit not given back yet. Take off what the customer keeps: shipping that isn't refunded, deductions, and goods that aren't back. The rest stays open: as store credit up to the store credit not given back yet, and anything above that on the payment.
- **Nobody is surprised by it.** The quote answers both figures, `openStoreCreditMinor` and `openPaymentMinor`, and the command has to send them back (version 2 only). Missing figures are refused `order_state` with `{ state: 'store_credit_open' }`, and the message names the amount. Different figures are refused `amount_mismatch`. On an order without store credit, a figure above 0 is refused.
- **After a stop.** When a stopped refund's goods came back in Medusa Admin, the amount the command line shows as owed leaves out the store credit that stays open.

The plugin never gives store credit back. A manager does that in Medusa Admin.

Limits:

- When only some of the items come back, the refund is made in Medusa Admin.
- A gift card used as store credit at checkout is treated the same way.
- Shipping or a positive extra amount needs the goods received first, as for every web order.
