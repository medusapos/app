# Medusa POS plugin

Medusa 2.25 plugin for `POST /tally/v1/commands` to ingest POS orders exactly once.
This is a standalone npm package outside the pnpm workspace.

## Install

Requires a Medusa 2.25 backend, 2.25.9 or newer (`@medusajs/framework` and `@medusajs/medusa` peer dependencies at `>=2.25.9 <2.26.0`) and Node `>=22.22.0`.

In the store's backend directory, run:

```sh
npm install @medusapos/medusa-plugin
```

Add this entry to the `plugins` list in `medusa-config.ts`, keeping any existing plugins:

```ts
plugins: [{ resolve: '@medusapos/medusa-plugin', options: {} }]
```

Then run:

```sh
npx medusa db:migrate
```

Restart the backend. Optional `options` (`salesChannelId`, `locationId`, `shippingOptionId`), till setup, and running more than one Medusa instance are covered in the [quickstart](https://github.com/medusapos/app/blob/main/docs/QUICKSTART.md).

### Clocks

Every Medusa server and the database server must take their time from one source, for example NTP. This is a requirement, not advice. Refunds, returns and card payments are matched by when they happened, and those times come from different machines. The plugin allows for a small difference: five minutes for a return received in Medusa Admin, one minute for a refund. Between the database and Stripe, the margins are one minute fast and two minutes slow. With a larger difference, a parked refund can be told that its goods are back when they aren't, or the other way round.

## Card readers

In Medusa Admin, open the Store settings page to choose the default card reader, tick the readers tills may use (none ticked allows every reader at the location), or lock checkout to the default reader. Saving replaces the reader settings from `medusa-config` for this store; choose **Use the plugin options** to restore them.

`POST /tally/v1/payment-outcomes` tells the till whether a reader payment was captured, failed, or is still unknown. For a failed payment it also says whether the hold was released. The answer to a sale names its failed card payments too, also when the till sends the sale again because the first answer was lost. An answer that plugin 0.9.0 or older already saved without that note stays as it is. The outcome can be up to 15 minutes behind Stripe. The plugin follows an open hold for 30 days. If Stripe took the payment in full after all, the plugin records the capture in Medusa and writes a log line: check whether the customer also paid another way. If Stripe received another amount, for example because somebody captured a part of it by hand, the plugin records nothing and logs a warning at each check. Settle such a payment in Stripe and in Medusa yourself. That doesn't end the check: the amount Stripe received stays another one, so the sale stays out of the till's figures and the warning comes back every 15 minutes. For an unconfirmed payment the till keeps hearing `unknown`. For a failed one it keeps hearing `failed`, and the check stops after the 30 days. Don't press Capture in Medusa Admin for it: Medusa then records the full amount, whatever Stripe received. An unconfirmed payment is one whose capture got no clear answer, or one not marked failed where Stripe received another amount. It has no 30-day limit: the check, and a sale the till sends again, compare it with Stripe until Stripe reports the full amount or a released hold, also when Medusa already has the capture. Until then the till hears `unknown`. The check runs only while the `terminal` option is set. A payment that plugin 0.9.0 or older already marked as captured isn't compared again: if a part of it was captured by hand at Stripe before the update, the till hears `captured` for the full amount. If the store stopped after Stripe took the money and before Medusa had recorded all of it, the next check that is at least 10 minutes later, or a sale the till sends again after that time, finishes the record: it replaces the unfinished capture in Medusa, or adds the missing payment to the order. When the order already has its full amount without this payment, for example because somebody marked it as paid in Medusa Admin, nothing is recorded or captured, and a person must decide (see “Card payments that need a person” below). When it finishes the record, Medusa emits `payment.captured`, also when it already did so for this payment. If Medusa refuses to record a payment that Stripe received in full, for example because it was cancelled in Medusa, the till's answer stays as it was (`unknown`, or `failed` for a payment marked as failed), and the log says at each check that a person must look at it, for a failed payment for 30 days. A part of a payment captured in Medusa Admin is not reported to the till as captured. Some cases leave the Medusa order wrong. Two are named here, the others under “When the order ends up wrong” below. If goods were returned before a late payment was recorded, Medusa can show money owed to the customer that isn't owed: don't refund it again. If an earlier plugin version marked a payment as captured although Medusa had not booked it on the order, the order stays unpaid in Medusa, and no later check books it.

### Card payments that need a person

Sometimes Stripe took or holds a card payment that Medusa never recorded, and the order has its full amount without it. Nothing is recorded, captured or refunded then. The log says so at each check, with the order, the payment and the commands below. Look at the payment in Stripe first, then run one of them from the store's directory:

```
npx medusa exec node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-terminal-resolve.js <clientPaymentId> end <who>
npx medusa exec node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-terminal-resolve.js <clientPaymentId> record <who>
```

| What happened | What to do |
|---|---|
| The order was marked as paid in Medusa Admin for this card payment, that still stands, and Stripe has the money | `end` |
| The same, but Stripe only holds the money | Capture it in the Stripe Dashboard first, then `end`. After `end` alone the money is never taken, although the order says paid |
| The customer paid by card and again another way, both payments still stand, and Stripe has the money | Refund the card payment in Stripe yourself, then `end` |
| The customer paid another way, that payment still stands, and Stripe only holds the card payment | `end`. The hold runs out by itself. If Stripe takes the whole amount after all within 30 days, it is recorded and the log says so |
| The other payment, or the mark as paid, was given back since, and the customer kept the goods | `record`: the card payment is then the only one for the goods. When Stripe only holds it, this charges the card. Medusa's figure for money owed is wrong afterwards, see below |
| The other payment, or the mark as paid, was given back since, and the goods came back | When Stripe has the money, refund it in Stripe yourself, then `end`. When Stripe only holds it, `end`: there is nothing to charge. If somebody handed the customer cash for the mark, see below first |
| Stripe shows the payment as incomplete: it has not taken the money and doesn't hold it | `record`: it charges nothing then and closes the payment as failed. If the order was marked as paid for this card payment, or the other payment was given back since, the customer can still owe money that Medusa doesn't show: work it out as described below |
| The card payment belongs on the order as well | `record`; when Stripe only holds it, this charges the card |

- `end` changes nothing in Medusa. When Stripe has the money, the till counts the payment as captured. When Stripe only holds it, the till counts it as failed.
- `end` works whether or not the order has room for the payment by then. It is refused when the order has the payment already (the next check settles a payment that is on the order in full), when Stripe received another amount than the order expects, and while the payment is still in progress at Stripe.
- When somebody captured only a part of the payment in Medusa Admin, neither command nor a check settles it. Capture the rest in Medusa Admin as well; the next check then settles it. When the order was also marked as paid for this card payment and still is, Medusa then counts the money twice: a 10.00 order shows 20.00 paid and 10.00 owed to the customer. Nobody owes that, so don't pay it out. When the mark was given back since, or goods came back, work out what is owed as described below. If Medusa Admin refuses the rest because an earlier try at it was interrupted, neither a check nor a command can settle the payment: it stays in the log, the order shows only the first part, and the Stripe Dashboard shows what was really taken. Don't charge the customer again without looking there.
- Both commands change nothing when Stripe received another amount than the order expects. (Nothing received because the hold ran out doesn't count: the payment then ends as failed.) Settle the difference in Stripe and Medusa yourself. A payment that waits for a person keeps waiting, and the till keeps hearing `unknown`.
- `record` can end with "not recorded yet" when Medusa or Stripe failed in between, and it is refused while Medusa's own record is younger than 10 minutes and may still be running. The payment then still waits for a person: run `record` again ten minutes later.
- Both commands say that the payment "is not waiting for a person" when a check has settled it already: the order has the payment, or the hold at Stripe is gone.
- No check takes or records a payment that waits for a person, whatever changes on the order. Only `record` does. That has a cost: an order edited upward no longer settles a payment Stripe already took by itself. Run `record` then, but not when the order was marked as paid for this card payment and still is: `record` would count the money twice, so run `end` and collect what the added item costs. When Stripe only holds the money, Medusa cancels the hold as soon as an item is added, and the next check marks the payment as failed: what the change added stays unpaid on the order. The card was never charged then. When the order was marked as paid for this card payment, or the other payment was given back since, the customer can owe more than what the change added, and Medusa doesn't show it: work it out as described below. The same holds when the hold runs out by itself.
- After a refund of the other payment in Medusa Admin without a return, `record` leaves a wrong figure, because such a refund lowers the order's total: a 10.00 order can show 20.00 paid and 10.00 owed to the customer. Don't go by that figure: work out what is owed as described in the next point. After `record` the card payment can be refunded in Medusa Admin.
- What is owed, whatever Medusa shows: what the customer really paid, less what they really got back, less what the goods they kept cost. If something is left, the customer gets it back. If the result is below zero, the customer owes that amount.
  - The card payment counts as paid once Stripe has the money. Cash or another payment the customer made counts too, also when it was recorded with "Mark as paid".
  - Marking the order as paid for this card payment is not a second payment, so it doesn't count. Giving that mark back counts only when somebody handed the customer money for it, and then only that money.
  - An example: a customer paid 10.00 by card and 10.00 another way for goods of 10.00, and kept them. When they got the other 10.00 back, nothing is owed. When they got only 4.00 of it back, they are still owed 6.00 (10.00 if the 4.00 was a discount).
- Giving back the mark as paid for this card payment in Medusa Admin moves no money. If somebody also handed the customer the whole amount in cash for it and the goods came back, don't refund the card payment as well. When Stripe has the money, only run `end`. When Stripe only holds it, capture it in the Stripe Dashboard first, then `end`: otherwise the customer got cash for a payment that was never taken. When Stripe has no money, the customer owes that cash. None of this is about cash the customer paid themselves: the table applies to that.
- When only some of the goods came back and the other payment, or the mark as paid, was given back in full, use `record`, not `end`. Then work out what is owed as above and refund that amount of the card payment in Medusa Admin. An example: a customer paid 10.00 by card and 10.00 another way for two items of 5.00, got the other 10.00 back and returned one item. They are owed 5.00. Medusa Admin suggests 10.00 for the refund: enter 5.00. What Medusa still shows as owed after that isn't owed.
- Nobody is asked when such a refund comes before the first check finds the payment. The order has room for the payment then, so the check records it, and money that Stripe only holds is taken from the customer's card. Medusa's figure for money owed is wrong afterwards in the same way as after `record`. If the card shouldn't be charged, cancel the hold in Stripe before the next check, which comes at most 15 minutes later.
- Refund the card payment in Stripe only, while it waits and after `end`. The till can't refund this order while the payment waits or after `end`: Medusa's figures and the till's no longer agree, so it says that an administrator must do it. Medusa may still show the payment as partly captured. Don't use its Capture button: it puts the card payment on the order as `record` does, and charges the card if Stripe only held the money. Don't use its Refund button either: it sends the money back at Stripe and also counts as a refund on the order, although the order never got the payment. When the whole payment is refunded there while it still waits, run `end`, not `record`: after `record` Medusa shows money owed to the customer that isn't owed. If such a refund fails at Stripe, the refund check reports it: pay the customer back in the Stripe Dashboard, and the next check finds both sides equal. If the card payment was refunded in part in Stripe as well, the check reports that part too, and `apply-stripe` refuses it, because the order never got the payment.
- The refund check can report a refund that is in order. When Medusa has no capture at all for the card payment (Stripe's answer was lost, or the hold was captured in the Stripe Dashboard), a refund in Stripe is reported: the till says "Stripe refunded more than the store recorded" with 0.00 for the store, and the log says `stripe_more`. It stays on the list: `apply-stripe` refuses it and there is nothing to put right. Compare the payment in Stripe once and leave it.
- A payment marked as failed never waits here. If Stripe took it after all, it is recorded even when the customer paid again, and the log says to check for that.

**When the order ends up wrong.** The plugin compares the order's money with the till's own total or the highest total the order has had since, whichever is larger. In these cases that isn't enough:

- An item was added in Medusa and taken off again, or the order had an exchange or a claim, and somebody then marked the order as paid for this card payment. The highest total leaves room, so the card payment is recorded on top. Medusa then shows money owed to the customer that isn't owed. Compare with Stripe before you refund anything.
- Somebody presses Capture or marks the order as paid in Medusa Admin at the very moment of the check. The order can get the payment twice.
- An order with two such card payments was marked as paid for one of them, and two servers check it at the same moment. Both payments can be recorded.
- Somebody captures a part of a held payment in the Stripe Dashboard within the same milliseconds in which the plugin captures it. Medusa and the till then count the full amount, although Stripe took only the part.

## Develop

Run from this directory:
```sh
npm ci
npm run typecheck
npm run test:unit -- --maxWorkers=2
npm run test:integration:modules -- --maxWorkers=1
npm run test:integration:http -- --maxWorkers=1
npm run db:generate
npm run build
```
Module integration tests need local Postgres; set `DB_HOST`, `DB_USERNAME`, and `DB_PASSWORD`.
The test helper defaults to role `postgres`; use `DB_USERNAME=claude` if that is your local role.
Set `MEDUSA_DISABLE_TELEMETRY=true` and `XDG_CONFIG_HOME=$PWD/.medusa/xdg` for Medusa commands.
HTTP integration tests boot the apps in `integration-tests/app` and `integration-tests/plugin-app`
and create/drop their own temporary databases; they do not use the dev store.
For `npm run test:integration:http`, CI uses random ports; outside CI each checkout gets its own block of 4 ports (in 40000–47999, one per jest worker, so at most 4 workers), printed at the start of the run, and setting `PORT` overrides it. A port held on 127.0.0.1, ::1, 0.0.0.0 or :: stops the run before any test, naming the port and each busy address. Running `jest <spec>` directly (without the npm script, so without `TEST_TYPE`) skips the port block and this check.
The HTTP test script builds the plugin first so `plugin-app` loads its published output.
Medusa runs every migration it has not run yet, in the order of their names and not by when they were written.
A new migration dated before `Migration20270105150000` therefore must not use `left_out` or `late_payments` of `tally_register_closure`: on a new store it runs before the columns exist.

## Running more than one Medusa instance

More than one Medusa instance requires a shared locking provider: Redis (`@medusajs/medusa/locking-redis`, below) or
Postgres advisory locks (`@medusajs/medusa/locking-postgres`, provider id `locking-postgres`). The plugin serialises stock updates through
Medusa's locking module, and its default in-memory provider only locks inside one process, so concurrent sales on
two instances can lose stock updates and oversell (`integration-tests/http/stock-lock.spec.ts`). While the in-memory
provider is active, the `tally-locking-check` job logs a warning once at startup; the plugin still starts. After
switching to `locking-postgres`, run `npx medusa db:migrate`: it ships a migration that creates its `locking` table
(`@medusajs/locking-postgres/dist/migrations/Migration20241009222919_InitialSetupMigration.js`).

```ts
modules: [{ resolve: '@medusajs/medusa/locking', options: { providers: [{ resolve: '@medusajs/medusa/locking-redis',
  id: 'locking-redis', is_default: true, options: { redisUrl: process.env.LOCKING_REDIS_URL } }] } }]
```

## Command endpoint

Register the plugin in the tester's `medusa-config.ts`:

```ts
plugins: [{
  resolve: '@medusapos/medusa-plugin',
  options: {
    // Optional: salesChannelId, locationId, shippingOptionId
  },
}]
```

Run `npx medusa db:migrate`. Add the hosted POS origin to `STORE_CORS`, `ADMIN_CORS` and
`AUTH_CORS`. Have a shipping option at the POS stock location on the POS products' shipping
profile, or set `shippingOptionId`.
The optional `salesChannelId` and `locationId` select the POS sales channel and stock location.
Sign in as a Medusa admin user through `/auth/user/emailpass` and send its JWT as
`Authorization: Bearer <jwt>` (an authenticated admin session is also accepted).

Send `POST /tally/v1/commands` with `X-Tally-Protocol: 1` and JSON
`{ commands: CommandEnvelope[] }` containing 1 to `MAX_COMMANDS` commands: `order.create`,
`order.refund` or one of the five register commands (see [Registers](#registers)), each in a version that `/info` lists.
`MAX_COMMANDS` and `MAX_BODY_BYTES` (`src/api/tally/v1/commands/process.ts`) are the contract's limits. The endpoint parses only `application/json`; a body of any other content type isn't read and gets a `400`.
Every envelope includes `id` (1–64 characters), `type` (one of the seven command types), `version`, object `payload`, string `createdAt`
and `deviceId`, and a safe integer `attempt` of at least 1.
A `200 { results: CommandResult[] }` returns one result per command in the same order:
`applied`, `duplicate` with the original `serverRefs` and warnings, or `rejected`.
Reusing an id with a different payload rejects it with
`idempotency_mismatch`; a stored rejection replays as rejected.
A recorded `order.create` id answers its recorded result before version, shape, bounds and fiscal checks; string bounds are email 254 and other strings 255 (customerId 64 and sessionId 36), with no NUL allowed before replay.
`invalid_payload` rejects a malformed payload shape before claiming, with the validation errors in the message. The shape is strict: a field the command's declared version doesn't know is refused by its path (for example `lines[2].discountMinr`), and the keys of a register command's `counted` and `tillExpected` must be `cash` or `external` (ADR 0012). For a register command, it also rejects what the current state refuses after the claim: an unknown session, a missing or already-voided void target, an id that belongs to another session, or a closure whose `registerId` isn't its session's drawer. Neither kind is stored in the ledger, so a resend is checked again.
`store_configuration` rejects a sale the store can't take yet, before any write. Examples: no sales channel, no stock location or address, a `payload.locationId` or plugin option `locationId` that names no stock location or one not assigned to the sale's sales channel, no shipping option at the location for the products' shipping profile, or a sale that mixes shipping profiles. The message names what to fix, it isn't stored, and the same command applies once the store is fixed (ADR 0004). When the sale resumes an order a crashed attempt already started, the same failures are a transient `503` instead, because writes have already happened.
`unsupported_currency`, like `store_configuration`, isn't stored, so the same command can apply once the store is fixed.
`unknown_variant` is stored: a line whose variant or product is deleted, whose product isn't published, or whose product isn't in the sale's sales channel stays rejected even if the product is published or added to the channel later.
An unsupported version is a per-command `unsupported_version` with `error.data` naming the highest supported version (`orderCreate`, `register` or `orderRefund`; `order.refund` accepts versions 1 and 2).

- `400`: unsupported protocol (`{ code: 'unsupported_protocol' }`) or invalid envelope.
- `401`: no valid admin authentication.
- `413 { code: 'batch_too_large', maxCommands: MAX_COMMANDS, message }`: more than `MAX_COMMANDS` commands; `413 { code: 'body_too_large', maxBytes: MAX_BODY_BYTES, message }`: a JSON body over `MAX_BODY_BYTES` bytes. Nothing is claimed; split the batch and resend.
  The parser reads and discards the whole oversized upload before it answers, so put a proxy body limit in front of the store to stop large uploads early.
- `409 { code: 'in_progress', id }`: this command is already being processed.
- `409 { code: 'needs_admin', id, reason, message }`: this `order.create` or `order.refund` is parked for an admin (#545).
  `reason` and `message` come from a fixed table (`commands/needs-admin.ts`), never from the stored admin detail. A sale
  always answers `admin_check`. A refund answers its stored reason, and an unknown or missing one answers `admin_check`.
  `session_closed` (the till's "Not paid") is sent only when, at answer time, its `tally_refund` row has neither
  `money_started_at` nor `medusa_refund_id` and Medusa's payment shows no refund that the till rows do not record;
  otherwise it answers `money_unconfirmed`. Old tills read it as any `409`. Once an admin resolves the command, the same
  resend gets its result.
- `503 { code: 'transient', id, message }`: execution failed; its claim is released for retry.

A `409` or `503` stops the batch at that command. Retry the whole batch; earlier
completed commands replay as duplicates. Network errors, `5xx`, and `429` are also
retryable. Preflight `OPTIONS` needs no authentication; CORS uses `ADMIN_CORS` and
allows `Authorization`, `Content-Type`, and `X-Tally-Protocol`.

Version 2 (TallyUI ADR-062) adds discounts: `lines[].discountMinor` (the line's discount in its
own tax mode) and `discountMinor`, their sum; both positive when present. Version 2 without
`discountMinor` is `invalid_payload`. Each discounted line gets one code-less Medusa line-item
adjustment, "POS discount", in the line's tax mode, so tax is charged on the discounted amount.

Version 3 (TallyUI ADR-065) adds optional fields:
- `display` and `taxByRate`, both or neither: the receipt's own figures, stored as sent in `tally_pos_totals` v2 as the fiscal record (ADR 0012);
- `sessionId`, the register session, stored as `tally_session_id`;
- `customer.customerId`, the Medusa customer. When that customer exists, the order uses it without the till's email; otherwise the order uses the till's email as before. `tally_customer_id` is stored either way.

At every version, `cashRoundings` accepts up to 16 signed entries, each with a non-empty `paymentId`. Region metadata `tally_cash_rounding_increment` must be `"0.05"`, `"0.10"`, `"0.25"`, `"0.50"`, `"1"`, `"5"` or `"10"` (nearest). A sale with entries is refused with an unstored `store_configuration` if the region offers no whole increment of at least two minor units, or if the magnitude of any entry or of their signed sum reaches or exceeds the increment. Unknown or repeated payments and a negative exact total are stored `cash_rounding_invalid` refusals. Medusa captures the exact total (the till's `totalMinor` minus the entries' sum) and records the entries in `tally_cash_roundings` and their sum in `tally_pos_totals.settlement.cashRoundingMinor`. From plugin contract 10, `order.refund` version 2 may carry a signed `cashRoundingMinor` (ADR 0026 decision 9; at version 1 the field is refused `invalid_payload` as unknown): only on the refund that takes every line's remaining quantity, only equal to the sum of the sale's `tally_cash_roundings`, and only once per order. Its `totalMinor` is then the exact money plus that rounding. Medusa refunds the exact money; `tally_refund.cash_rounding_minor` records the rounding, and `by_method`, `refunds` and the result's `totalMinor` include it on the rounded cash leg. When no cash entry of the split can take a negative rounding, it comes off the last entry that can take it whole, whatever its method, but never off a card reader's entry. If none can, the rounding is spread from last to first over those entries, taking each down to zero at most. Roundings are placed one at a time in stored order when that works. Otherwise, non-negative roundings are placed first, and when the entries that aren't a card reader's are together smaller than the magnitude of the net negative rounding, the missing cents move from the reader's entry to the order's own payment, as long as that payment still has the whole written-off amount left and the reader's entries can spare the cents. Otherwise the refund is refused `order_state` `cash_rounding_unpayable` (#772, #2219, #2237). A wrong value, a partial refund or an unrounded sale is refused `amount_mismatch` with `{ expectedRoundingMinor, requestedRoundingMinor }`; a second handback is `order_state` `cash_rounding_refunded`. A refund without the field (an older till) settles at the exact money.

`GET /tally/v1/info` returns the accepted versions as `{ "contracts": { "order.create": [1, 2, …], "register": [1, 2, …], "order.refund": [1, 2] } }`, with the same
authentication and CORS as the command endpoint.
It advertises `cashRounding: true` for tills that round cash legs (ADR-094).
It also returns `"taxRounding": { "granularity": "per_order", "mode": "half_away_from_zero" }`: the store rounds tax once per order, half away from zero, so the till computes tax the same way (TallyUI #309).
`/info` also carries `pluginVersion`, the installed plugin's package version (for example `"0.3.0"`), or `null` if it cannot be read.

## Order creation workflow

`runOrderCreate(container, command, options?, ledger?)` is exported from `@medusapos/medusa-plugin/workflows`.
The command endpoint passes `ledger` (the claim token and any top-ups a crashed attempt
applied) so stock top-ups are recorded on the command's ledger row (ADR 0003 amendment);
without it, nothing is recorded there.
It resolves Medusa data, validates with the pure planner, and runs `tallyOrderCreateWorkflow`:
draft → convert → collect the POS total → mark paid → fulfill → complete.
Each draft item is tax-inclusive per its line's optional `taxInclusive`, else the payload's `pricesIncludeTax`.
The payment collection uses `totalMinor` exactly, including when Medusa's unrounded
tax total differs; the result reports the rounded server total and any `total_mismatch` warning.
Payments use the system provider, which moves no money. Later failures compensate
the order and inventory; capture itself has no refund compensation.
Options `salesChannelId`, `locationId`, and `shippingOptionId` override the store/channel
defaults and the automatic shipping option; payload `locationId` takes precedence.
The automatic shipping option is the location's earliest one on the sale's products' shipping profile.
A sale's products may use at most one shipping profile (products without one are ignored);
otherwise it's a `store_configuration` rejection. An explicit
`shippingOptionId` must use the products' profile.
Stock never rejects an offline sale: availability is checked at the sale location, shortfalls
are temporarily added before the draft and taken back after fulfillment, with compensation.
Stock ends at original minus sold and may go negative. Each short variant gets an
`insufficient_stock` warning whose quantity is the shortfall, after any `total_mismatch`.
Replays trust only completed live orders with the same `metadata.tally_client_id`.
Half-made orders resume conversion, payment, remaining fulfillment, recorded stock take-back,
and completion on the same order, never cancelling or deleting it; resume errors throw for retry.
A stock refusal from Medusa is treated as a race and retried, never a rejection.
Known limit: a channel with several stock locations may reserve at another location than
the sale's; the dev store has one. See [the stock ADR](../../docs/adr/0003-offline-sale-stock.md).

### Automatic promotions and POS orders stored before the fix

A POS order keeps the till's figures: the store's automatic promotions are dropped from it
(#290). Admin draft orders still get them. A dropped promotion leaves no link from the order
to the promotion and no campaign budget usage.

Plugin releases up to 0.3.0 kept those promotions on POS orders. On a store with an active
automatic promotion, each POS order was stored below what the till charged, and Admin shows
the store owing the buyer the difference. **The plugin leaves those orders alone.** Correcting
a stored order is the store owner's accounting decision: an order edit, or a note against
the difference. There are three ways to find them (#295):

- **The ledger.** The sale's `tally_command.result` has a `warnings` entry with code
  `total_mismatch` whose `expectedMinor` is above `serverMinor`, usually next to a
  `figures_mismatch`. `result.serverRefs.orderId` names the order.
- **Admin.** A POS order that was paid in full at the till shows a pending difference in the
  buyer's favour.
- **The database** (read only). A POS order has `tally_pos_totals` in its metadata. It is
  affected when a live adjustment on one of its lines or shipping methods carries a
  `promotion_id`; the till's own adjustments never do.

```sql
SELECT DISTINCT o.id, o.display_id, o.created_at
FROM "order" o
LEFT JOIN order_item oi ON oi.order_id = o.id AND oi.deleted_at IS NULL
LEFT JOIN order_line_item_adjustment la
  ON la.item_id = oi.item_id AND la.deleted_at IS NULL AND la.promotion_id IS NOT NULL
LEFT JOIN order_shipping os ON os.order_id = o.id AND os.deleted_at IS NULL
LEFT JOIN order_shipping_method_adjustment sa
  ON sa.shipping_method_id = os.shipping_method_id AND sa.deleted_at IS NULL AND sa.promotion_id IS NOT NULL
WHERE o.deleted_at IS NULL AND o.metadata ? 'tally_pos_totals'
  AND (la.id IS NOT NULL OR sa.id IS NOT NULL)
ORDER BY o.created_at;
```

## Command execution

`executeOrderCreate(container, command, options?)` in `workflows/tally-order-create` fingerprints
and claims the command, then holds a Postgres session advisory lock for its `clientOrderId`
on a dedicated connection through the run and completion. It re-checks the claim token
after acquiring the lock, so an expired worker cannot start after a re-claim.
Outcomes are `result` (applied, duplicate with original references and warnings, or rejected),
`in_progress` (retryable 409), and `transient` (503 with the thrown error's message).
Failures release the claim for retry; a completed order is deduplicated on the next run.
The connection is always unlocked and released; a process crash drops the lock.

## Ledger module

The `tally_ledger` module stores commands in `tally_command` with columns `id`
(the client's UUIDv7 idempotency key), `type`, `fingerprint` (SHA-256 of canonical
JSON of `{ type, version, payload }`), `claim_token`, `status`, nullable JSON `result`, and
automatic `created_at`, `updated_at`, and `deleted_at` timestamps.
Statuses are `in_progress` (the default), `applied`, `rejected`, and `needs_admin`.
`claim({ id, type, fingerprint }, context?)` atomically inserts or re-claims an
`in_progress` command after a 120 s lease on `updated_at`, only for the same fingerprint.
It returns `{ claimed: true, claimToken, command }` on success, otherwise
`{ claimed: false, command }`. A concurrent release before the read raises retryable `CONFLICT`.
`complete(id, claimToken, result, context?)` validates a TallyUI `CommandResult`
with matching id and `applied` or `rejected` status, then writes only for the current token.
Invalid results raise `INVALID_DATA`; unknown ids raise `NOT_FOUND`; finished or lost claims raise `NOT_ALLOWED`.
Stored results are parsed with the same validator when returned by claim or complete.
`release(id, claimToken, context?)` hard-deletes only an `in_progress` command
with the current token. Stale tokens, finished commands and unknown ids are left alone.
See [the lease ADR](../../docs/adr/0001-command-ledger-lease.md).

`needs_admin`: a reclaimed `order.create` that finds its order in a state the recipe never creates (a refund, a partial
capture, a non-system payment provider or a canceled fulfilment) stops before any write. The row is parked with
`needs_admin_reason` (`{ orderId, clientOrderId, detail }`) and one error log line, `claim` never reclaims it, and the till gets `409 needs_admin`
(reason `admin_check`) on every resend. The script builds to `.medusa/server/src/scripts/tally-ledger-resolve.js` (checked after `npm run build`);
from the store's directory an admin runs `npx medusa exec node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-ledger-resolve.js <commandId> apply|reject [message]`:
`apply` (order fixed) makes the row reclaimable at once, so the next resend resumes it. `reject` first takes back any stock
top-up the plugin made for the sale and hasn't reversed (ADR 0003), then cancels the sale's live order with
`cancelOrderWorkflow`, then stores a `platform_error` rejection (`data.platformCode: 'TALLY_ADMIN_REJECTED'`) that resends
replay; a new command id for the same sale then creates a new order. If the take-back or the cancel fails (for example an
uncanceled fulfilment), the script logs it, exits non-zero and leaves the row `needs_admin`: clean the order up by hand and
run `reject` again, not `apply`: an `apply` would leave the cancelled order unmarked, and it would count next to the new one.
Cancelling the order by hand is fine: `reject` still takes back the plugin's top-up. See the ADR 0003 amendment of 2026-09-29.
`reject` marks the canceled order `tally_rejected`, and register figures skip it.

A refund command refused with `released: true` stays refused. The till makes a new command id for a new attempt.
A parked refund has no `reject` action. One that moved nothing can be ended with `end` ([Ending a parked refund](#ending-a-parked-refund)).

**A parked `order.refund`** (ADR 0026) carries `needs_admin_reason` `{ orderId, clientRefundId, refundId, step, message, reason? }`, where
`step` is where it stopped (`return`, `receive`, `refund`, `park` or `session`). Its `tally_refund` row records what already ran
(`return_id`, `received_at`, `money_started_at`, `medusa_refund_id`). `tally-ledger-resolve.js <commandId> resume` runs the missing
steps and applies the command. Before the receive and again before the money step, the plugin checks that Medusa shows no
more refunded on the payment than `tally_refund` records; if it does, the row parks with `reason: 'refund_unrecorded'`
before stock or money moves. A refund that continues after it was parked or interrupted also checks, before its money step, that the customer
hasn't been paid back another way since. If they may have been, the row parks at `step: 'refund'` with no `reason`: the goods are received, nothing is paid,
and the message names what it found ([Paying a parked refund again](#paying-a-parked-refund-again)).

**An interrupted `order.refund`** (#1518) appears under "interrupted refunds" in `tally-refunds.js list` with its command. After a crash it appears when the two-minute claim expires. If a run started by the till detects that it lost the order’s lock connection, its recorded refund is listed and ready to resume immediately. After a `resume` that lost its connection, or when another copy has taken the refund over, wait the two minutes. A login without the right to refund that resends a refund gets "still in progress" while the refund is unfinished, "needs a manager" when it is parked, and the recorded result once it is applied. When a run was cut off just before it stored its park or its result, the answer is "still in progress" first; the result follows after up to two minutes, the park once a manager resends the refund or runs `resume`. On an order that can't be refunded at the till any more, the result also needs a `resume`. When the order can't be refunded at the till any more, for example a web order that was canceled in Medusa Admin meanwhile, see [below](#interrupted-refund-order-refused). `tally-ledger-resolve.js <commandId> resume` takes the run over and finishes it on the same refund row, after the same repayment check as a parked refund. If Medusa won't start the return, for example because an order edit or another return, claim or exchange is still open on the order, the refund stays parked with Medusa's reason, and that run moved no money and no stock. Confirm or cancel the edit; cancel an open return, claim or exchange of the same goods, without receiving it (one of other goods may also be finished); then run `resume` again. If Medusa is already receiving that return, cancel the receiving first, then the return: a return that is only left open can still be received later, and Medusa would then owe the customer the same money again.

<a id="interrupted-refund-order-refused"></a>**An interrupted refund whose order can't be refunded at the till any more** (#2019), for example a web order that was canceled in Medusa Admin after the refund began, is parked when a manager sends the refund again after the two minutes. Before, the till was told "still in progress" for good. The resend pays nothing and moves no stock. Don't pay the customer until you have looked at the order in Medusa Admin:

- Canceling an order there refunds what was captured on it. A card payment is paid back by its provider. That can fail while the order is canceled all the same, so compare the amount refunded at the provider with what was captured. On Medusa's manual payment (cash, for example) the refund is only a record, so find out whether anybody handed over the money.
- `resume` finishes the refund or names what stops it. On a canceled order it can't begin the return of the goods, so it stays parked: Medusa refuses the return, or the order has no stock location any more. That run moves no money and no stock. What the message suggests next (confirming or canceling an order edit, canceling another return, running `receive` first) can't help on a canceled order.
- If no goods were received and no money was started, [`end` it](#ending-a-parked-refund). Where Medusa shows the refund it made at the cancellation, that takes two steps: record that refund with `tally-refunds.js baseline <orderId> <medusaRefundId> hand-made <reason…>`, then run `end <who> other-money <reason…>`. A canceled order needs no return in Medusa for that, because the till refunds nothing on it any more. Whatever the customer is still owed is paid by hand afterwards.
- When the web order had two payments, the refund of the second one can't be recorded with `baseline`, and `end` stays refused. Leave the refund parked and settle with the customer as in the last point.
- If its money had already been started, it parks as `money_unconfirmed`, and the steps for that reason (below) apply before anything else.
- If its goods were already received or a part of its money is recorded, it can't be ended: `resume` it. On a canceled order that may name a stop nobody can clear, and the refund then stays parked for good. The customer is settled without it: check at the provider that the whole card payment was paid back, because then nothing more is owed for it; for a manual payment, find out what was really handed over, pay by hand only what is still owed, and write that on the order in Medusa Admin. Do this only on a canceled order. On any other order a later `resume` can still pay the customer. Count the stock of the received goods as well: canceling a fulfillment puts all its units back, also those the refund had already taken back.

<a id="goods-returned-meanwhile"></a>**Goods returned meanwhile.** Before a continued refund starts or receives its return, it looks for what took units of its order lines since it began: a return confirmed or received in Medusa Admin (also one the till started and somebody finished there), another till refund, an order edit, or a cancelled fulfillment. Medusa puts the units of a cancelled fulfillment back into stock by itself, so a return on top would add them twice; variants whose stock Medusa does not manage are left out. It also checks that its own units still fit on the order. If it finds something, the refund parks as `goods_returned` and names it. A first attempt isn't checked, because it is priced against the order as it is. To avoid the question, look at `tally-refunds.js list` before you return goods in Medusa Admin.

A person decides which units the customer brought back. The message says what fits:

| Named in the message | What to do |
|---|---|
| a return that holds this refund's goods | receive in Medusa only the units that aren't back yet, then `return <returnId> same`. If the message says enough units were already received on it, receive nothing more. Check that this refund's own units are back, then run `same`, also when somebody asked for the return again or deleted it afterwards: when units of several refunds or of no refund came back on one return, the plugin can only go by the time they came back. Units that came back on it more than five minutes before this refund began don't count, and neither do units another till refund recorded. The exception is a return that is complete or deleted, and on which nobody received anything or asked for more since the refund began: the message doesn't name it, but `same` still takes it when you name it yourself, also when it was deleted while some of its units were still out. Do so only when this refund's own units are on it. If the missing units did not come back, use neither command: check that the customer was not already paid, settle the refund in Medusa Admin, only for the units that came back and any shipping or adjustment in it, then run `end` ([Ending a parked refund](#ending-a-parked-refund)). Don't end a refund that also pays shipping or an adjustment, or whose own return already received some of its units, after you settled it there: leave it parked. When the message also names a cancelled fulfillment, don't receive a return that is only requested unless all its units are part of another fulfillment that still stands: Medusa already put the cancelled one's units back into stock. If they are not, cancel the return first. Then follow the message's directions for the fulfillment, or, if it has none, run `resume` and follow the new message |
| a return of different units | `return <returnId> other`, then `resume` |
| a return that holds only part of this refund's units | `return <returnId> other` only if none of them are this refund's goods. If some are, use neither command: settle the rest in Medusa Admin, then run `end` ([Ending a parked refund](#ending-a-parked-refund)). A refund that also pays shipping or an adjustment, or whose own return already received some of its units, stays parked instead |
| a return that belongs to another till refund | if that refund already covers these goods, never run `resume` for this one: run `end` (a refund whose own return already received some of its units stays parked instead). If this refund is for different units, `return <returnId> other`, then `resume` |
| an exchange or claim | if it holds this refund's goods, settle the rest in Medusa Admin, then run `end` (a refund that also pays shipping or an adjustment, or whose own return already received some of its units, stays parked instead). If it holds a different unit, `return <returnId> other`, then `resume`; but when the message says never to run `resume`, follow its directions instead |
| an order edit that took units off a line | if those are the goods the customer brought back, settle the rest in Medusa Admin, then run `end` (a refund that also pays shipping or an adjustment, or whose own return already received some of its units, stays parked instead). If not, `return <orderEditId> other`, then `resume` |
| a cancelled fulfillment | if all of this refund's units are part of another fulfillment that still stands, `return <fulfillmentId> other` for every one listed, then `resume`. If not, run neither `resume` nor `receive`: Medusa already put the units of the cancelled ones back into stock. If some of this refund's units are part of another fulfillment that still stands, return only those, in Medusa Admin and without a refund, unless a return other than the refund's own already holds them; units the refund's own return already received count as held too. Settle the rest in Medusa Admin, then run `end` (a refund that also pays shipping or an adjustment, or whose own return already received some of its units, stays parked instead). `same` is refused, because a fulfillment is not a return. That also means an `other` noted for a fulfillment by mistake can't be taken back: don't run `resume` or `end` after one, leave the refund parked and settle it in Medusa Admin |
| the refund's own return, partly received | the message says how many units are back; when that return has received nothing at all, it names `end` instead. If only goods of other lines came back on it, leave the refund parked. If the customer brings the rest, receive it in Medusa, then `resume`. If not, leave the refund parked and settle the rest in Medusa Admin |
| the refund's own return, finished with fewer units than the refund | with nothing back on it at all, run `end` first; if the customer is still owed money, start a new refund on the till after it. With some units back, of this refund or of other lines, leave the refund parked and settle the rest in Medusa Admin. `same` and `other` are both refused here |
| the refund's own return, deleted in Medusa after some of its units came back | leave the refund parked and settle the rest in Medusa Admin. No command can record it. (With all units back, `receive` and `resume` record the goods from that return and don't add them to the stock again) |

After `same`, the plugin cancels the refund's own unfinished return and records the goods from Admin's return. Before you resume, check that the customer was not already paid another way. The command prints what Medusa shows as owed next to what `resume` pays; they differ when, for example, Admin charged a return fee. Use `apply <medusaRefundId>` if Medusa already shows this refund's money. Otherwise, once you know the customer is still owed the refund, run `resume`.

After `other`, resume will return one more unit and pay for it. If you want to pay the customer by hand, or `resume` can't pay this refund, run `receive` instead: it returns that unit and pays nothing. Use other only when the customer brought back a second unit, or, for a cancelled fulfillment, when all of this refund's units are part of another one that still stands. For a refund of several units, all of them must fit. With several ids noted as `other`, the reason kept with the command names every one that still counts. When more than one of them is a return or an order edit, use other only when the customer brought back one more unit, which is in none of them. A new return, refund or edit can park the refund again.

If somebody gave the customer a store credit on the order in Medusa Admin after the refund began, `resume` parks at step `refund` and pays nothing, because the customer may already have the money. The plugin can't tell what a credit was for, so one given for another reason asks too. If the customer is still owed the refund, refund it in Medusa Admin and use `apply <medusaRefundId>`. If the credit was for something else and this refund is no longer wanted, [`end` it](#ending-a-parked-refund) with the word `other-money`.

<a id="ending-a-parked-refund"></a>**A refund that must never be resumed**, because its goods were refunded another way or the customer wants no refund any more, is ended in the store with `tally-ledger-resolve.js <commandId> end <who> <reason…>` (#1985). It works while nothing of the refund has happened: no goods received, no money started. It cancels the refund's own return in Medusa if one was begun, removes the refund's record and stores a refusal for its command. It pays nothing, receives nothing, moves no stock and asks no payment provider. Afterwards `tally-refunds.js list` no longer shows the refund, its units are free for a new refund, and a till that sends it again is told that a manager ended it. Its money is free too, unless Medusa shows a refund on the order that nothing records: until somebody baselines that one, the till may refuse further refunds of the order, and `end` says so.

- Ending the refund on the till that made it is something else: that sends nothing to the store, so the store keeps the refund parked until somebody runs `end`.
- `end` refuses, with nothing written, a refund whose goods are recorded, one whose own return brought back at least one unit, and one whose money has started or been recorded. The message names a next step. There is no `end` for a refund with received goods, because Medusa can't take back a received return, and freeing the refund's money would let the till pay too much for the last unit.
- It also refuses while Medusa shows a refund on the order that no till refund or baseline records, and no return, other refund or order edit took units of these goods. If that money is this refund's, in exactly its amount on that payment, and its goods came back, record it with `receive`, then `apply`; when a return in Medusa already has the goods, use `return <returnId> same` instead of `receive`. If `same` refuses because that return still waits for units, don't use `receive` instead: it would add this refund's units to the stock again. A refund without goods needs only `apply`. If the money isn't this refund's, record it with `tally-refunds baseline`, then run `end` with `other-money` (below). If it is this refund's in another amount, its goods did not come back, or neither command can record the goods, leave the refund parked. It also stays parked when the money is on a web order's second payment and `baseline` can't record it. A return that was received in Medusa Admin and then deleted counts as goods that went back, unless it belongs to an exchange or claim.
- **It refuses when the order shows other money the customer may have got for these goods**, because a new refund on the till could pay it again. It names what it found: a credit line added to the order after the refund began; a till refund begun since then that isn't a plain goods return (one without goods, or with shipping or an adjustment); a refund in Medusa made since then that belongs to such a till refund begun earlier, or that a baseline records; and a refund in Medusa that nothing records, whatever its age. It doesn't compare the order's balance, as `resume` does, and the first attempt of a new refund doesn't either. That attempt compares the order's money with its lines, but not at all once one line of the order, whichever it is, has more units returned in Medusa than till refunds took. So when somebody replaced these goods in Medusa Admin without a return, the till can still pay for them: check the order in Medusa Admin before you run `end`.
  - If that money was for this refund, a return in Medusa must hold its goods before you end it, and the refund's own return doesn't count: `end` cancels that one. If there is none, return the goods in Medusa Admin without a refund, or leave the refund parked. When a cancelled fulfillment already put goods back into stock, don't return those units again: `end` names that fulfillment, and this refund's units among them are taken off the order with an order edit instead, or the refund stays parked. Only this refund's units that are part of another fulfillment that still stands are returned in Medusa Admin without a refund, unless another return already holds them. After such an edit, later refunds of the order may have to go through Medusa Admin. When Medusa refuses that return because the refund's own return holds the last units, cancel the own return in Medusa Admin first. A refund that also pays shipping or an adjustment, or has no goods, stays parked.
  - Then, or if the money was for something else, run `end <who> other-money <reason…>`. It ends the refund and keeps what it found with the command. `other-money` comes right after the name, in small letters. It skips only this question, none of the other refusals.
- If Medusa refuses to cancel the refund's own return, for example while an order edit is open, `end` says why and the refund stays parked. Clear the cause and run `end` again.
- Run `end` when nobody is working on the refund's own return or paying on the order in Medusa Admin. It cancels its own return also while somebody is about to receive it, and it doesn't report a payment made in Admin while it runs.
- If the refund's own return received only goods that aren't this refund's, Medusa doesn't cancel it and the refund can't be ended. If the refund lost track of its own return and that return received goods, the hint in the refusal may not fit: look at the order in Medusa Admin.
- If the customer was paid for it outside Medusa, that payment is recorded nowhere and `end` can't ask about it. Return these goods in Medusa Admin without a refund before anyone refunds them again (or, when a cancelled fulfillment already put them back into stock, take them off the order with an order edit); only that stops the till from paying for them again. Medusa may then show the amount as still owed to the customer: don't pay it. For cash or a manual payment, a refund in Medusa Admin only records what was paid. **On a card payment a refund in Medusa Admin sends the money again**; a refund made in the Stripe Dashboard, on a card payment the till took, is recorded with `tally-refunds.js apply-stripe <re_id>`. When its amount is the same as this refund's part on that card payment, that works only after `end`. Return the goods first all the same: nobody is asked about that money again.
- Nothing undoes `end`. If the customer is owed money after all, make a new refund. `<who>` is one word; everything after it is the reason.
- No command shows an ended refund. Look it up in the store's database by its command id: `select status, result, needs_admin_reason->'ended' from tally_command where id = '<commandId>'` gives who ended it, why, when, and the refund's record as it was.

What the check can't settle or see:

- Where a message or this page says "settle the rest", the rest includes the refund's amount for the units that came back and any shipping or adjustment in it; take off any money or store credit already given back for it and, if other goods were given instead of those units or a fee or delivery charge was added to the order, what they cost less any extra money the customer paid for them, and pay nothing if nothing is left. For example, a refund of 10.00 where the unit was exchanged for goods of 13.80 and the customer paid the 3.80 difference leaves nothing to pay; exchanged for goods of 6.00, it leaves 4.00. An adjustment below zero lowers the amount, and in a region that rounds cash the amount given in cash is the rounded one. A return that is only requested in Medusa puts its units into stock when it is received.
- `same` can't record goods held by an exchange or claim, or a return with only part of the refund's units. It also can't record another return once the refund's own return was received, even with different goods. Too few units left on the order can't be settled with `other`. The refund stays parked and listed. When the message also names a cancelled fulfillment, run neither `resume` nor `receive` unless it says so: return only this refund's units that are part of another fulfillment that still stands, in Medusa Admin and without a refund, unless another return already holds them. After that, settle the rest in Medusa Admin, then run `end` if nothing came back on the refund's own return (a refund that also pays shipping or an adjustment stays parked). `end` then names the money you gave there and asks for `other-money`. That is for a refund of goods only: one that also pays shipping or an adjustment stays parked when the money you gave was for it.
- If somebody cancelled or deleted the refund's own return in Medusa before anything was received, and its units still fit on the order, every `resume` parks. It says "Return … is canceled" or "Return … is missing", or first names another return in Medusa that may hold the goods. `receive` begins a new return and records the goods; after that `resume` or `apply` works again.
- Medusa keeps counting the units of a return that was deleted after it was requested. If too few units are left because of that, `receive` and `resume` park with "… units left" and no command can record the goods. Settle the rest in Medusa Admin, then run `end` if none of its units came back; `end` then names the money you gave there and asks for `other-money`. Later till refunds of that line are refused for the same reason. Cancel a return, don't delete it.
- A received return that somebody asked for again in Medusa stays "requested" there after the refund recorded it. Don't receive it by hand while no new units have come in: that adds the same units to the stock a second time. Medusa counts those units as both requested and received, so a later till refund of the line can be refused with too few units left. Refund those units in Medusa Admin.
- For a return made in Medusa Admin that was received at least in part, the units that came back on it since the refund began decide, not its status (five minutes earlier still count, because the clocks can differ). Units another till refund recorded are taken off, each once. When several refunds share a return, a refund that recorded its goods is given the oldest units that came back between its start (less the same five minutes) and that moment, and when those are too few, the oldest of the others. A unit that belongs to no till refund and came back in that time can be taken for that refund's, and the refund's real unit then counts for the next one. One that is only requested still parks the refund. If only some of the refund's units came back and the return was then deleted, `same` refuses it and the rest can't be received on it any more: settle the rest in Medusa Admin, then run `end`, or leave a refund that also pays shipping or an adjustment parked. The same goes for a return that was asked for again and holds fewer units than the refund. A deleted return of an exchange or claim isn't seen.
- Sellable and damaged units count alike. Units somebody put into stock by hand, without receiving them on the return, don't count: receiving them in Medusa afterwards adds them to the stock a second time.
- When a refund takes only some of the units asked for on a return with `same`, the others stay requested in Medusa. They count as on their way back, so a later till refund of the line can be refused with too few units left. Receive them when they come, or refund them in Medusa Admin. Medusa shows such a return the same way as one that was received and then asked for again, so receive units only when they are in your hands.
- Units that come back later on the return a finished till refund made itself, or on a return somebody answered `other` for, aren't seen (#2023). Ask for a new return in Medusa instead of asking for the old one again.
- When the refund's own return stops a run, the message names only that return. Another open return of the same goods in Medusa Admin isn't named; look for one before you settle the rest.
- If the server stops while Medusa is confirming the refund's return, the unit can be counted twice or not at all in the stock (#2000). No money is involved. After such a stop, count the stock of that line.
- A return that was only requested before the refund began isn't asked about while it is only requested: the refund was priced without its units. Once it is received, wholly or partly, the refund asks.
- `other` covers the whole return, also units received on it later. Say `other` only when none of its units, now or later, are this refund's goods.
- When a refund is continued, the plugin checks the order balance before each payment. It parks if Medusa owes less than the value of the returned goods still to be paid, allowing one minor currency unit per refund line plus one for rounding. Shipping and goodwill do not count towards the goods value. A return fee, an unpaid order edit or an exchange for dearer goods can cause this. The goods can already be back in stock by then. The message shows the balance, how much is left to pay for goods, and the payment to refund on. Check what changed in Medusa Admin. If the balance is right, settle it there and leave the refund parked; the till then refuses later refunds of that order, so they go through Medusa Admin too. If the customer should get the full payment shown, refund that amount on the named payment in Admin and record it with `tally-ledger-resolve <commandId> apply <medusaRefundId>`; `apply` can't record it from another payment. If you correct the order, run `tally-ledger-resolve <commandId> resume`. If you had continued a card refund with `resume money-not-sent`, that `resume` parks it once more as `money_unconfirmed`, and `resume money-not-sent` then pays.
- The first attempt skips this check. On a continued refund, another amount owed on the same order, such as a second unpaid return or a failed card refund, can cover the difference and let the payment go through. The check cannot see money or goods missing from Medusa, or a change between the check and payment. Medusa can also record a refund on the payment and then fail to lower the order balance. The check takes the missing amount off before it compares, and its message names it (#1994). The plugin doesn't correct Medusa's balance. Medusa books a missing refund only with the next refund on the same payment, and with the amount of that next refund (#2009). That can be too much or too little, so the order can show the wrong amount refunded until someone corrects it in Medusa Admin. The check never adds a surplus to what is owed. An earlier unpaid amount or an open exchange can stop a refund for a manager to check even when the refund is right (#1988).
- Medusa doesn't say what a missing refund was for, so a refund that is right also stops in three cases: the missing refund was for goodwill or shipping; a refund for goods was booked with the amount of a smaller refund that wasn't for goods; or a credit line already corrects the missing refund. It also stops when Medusa booked an earlier refund too high. When refunds are missing, the message gives the balance Medusa shows and the balance without the missing refunds, and says when each is right. Neither fits when a missing refund for goodwill or shipping, or one with a credit line, was booked in part; when a credit line covers only a part of a missing refund; or when another refund on the order was for goodwill or shipping or was booked with a wrong amount. The message says how to work out the right balance: the value of the returned goods, less the refunds already made for them, less any charge on the order that the customer has not paid, such as a return fee or added goods. To pay the customer, look first in Medusa Admin at the payment the message names: a refund can be there although Medusa Admin showed an error. If it isn't, refund the amount in the message there and run `tally-ledger-resolve <id> apply <medusaRefundId>`. The till shows the refund as done once every part is paid; run `resume` for the rest of a split refund, which can stop again. After the register session is closed, `apply` refuses: run `move` first. `move` refuses a split refund with one part already recorded (#1494). Medusa books the missing refund together with that one, so the order can show afterwards that the customer owes money. If you paid less than the message says, the order can go on showing money owed to the customer, and nothing warns about it. After a cancelled order, the message can name a refund as missing that Medusa did book (#1994).
- Once the refund's own goods are received, in its own return or by `same`, a second till refund of the same goods isn't asked about, and `resume` pays the first one as well.
- A cancelled fulfillment isn't seen by the first attempt of a refund, nor once the refund's own return is received, by the refund or in Medusa Admin. If the refund's units were part of it, the stock then holds them twice, and the refund still pays once. An API client that cancels a fulfillment by itself (`POST /admin/fulfillments/:id/cancel`), not through its order, moves no stock, though the message says it did: check the stock then.
- A return confirmed between the check and the receive isn't seen. The goods are then returned twice and the refund is paid. Check the order before confirming a return while a till refund is running.
- Medusa can't show money paid outside its records. Check the provider and whether the customer was paid another way before anyone pays.

No command undoes a wrong `same`, or a wrong `other` once `resume` has run. Before `resume`, use `return <returnId> same` to correct a wrong `other`.

- Wrong `same`: the customer's other unit is still neither returned nor paid. Make a new refund for it on the till, or return and refund it in Medusa Admin.
- Wrong `other` after `resume`: Medusa counts one unit too many as returned and in stock and shows its price as owed. Lower stock by that unit in Medusa Admin and don't pay out the amount shown as owed.

A run whose money step started without a recorded refund parks `money_unconfirmed` (or `refund_unrecorded` if Medusa shows an unrecorded refund). If an older refund has a start time or a recorded refund ID and the plugin can no longer identify its payment, `resume` stops and asks you to check the provider’s records and the order’s refunds in Medusa before anyone pays the customer. While the command is `in_progress`, every other action (`apply`, `move`, `return`, `receive`, `end`, `resume money-not-sent`, `reject`) refuses with "run tally-ledger-resolve <commandId> resume first" and writes nothing; within the two minutes `resume` refuses too, since the run may still be going. A command with no refund row has not begun, or its run is only just starting; it is not listed. Once two minutes are over the till's next retry starts it, but only while a login that may refund is signed in on that till. A cashier's retry stays "still in progress" until then, however long it takes. `reason: 'park_unrecorded'` is a parked row whose command park never landed, parked again.
`reason: 'money_unconfirmed'` is a row whose money step started (`money_started_at`) without recording a refund, so no run pays it again: if the provider paid and Medusa shows the refund, use `apply`; if Stripe paid and Medusa shows none, use `adopt-stripe` ([Recording a till refund that Medusa lost](#recording-a-till-refund-that-medusa-lost)); if nothing was paid, use `resume money-not-sent`, which sends the money unless the customer may already have it ([Paying a parked refund again](#paying-a-parked-refund-again)). It refuses a refund parked for any other reason. A till sale's payment is Medusa's manual payment (`pp_system_default`), which sends no money, so `resume money-not-sent` is right whenever Medusa shows no refund, unless the sale also has a payment the plugin can't refund (`payment_provider`, below); resolve the row before the session closes, because until then the session's figures leave the refund out.
`reason: 'payment_provider'` is a refund whose payment uses a provider the plugin does not refund through: for a till sale, anything but Medusa's manual payment and the till's own card payments; for an order the till did not create, anything but Medusa's manual payment and Stripe (`pp_stripe_<id>`, `pp_stripe-<method>_<id>`, except OXXO). A first refund is refused (`order_state`) because a refund through that provider could pay twice.

When the sale has such a payment and none of this refund's money has been started without being recorded, `resume` and `resume money-not-sent` move no stock and no money, and they name no amount to pay. If the returned goods aren't recorded yet, the message says to run `receive` first: it records them without paying. The customer may already have the money: the plugin doesn't look for it at Stripe or at any other provider here. Compare each provider's own records for every payment of the sale with the order's refunds in Medusa, and work out what the customer is still owed before anyone pays. The refund parks as:

- **`refund_unrecorded`** when Medusa shows a refund the till didn't record. The message names the payment. Don't refund it again. If that refund was made for something else, record it with `tally-refunds baseline`, which takes only refunds on Medusa's manual payment, on the till's own card payments and on a web order's own Stripe payment. For one on any other payment, no command clears it: `resume` keeps answering `refund_unrecorded`.
- **`session_closed`** when the register session has closed. With nothing recorded yet, use `move` first. With one part recorded, no command can record the rest (#1494).
- **`payment_provider`** otherwise.

**What can be recorded.** `apply` takes one Medusa refund for each part of the parked refund: of exactly that part's amount, on the payment that part is for, once the returned goods have been received and while the register session is open. If they haven't been received, run `receive` first, or `return <returnId> same` when a Medusa Admin return holds them. A refund that was baselined needs `unbaseline` first. Run it once for each such refund, before any other `resume`. So if you find that the customer already has a part through a refund like that, `apply` it. If you find that they are still owed exactly a part, and the goods were received, refund that part once in Medusa Admin on its own payment and `apply` that. While other payments of the refund are still open, it stays parked. Its message then names every refund recorded so far and every payment still open, and says how to go on; `apply` prints it. The same holds after `adopt-stripe` records one payment of several. Nothing else can be recorded by a command yet:

- an older refund without recorded payments on a sale without a manual payment, money given back in several refunds, or a refund made on another payment of the sale (#2001);
- a refund made only in the Stripe Dashboard (#1975) or only in another provider's own records (#1973).

Keep your own note of those, and don't make a second refund to get one that fits. `receive` can still record their goods, but the refund stays parked.

When any part has been started but not recorded, `resume` parks `money_unconfirmed` (or `refund_unrecorded`), and `resume money-not-sent` is refused with nothing written; that refusal says which command to use. A return that pays nothing back finishes as usual.

When the till sends a refund again that has already begun, it is told how that refund stands (in progress, parked or applied), not that it was refused, also when the order was canceled in between. That holds for any login. One that was interrupted on such an order is parked when a manager sends it again after two minutes ([above](#interrupted-refund-order-refused)). When a login that may not refund sends a refund that the store has no record of and has not started under that command, the store refuses it for good and stores the refusal first. If a manager's own copy of the same command arrives later, it gets the same refusal and pays nothing. A manager makes the refund again. One case is left: the same refund sent under a new command while the first one is running and has no record yet. The store can't see that they belong together, so the first one still pays. A till only does that after the store has refused the first one, and a refused command can't pay any more. If the server or its database stops between taking the command and storing the refusal, the command stays "in progress". After two minutes a manager can send it again from the till, and it then pays; a login that may not refund keeps getting "in progress", and `tally-refunds.js list` doesn't show it. An older refund that is still `in_progress`, has a start time and no longer has a payment the plugin can identify can't be finished by any command: once you know whether the customer was paid, its row has to be corrected by hand. If the plugin can no longer identify an older refund’s payment and the row has a start time or a recorded refund ID, both commands refuse with nothing written. Check the provider’s records and the order’s refunds in Medusa before anyone pays the customer.
**An order the till did not create** (a web order) is refunded at the till when its payment is Medusa's manual payment or Stripe; a Stripe payment is refunded once, through Medusa's Stripe provider, for the exact amount. Items not yet fulfilled are refused `order_state` `not_fulfilled`. For an order from another sales channel, returned items are restocked at the till's stock location: the plugin option `locationId` when the POS sales channel has it, else that channel's first stock location; with neither, a refund with items is refused `order_state` `no_stock_location`. For any order the till did not create, a refund whose money beyond its items' value (shipping, an adjustment, or no items at all) is more than the order owes, after the till's own refunds still in flight, is refused `order_state` `credit_line`, because Medusa would record the excess as store credit. A Stripe refund of an order the till did not create that parks `money_unconfirmed` cannot use `resume money-not-sent`, because the plugin cannot read that payment's Stripe refunds: check the Stripe Dashboard and the order in Medusa. If Medusa shows the refund, `apply` it. If only Stripe shows it, the customer has been paid: don't refund it again, and leave the refund parked (#1491). If neither shows it, check whether the customer was paid another way and work out what they are still owed. Only if that is all of it, refund it in Medusa Admin and `apply` that.
A run that has lost its order lock stops at its next step and leaves its row for the retry. For a till sale, a second refund through Medusa is bookkeeping, not money: the manual payment sends none, but Medusa would count the refund twice and understate what is left to refund.
`tally-ledger-resolve.js <commandId> apply
<medusaRefundId>` records a refund the admin made by hand on the order's payment and applies the command. It refuses a refund that is
already baselined (by `tally-refunds baseline` or `apply-stripe`), because that money already counts as refunded outside the till. If the entry is wrong
and the refund is this command's own money, remove the entry first ([Removing a wrong baseline](#removing-a-wrong-baseline)). There is no
`reject` for a refund: once a return is received, stock has moved. A refund that moved nothing can be ended with `end`.
`tally-ledger-resolve.js <commandId> receive` records the returned goods of a parked refund and stops. It creates and receives the return in Medusa, restocks what the till marked for restock, and moves no money. It works whatever payments the sale has and also after the register session has closed, and it doesn't look for money already given back. The refund stays parked: continue with `resume`, or with `apply <medusaRefundId>` once Medusa shows its money. If the goods may already be back, it parks as `goods_returned`, like `resume` ([Goods returned meanwhile](#goods-returned-meanwhile)). If Medusa refuses the return, for example while an order edit is open, it says why and the refund stays parked; clear the cause and run `receive` again. It refuses, with nothing written, a refund without goods, one whose goods are already recorded, and one that is still in progress (run `resume` first).
`tally-ledger-resolve.js <commandId> return <returnId> same|other` records whether a confirmed Medusa Admin return holds this parked refund's goods (`other` also takes the id of an order edit). See [Goods returned meanwhile](#goods-returned-meanwhile). It moves no money and no stock. The refund stays parked until a manager continues it.
`tally-ledger-resolve.js <commandId> end <who> [other-money] <reason…>` ends a parked refund that received no goods and started no money, and frees its units and money. It refuses when the customer may have the money another way, unless `other-money` says that money was for something else. The name and the reason are required and are kept with the command; the till never shows them. See [Ending a parked refund](#ending-a-parked-refund).
`npx medusa exec node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-ledger-resolve.js <commandId> move [<sessionId>]` moves a refund whose session stopped taking money to an open session (by default its register's live session), appends a `tally_refund_moves` audit entry without replacing other metadata, then resumes it (a refund with a card part that was parked `money_unconfirmed` parks that way again and needs `resume money-not-sent`; any other refund is checked for a repayment before it pays; see "Paying a parked refund again"); a named session on another register logs which drawer pays.
`npx medusa exec node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-refunds.js baseline <orderId> <medusaRefundId> [hand-made] <reason words...>` (`hand-made` is a plain word because `medusa exec` refuses dashed arguments) records a hand-made refund's id, amount, time and required reason in `tally_refund_baselines` for the never-twice check, preserving other metadata (on a sale made at the till, a refund recorded in Medusa Admin stops later till refunds of that order until it is recorded this way); an equal-amount pending till refund requires `apply` if it is its own money, or `hand-made` only if it was made for something else, then the admin runs `resume`. Because that refund was made after the parked one, `resume` parks again instead of paying, and receives the goods first unless the sale has a payment the plugin can't refund: see [After that refusal](#paying-a-parked-refund-again).
`npx medusa exec node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-refunds.js list` lists every parked refund, oldest first, with its order, session, amount, step, reason and update time, followed by every move audit entry with its refund's current status.
**Backfill for rejects made before the marking.** A store needs it only if an admin ran `tally-ledger-resolve reject`
before the release that added the `tally_rejected` marker (#121): those cancelled orders still count in register figures.
The script is manual; nothing runs it automatically. On a real store, plan the run with the store's owner, because it changes
the figures of sessions that may already be closed. Run the dry run first, from the store's backend directory:

```sh
npx medusa exec node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-ledger-backfill-rejected.js
npx medusa exec node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-ledger-backfill-rejected.js apply
npx medusa exec node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-ledger-backfill-rejected.js undo
```

It marks only each rejection's own canceled order and warns about one that is not canceled. Without an argument it is a dry run that writes nothing;
`apply` writes `tally_rejected` and `tally_rejected_by: 'backfill'`, and `undo` removes both from the orders `apply` marked.
The mode is a plain word, not `--apply`: `medusa exec` refuses a dashed option (`Unknown argument: apply`) and drops one given after `--`.
Each run logs each order and each affected register session's expected figures and sales count before and after.
Reading the dry run:
- one `command …, order …, session …: <method> <amount>` line per order it would mark;
- one `session … (open|closed): expected … -> …; salesCount … -> …` line per affected session, where a closed session also
  shows `variance … -> …`, the change an owner will see on that session's report;
- `skipped: no orderId` lines for rejections it can't tie to an order (never guessed);
- a final `would mark <n> order(s), skipped <m> (…)`.

`would mark 0` means there's nothing to do. After `apply`, a second dry run says `would mark 0`, and `undo` puts the figures back.
These commands are the ones `integration-tests/backfill-seed/run.sh` runs in CI against a seeded store (there from the plugin's
own path rather than `node_modules/…`).
A new command id for the same live `clientOrderId` copies the original applied result, including its warnings,
and stores it for duplicate replays; a superseded original copies its applied successor's result.
A fresh lease or `needs_admin` row answers 503 without storing the new command; a busy sale lock or lost takeover
answers 409. A stale lease is taken over, the order resumes under the new command, and the original becomes
`superseded` by it, so resending the original returns the new result as a duplicate. A rejected original with
a live order answers 503 and logs an error; an order without a ledger row resumes as orphan recovery.

### Undoing a card refund that Stripe failed

`npx medusa exec node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-refunds.js refund-failed <commandId>`
undoes a till card refund that Medusa recorded but Stripe later marked failed or canceled (the sweep lists it under "refund mismatches").
Run it after the refund's register session has closed. Don't refund or edit the same order in Medusa Admin while it runs: Medusa doesn't see the plugin's order lock.
It also undoes a till refund that went back to a web order's Stripe payment, once that refund is flagged as a mismatch. The sweep checks these refunds too, through the payment's own Stripe registration. For such a refund there is no session to wait for and no closure correction, because the till handed nothing back.

**What it does.** In one transaction it:
- removes the Medusa refund and the order transaction Medusa wrote for it;
- recomputes the payment's refunded amount;
- appends a `late_refund` correction to the session's filed closure;
- marks the mismatch note resolved.

The order's refunded total and transaction total move back by the refund. Its pending difference goes down by the refund, because the store still owes that money to the customer.

**Paying it back afterwards.** Refund an extra amount without goods at the till, or refund in Medusa Admin. If something was added to the order in Medusa Admin and isn't paid yet, collect that first. If the customer doesn't have to pay for it, refund the extra amount in Medusa Admin instead: open the order, find the payment the sale was paid with, choose Refund in that payment's own menu and type the amount yourself, because the form may open with another one. Do that once. When the till refuses an amount, its message names what it can still pay back now, what is open beyond that, or both. If the till can pay a part now and the customer doesn't have to pay for what was added, pay that part at the till first, and refund the other part in Medusa Admin afterwards. The message counts what was refunded at the till and in Medusa Admin since the card refund was undone. Money given back before that doesn't count: if the customer already got something back before the card refund was undone, pay back only what is left. When Medusa Admin has refunded the rest, the message says that the money has already been paid back; then check the order's refunds before anything is collected or paid. The refund also covers the addition, as far as the money still due to the customer goes. When more was added than that, the order keeps asking for the difference, so look at what it still owes. The till may also ask for `baseline` before its next refund of that order. Until the addition is paid, the till pays back at most the undone amount less what is still unpaid, and refuses more with `order_state` and `{ reason: 'added_not_paid' }`. Returned goods and the sale's own shipping don't count towards this limit. What was already paid back, as an extra amount at the till or in Medusa Admin, lowers it. If the order owes the customer more for another reason, the limit is that amount.

**When it refuses.** Any of the following makes the command refuse and write nothing.

- Stripe can't be read;
- Stripe shows no unused failed refund of that amount;
- two refunds of the same amount can't be told apart;
- the Medusa refund is tagged with a Stripe refund id, as `apply-stripe` does, and Stripe doesn't show that exact refund as failed or canceled.

A refund tagged with a Stripe refund id is checked by that id alone. For any other till refund, the command also reads Stripe's own record of which refund this was, and refuses when:

- Stripe's record links the till refund to a Stripe refund whose status is anything other than failed or canceled: the customer was paid, or may still be;
- that record could not be read because Stripe did not answer or answered with an error other than "no permission". Run the command again;
- every failed refund it could match belongs to another refund, by Stripe's own record;
- there is no readable record of the till refund and a failed refund it matched is less than 31 days old. Stripe keeps the record for 30 days; the extra day covers a record that may just have expired;
- there is no readable record, and after leaving out other live Medusa refunds tagged with Stripe refunds that failed, were canceled or are missing from the PaymentIntent, the remaining difference is too small to cover the till refund.

**Access the Stripe key needs.** The record is on Stripe's `refund.created` event, so a restricted key needs **read access to Events**. Without it the command refuses for 31 days. If the key has that access and the command still finds no record, check the refund in the Stripe Dashboard; the command keeps refusing until the 31 days are over.

**Do not wait for the 31 days to get past a refusal.** If the command refused because Stripe's record shows the refund was paid, or belongs to another refund, do not run it again after 31 days. The record is gone by then, and the command may undo a refund the customer received.

**Gaps that need a manual correction.** Medusa Admin 2.21 cannot do these corrections:
- It has no way to void a refund or remove an order transaction.
- It refuses a credit line on an order with nothing pending.
- A second Admin refund pays out again.

Until the plugin covers these cases (#1396), they need a hand-written `medusa exec` script or SQL from someone who knows Medusa's order versions:
- **Credit line.** The order has a live credit line that no till refund of this order left. When a till refund is more than the order owed (refunded shipping, a goodwill amount), Medusa books the difference as a credit line. The command traces such a line to its refund through the next order version and its amount, keeps it, and undoes the refund. The order then shows the undone amount as owed again. Any other live credit line, including an Admin credit line, an Admin refund's line, or a line `apply-stripe` added, still refuses.
- **Order transaction.** The refund has no live order transaction, more than one, or one for a different amount.

**Limits of the matching.** It pairs a Medusa refund with a failed Stripe refund created within −60 s/+120 s of it.

- **Stripe's record.** Medusa sends its refund id as the idempotency key, and Stripe keeps it on the `refund.created` event for 30 days. For an untagged till refund the command reads it for every Stripe refund of that amount on the payment. After 31 days it can undo a refund without this proof. It then lists the failed or canceled Stripe refund ids it matched and asks you to check them in the Stripe Dashboard.
- **Clock skew.** If the database clock is more than 60 s fast or 120 s slow against Stripe, a genuine failure falls outside that window and the command refuses. Fix the clock and run it again.
- **A correct undo can be refused after 31 days.** Suppose the till refund and a tagged Dashboard refund both failed, and a later refund that succeeded only in Stripe uses up part of the difference. Without Stripe's record, the tagged refund explains the rest. Check in the Stripe Dashboard what the customer received and pay the missing amount back there. Do not record it in Medusa. The first sweep that runs more than 10 minutes after that refund clears the mismatch. For a web order's payment this works only while the till refund is less than 30 days old; after that the sweep no longer checks the payment and the mismatch stays listed. If the card can't take the money, pay the customer another way; the mismatch then stays listed too.
- **A refusal can be right and money still be missing.** When the till refund did reach the customer, the difference belongs to another refund that failed. The mismatch stays until that money is paid. Pay it back in the Stripe Dashboard in the same way.
- **Stripe-only refunds.** After 31 days, the command can miss another failed refund that has no Stripe refund id on its Medusa record: one made in Medusa Admin, one that Stripe never made although Medusa recorded it, or another till refund that failed and has not been undone yet, of any amount. A till refund that succeeded can then be paired with a nearby failure of the same amount on the same payment, made only in the Stripe Dashboard or left without a Medusa row by a provider timeout. Undo the other failed till refund first; the command then refuses the one that was paid. Check the order's refunds in the Stripe Dashboard before running the command on a payment with several refunds.
- **Two till refunds of the same amount within about two minutes.** The command can't tell them apart and refuses, even when Stripe's record could.

### Recording a refund made in the Stripe Dashboard

`npx medusa exec node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-refunds.js apply-stripe <stripeRefundId>`
records in Medusa a refund that was made only in the Stripe Dashboard, on a till card payment (the sweep lists it under "refund mismatches").
It never calls Stripe to refund. Don't refund or edit the same order in Medusa Admin while it runs: Medusa doesn't see the plugin's order lock.

**What it does.** In one transaction it:
- adds a Medusa refund for the Stripe refund's amount, tagged with the Stripe refund id;
- recomputes the payment's refunded amount;
- adds the order transaction and summary change Medusa's own refund would add;
- records the refund as a baseline, so the sweep counts it, and marks the mismatch note resolved.

It doesn't emit Medusa's `payment.refunded` event, so a subscriber that sends refund notifications won't fire for it.

Register sessions and closures don't change: the money left through Stripe, not the till.

**When it refuses.** It refuses and writes nothing when:
- Stripe can't be read, or the refund is still pending, failed or canceled;
- the refund isn't on exactly one recorded till card payment of the order, or its currency differs from the payment's;
- the order never got the card payment, for example after `tally-terminal-resolve … end`: there is nothing to refund on the order;
- the Stripe refund is already recorded;
- a till refund on the same payment is parked or still running, and its money for the same amount isn't recorded yet (see below);
- Medusa's refunds plus this one would exceed what Stripe counts as refunded (succeeded, pending or awaiting action) or the captured amount;
- the Stripe refund may be one the till or Medusa already recorded: it was made within −60 s/+120 s of a Medusa refund of the same amount, or Stripe shows no more refunds of that amount than Medusa records;
- another refund holds the order.

**A parked till refund comes first.** When a till refund is parked `money_unconfirmed`, the refund you see in Stripe may be its own money.
Recording it as a Dashboard refund would leave the till's refund parked too, so the same money would be held twice and the order would show too little left to refund.
So the command refuses and names the parked refund and its command. Settle that refund first:
- If Medusa also shows the refund, use `tally-ledger-resolve.js <commandId> apply <medusaRefundId>`.
- If only Stripe shows it, use `tally-ledger-resolve.js <commandId> adopt-stripe <stripeRefundId> <your name>` ([Recording a till refund that Medusa lost](#recording-a-till-refund-that-medusa-lost)).

One case is let through: the same payment has both the till's lost refund and a Dashboard refund of the same amount. `adopt-stripe` then refuses until the Dashboard refund is recorded, so `apply-stripe` records it when Stripe proves that it isn't Medusa's and that the till's own refund is there too. The till's refund must be the only lost refund of that amount on the payment, created between 60 seconds before and 5 minutes after the till started it. An older lost refund, such as one made in Medusa Admin, doesn't count as the till's.

The command also refuses when the parked refund never sent any money: the Dashboard refund may have paid for it. If it did, the parked refund needs a manual correction.
A refund parked by an old plugin version doesn't record which payment it is on, so the command refuses on its amount alone.

**A failed till refund comes first.** Suppose a till refund failed at Stripe and hasn't been undone yet.
Medusa still records it, so a Dashboard refund of the same amount is refused as one Medusa may already hold.
Undo the failed one first with `refund-failed` ([Undoing a card refund that Stripe failed](#undoing-a-card-refund-that-stripe-failed)), then run `apply-stripe` again.

**Credit lines.** When the refund is more than the order owes the customer, Medusa's own refund would add a credit line for the difference. The command does the same:
- It adds the credit line through Medusa's own credit-line workflow, after the transaction above commits. The line carries reference `refund` and the Medusa refund's id.
- It adds one only to a fully paid order that isn't canceled. Otherwise it refuses and writes nothing: such an order needs a manual correction (see "Gaps that need a manual correction" under [Undoing a card refund that Stripe failed](#undoing-a-card-refund-that-stripe-failed)).
- It also refuses, writing nothing, while the order has an order change in progress (an unconfirmed order edit, or a return requested but not yet received), because Medusa adds no credit line then. Finish or cancel that change and run the command again.
- If adding the credit line fails, the refund stays recorded and the command exits with an error starting `applied; credit line pending, run again`. Run the same `apply-stripe <stripeRefundId>` again: it adds the missing line, or finds the one already added, and never adds a second. The rerun reads neither Stripe nor the till payment, so it finishes the line even if Stripe now shows that refund as failed.
- It checks the line in the currency's minor units, because Medusa stores a credit line's amount at about 15 significant digits.
- If the order already holds a credit line with reference `refund` and this refund's id at a different amount, or two such lines, every rerun fails with `Expected one credit line of <amount> for refund <refundId>, found <n>` and the line stays pending. That needs a manual correction (see "Gaps that need a manual correction" under [Undoing a card refund that Stripe failed](#undoing-a-card-refund-that-stripe-failed)): leave exactly one live line of the pending amount at the order's current version, then run the same `apply-stripe` again, which records it as done.
- While a credit line is pending, `apply-stripe` for another Stripe refund on that order and `refund-failed` on that order refuse and write nothing. `tally-refunds list` shows every pending credit line under "pending credit lines".
- A rerun refuses, and the line stays pending, when the order was canceled after the refund was recorded (Medusa adds no credit line to a canceled order: that needs a manual correction) or has an order change in progress (finish or cancel it, then run the command again).
- If the process was killed midway through adding the line, a rerun cancels the half-made Medusa order change that carries this refund's id and amount, then adds the line. Any other order change in progress still blocks the rerun.
- A run killed after Medusa created its credit-line order change but before it added the action leaves a `credit_line` change with no action. That change is not recognisably this refund's, so every rerun refuses with "order change in progress", and Medusa Admin cannot cancel a credit-line change. It needs a manual correction (see "Gaps that need a manual correction" under [Undoing a card refund that Stripe failed](#undoing-a-card-refund-that-stripe-failed)): cancel that order change, then run the same `apply-stripe` again.

A credit line the command added is still a live credit line, so `refund-failed` refuses on that order afterwards, as for any credit line.

### Recording a till refund that Medusa lost

A card refund from the till can reach the customer while Medusa loses its record: Stripe made the refund, then the connection dropped or Medusa's next write failed, and Medusa deleted the refund. The till's refund is parked `money_unconfirmed`, Stripe shows a refund, and Medusa shows none.

`npx medusa exec node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-ledger-resolve.js <commandId> adopt-stripe <stripeRefundId> <your name>`
records that Stripe refund in Medusa and finishes the parked refund. It never asks Stripe to send money.

**Which command to use.** Look at the order in Medusa and at its PaymentIntent in the Stripe Dashboard:

| Stripe shows the refund | Medusa shows it | The till's refund is parked | Use |
|---|---|---|---|
| yes | yes | yes | `tally-ledger-resolve.js <commandId> apply <medusaRefundId>` |
| yes | no | yes | `tally-ledger-resolve.js <commandId> adopt-stripe <stripeRefundId> <your name>` |
| yes | no | no, it was made in the Stripe Dashboard | `tally-refunds.js apply-stripe <stripeRefundId>` |
| no | no | yes | `tally-ledger-resolve.js <commandId> resume money-not-sent` ([check first](#paying-a-parked-refund-again)) |

**Before you run it:**
- Give the Stripe key read access to Events. A restricted key without it can't prove anything, and the command refuses.
- Run it within 30 days of the refund. Stripe keeps events for 30 days (#1493).
- Run it before the register session closes. If the session has closed, the command tells you to `move` the refund to an open session first.
- Don't refund or edit the same order in Medusa Admin while it runs. Medusa doesn't see the plugin's order lock, so the order's balance could end up wrong.

**How it knows the refund is the till's.** Medusa sends its own refund id (`ref_…`) to Stripe as the idempotency key, and Stripe keeps the key on the refund's `refund.created` event. A `ref_…` key with no such refund in Medusa is a refund that Medusa made and then lost. If a Medusa upgrade changes that key, the command refuses every refund; the plugin's tests fail on such an upgrade.

Before it writes, it logs the Stripe refund (id, amount, time, key) and the parked refund it pairs with it. The refund it adds in Medusa has the cashier's reason and a line saying who recorded it and when. The till shows only the cashier's reason.

**When it refuses.** It refuses and writes nothing when:
- the refund isn't parked, its goods haven't been received, or its money step never started;
- the Stripe refund is still pending, failed or canceled, or its payment, amount or currency is different;
- it was made more than 60 s before or 5 minutes after the till started the refund;
- the event is missing or has no key;
- the key isn't Medusa's. The refund was made outside Medusa, so use `apply-stripe`;
- Medusa already has that refund. Use `apply`;
- more than one refund could be the right one, in Stripe or at the till. When the other one was made in the Stripe Dashboard, the command names the `apply-stripe` run that settles it first;
- any other Medusa refund on the payment has no matching refund in Stripe, or no matching order transaction. A refund older than 30 days can cause this, because Stripe no longer proves it. That payment needs a manual correction.

**Not covered:**
- An order the till didn't create, paid through Stripe (#1491).
- A refund split over card and cash whose card part is recorded and whose session closed before `resume` (#1494). Run `resume` before closing the session.

**Two cases it can't tell apart:**
- A refund made in Medusa Admin that was also lost, for the same amount and in the same minutes as a till refund that never reached Stripe. The command would record the Admin refund as the till's.
- Another program that sends Stripe an idempotency key starting with `ref_`.

**Credit lines.** As with `apply-stripe`, a refund of more than the order owes adds a credit line after the refund is recorded. If that fails, the error says the refund is recorded and names the `apply-stripe <stripeRefundId>` run that finishes it. The cases that need a manual correction are the ones listed under `apply-stripe` above.

### Paying a parked refund again

`tally-ledger-resolve.js <commandId> resume money-not-sent` is for a till refund that is parked `money_unconfirmed` when nothing was paid. It sends the money, so it must be sure the customer doesn't already have it.

Plain `resume`, `move` and the till's own retry of an interrupted refund make the same check before they pay, whether the order was paid by card, in cash or both. A refund that runs through the first time is never checked.

**Check this yourself first.** The command reads Stripe and Medusa. It can't see money handed over any other way: cash from the drawer with no refund rung up, a bank transfer, a voucher. If the customer was paid back like that, don't run it.

**When it refuses.** `resume money-not-sent` writes nothing when:
- Medusa shows a refund on the payment that no till refund has recorded. Use `apply`;
- Stripe can't be read for one of the order's card payments, or Stripe and Medusa show different amounts refunded on one. Correct that first, then run it again;
- the customer may already have been paid back another way.

Plain `resume`, `move` and the till's retry refuse for the same reasons, but they receive the returned goods first. The refund then parks at step `refund` and nothing is paid. On a sale with a payment the plugin can't refund, they receive nothing and park as described under `payment_provider` above; `receive` records the goods there.

**How it decides the last one.** A refund on the order went unpaid when a card refund failed at Stripe, or when the parked refund was made at the till. Anything refunded on the order from then on could be the repayment, so the command refuses when it finds one of these:
- a refund made in Medusa Admin, or in the Stripe Dashboard and recorded with `apply-stripe`, including one in cash. It can be for any amount, because a repayment is sometimes made in parts;
- a till refund that gave money without taking goods back, or that also refunded shipping or an extra amount;
- a card refund on the order that failed at Stripe, when the parked refund itself isn't a plain return of goods.

Till refunds that only take goods back don't count as a repayment: each one pays for its own goods. "From then on" starts 60 seconds early, in case Stripe's clock and the database's differ.

**If the register session has closed,** the command pays nothing and parks the refund as `session_closed`. The customer may already have this money, so don't pay them because of that message. If Medusa shows the refund, or the customer is still owed all of it, run `move` to take it to an open session. On an order with a till card payment it then parks as `money_unconfirmed` again, because the customer may have been paid back in the meantime: run `resume money-not-sent` once more. On a cash-only order, `move` makes the same check and then pays it. `move` refuses a refund that is partly paid, for example the card part sent and the cash part not. No command finishes that one. Its record shows only the parts the plugin knows of, so first compare the payment provider's records and the order's refunds in Medusa, check whether the customer was paid another way, for example in cash from the drawer, and work out what they are still owed. Then give them only that by hand, and correct the refund's record manually (#1494).

**After that refusal.** The customer may still be owed some or all of the money. Work out how much, from the order in Medusa, its payments in Stripe and the till's refunds:
- **All of it:** if the returned goods were not received yet, `apply` can't record the refund. When a Medusa Admin return holds them, record them first with [`return <returnId> same`](#goods-returned-meanwhile); otherwise run `tally-ledger-resolve.js <commandId> receive` first. If the register session has closed, run `move` first and read what it answers: `move` continues the refund and can pay it, and then there is nothing left to refund. Otherwise refund the full amount of the parked refund in Medusa Admin, then run `tally-ledger-resolve.js <commandId> apply <medusaRefundId>` with that refund's id. If the parked refund was split over card and cash, do this for each unpaid part, on its own payment.
- **Nothing, because a refund made by hand in Medusa Admin already paid all of it:** if that refund is baselined, remove the entry first ([Removing a wrong baseline](#removing-a-wrong-baseline)). Then run `tally-ledger-resolve.js <commandId> apply <medusaRefundId>` with its id.
- **Only part of it, or nothing because it was paid back any other way:** no command settles this yet. It needs a manual correction. Don't make a refund of a different amount and `apply` it.

**It also refuses some refunds that are still owed.** For example, a customer is given a separate refund for a late delivery, in the Dashboard, in Medusa Admin or as cash at the till, while another refund is parked. The command can't tell that refund from a repayment, so it leaves the decision to you.

An old failure counts too. Once a card refund on the order has failed at Stripe, weeks ago or today, every later refund on that order that isn't a plain return of goods (shipping, goodwill, an extra amount) parks at step `refund` on `resume`, `move` and the till's retry, even with nothing paid twice. If the customer is owed all of it, refund it in Medusa Admin and `apply` it, as above (#1547).

**A Stripe Dashboard refund made during a resume.** The check reads Stripe before it pays, and the order lock doesn't cover Stripe. A refund made in the Dashboard in the seconds between that read and the payment isn't seen, and the customer is paid twice. A refund made in Medusa Admin in that window is caught. Don't refund in the Stripe Dashboard while a `resume` or `move` of the same order runs (#1548).

**A repayment it can't see.** If a failed refund was paid back by ringing up a plain return of other goods at the till, the command counts those goods as returned and owed, and pays the parked refund as well. Repay a failed or parked refund in Medusa Admin, or at the till as an amount without goods, never as a return of goods that didn't come back. If something added in Medusa Admin isn't paid yet, the till limits an amount without goods once a refund of the order was undone with `refund-failed`: collect the addition first or, if the customer doesn't have to pay for it, refund from the payment's own menu in Medusa Admin.

### Removing a wrong baseline

A baseline says that a Medusa refund was made outside the till. It is wrong when the refund is really a parked till refund's own money: for example, `baseline … hand-made` was run where `apply` was right, or `apply-stripe` on 0.7.0 recorded the till's own Stripe refund. The parked refund then can't be settled, because `apply` refuses a baselined refund.

```sh
npx medusa exec node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-refunds.js unbaseline <commandId> <medusaRefundId> <who> <reason words...>
```

`<commandId>` is the parked refund and `<who>` is your name, in quotes if it has a space. The command removes that one entry, keeps a copy with your name, the time and your reason in the order's `tally_refund_baselines_removed` metadata, and prints the `apply` command to run next. It sends no money and doesn't settle the parked refund: until you run `apply`, the refund stays parked.

**Check this yourself first.** For a refund made by hand in Medusa Admin, only you can know whether it was this parked refund's money. If it paid for something else, leave the entry in place.

**When it refuses.** It writes nothing unless the Medusa refund fits an unpaid part of the parked refund: same payment, same amount, not recorded by another till refund, and made no more than 60 seconds before the parked refund. It also refuses:
- a parked refund whose returned goods haven't been received yet. If the Medusa refund paid for it, run `tally-ledger-resolve.js <commandId> receive` first: it records the goods without paying. If a Medusa Admin return holds them, use [`return <returnId> same`](#goods-returned-meanwhile) instead. Then run `unbaseline` again.
- a Stripe entry with a pending credit line. Finish it with the `apply-stripe` command shown in the message.
- a Stripe entry if the parked refund's money step never started.
- an entry the till made itself, for refunds that were there before the order's first till refund;
- a Stripe refund made separately in the Dashboard: that entry is right;
- a Stripe refund that could belong to more than one parked refund, or that Stripe can't confirm. Those need a manual correction.

## Registers

TallyUI registers c2 syncs a till's drawer to the store: sessions, cash movements and closures (the Z). The contract is TallyUI ADR-068, and the plugin's design is [ADR 0019](../../docs/adr/0019-registers-on-the-server.md).
- **Five commands** go through the command endpoint and its ledger, in the `register` versions that `/info` lists: `register.session.open`, `register.session.transition`, `register.movement.record`, `register.movement.void` and `register.closure.submit`.
- **The `tally_register` module** stores them in `tally_register`, `tally_register_session`, `tally_register_movement` and `tally_register_closure`.
  - Unique indexes enforce one non-closed session per register, one closure per session, unique closure numbers and one void per movement.
  - Row locks in the service enforce gap-free closure numbers and no movement after its session's closure.
- **Business refusals** are per-command rejections, stored in the ledger so a replay returns them:
  - `register_session_already_open`, with `error.data.sessionId`;
  - `register_session_closed`, with no data;
  - `register_session_superseded`, with `error.data` `{ sessionId, supersededAt, newSessionId, supersededBy?, deviceId?, deviceName? }`, at every contract ([ADR 0022](../../docs/adr/0022-register-v2.md));
  - `register_closure_exists`, with `error.data.closureId`;
  - `register_closure_number_invalid`, with `error.data.counters`.
- **Commands apply in the order received.** `at` and `createdAt` are never compared. Any transition is accepted except one out of `closed`, and a same-status transition is a no-op. Every operation is replay-safe by its till-minted id.
- **Server figures:**
  - session results carry `session.expected` (per tender) and `session.salesCount`;
  - `register.closure.submit` results carry `closure.expected` and `closure.variance` (counted − expected), with no `salesCount`.
  - They're derived from the orders' `tally_payments` and the session's movements.
  - Orders count when completed, archived or canceled.
  - **Before the closure, a payment counts in the session it names** (`order.create` v17), whichever session its order belongs to. A payment that names none counts in its order's session, which needs an `order.create` v3 sale with a `sessionId`. A v1 or v2 sale doesn't show up until the closure.
  - After the closure, the closure's `orderIds` decide which orders count, and its `heldPayments` count as well. At the close the store compares each held payment with the orders it has. The stated amount stands when nothing is recorded, or when the recorded payment has the same method and isn't larger; otherwise the recorded payment counts and is stored with the closure. A sale that arrives after the close isn't compared.
  - **From register version 8, a closure can say what it leaves out.** `leftOut` is `{ orderIds, paymentIds }`: the sales and the card payments that were failed or unconfirmed when the till closed. A payment in `paymentIds` doesn't count, on an order or in `heldPayments`, when it isn't cash and is a payment on the store's own reader that a sale recorded. Any other id there is ignored and its payment still counts, so `leftOut` can't take a cash payment of a recorded sale out of the expected cash. For a held payment the method and amount that count follow the rule in the point above. An order in `leftOut.orderIds` isn't counted as a sale when the closure's `orderIds` lists it too; otherwise the id is ignored. It takes no money out. The store doesn't compare the lists of two closures: when one leaves a payment out and another holds it, or lists its order while the first didn't, the other one counts it.
  - `latePayments` lists card payments of earlier sessions that were decided since. The store keeps the list and returns it. It changes no expected figure, sales count, variance or refund total, here or in the session a line names.
  - A closure below version 8 still counts a card payment that is unconfirmed or failed.
  - When the store's figures decide a close, it checks and stores `expected` using the closure's `orderIds` and `movementIds`. Voids always apply. Held payments and refunds count by the same rules as after the close. The stored figure can differ from a later reading when a listed sale arrives after the close, when a sale the closure counted is refused after it, when a later closure claims a held payment this one already counted, when a payment this one both held and left out is recorded with its sale after the close, and after a register was opened again (next points).
  - A till that lost its local data and opened again lists only what it did since. Its closure also counts what the store had received, and finished, for the session before the last time it was opened again. A sale made before the loss that reaches the store later, and that the till doesn't list, is treated as omitted.
  - A sale or refund the store had received for that session before it was last opened again belongs to its closure, even when the closure doesn't name it. Another session's closure that lists the sale, or names the refund, counts it only if it was stored first. This also holds for a sale that was unfinished at that close: its cash went through that drawer. A refund that was unfinished can't finish on a closed session: a manager moves it to an open one with `tally-ledger-resolve <commandId> move`, and that session's closure counts it, unless it sends a list of refunds without it (medusapos/app#2006). Once Medusa's refund is recorded on it, `move` refuses too, and no command can finish it (#1494). Where the till's own figures decide a close, the store doesn't check this at the close; a later reading does. Payments that name a session still follow that session. A closure stored by an earlier plugin version keeps its stored figures; read again, it follows this rule, so it can show other figures than before when a register was opened again and another session's closure has the same sale or refund.
  - Known limit after a register was opened again, with a float of 11.00 and one cash sale of 10.00 made before the loss. The sale is still unfinished in the store at the close (parked for a manager, for example) and its cash is in the drawer: the close stops at +10.00, and neither the answer nor the log says why. Look first for commands of the session's sales with status `needs_admin` in `tally_command`. If a manager approves the close, it stores 11.00 as expected; once the sale is finished, a later reading shows 21.00 and variance 0. An unfinished refund doesn't stop the close (21.00 counted, 21.00 expected), and the closure keeps 21.00 when the refund is moved to another session and finished there.
  - Known limit for a refund that was finished before the register was opened again, but whose cash was paid out only after the reopened session closed, from the next drawer. The refund comes off the reopened session, also when its closure doesn't name it. With the same float and sale and a cash refund of 10.00, that session closes with 21.00 in the drawer and is stopped at +10.00 (11.00 expected). The next closure names the refund, with 1.00 in the drawer, and is stopped at -10.00 (11.00 expected). An honest cashier can be the one who is stopped. A manager who approves the next close stores a shortage of 10.00 there that doesn't exist, and the reopened session, read later, keeps the matching +10.00. To recognise the pair: the same refund, +X on the reopened session and -X on the next closure, which names a refund of an earlier session. Use a later reading of the reopened session, after its unfinished sales are settled, not the difference stored at its close. If it shows the matching +X, nothing is missing. If it doesn't, the refund may have been paid out twice. No screen links the two differences (medusapos/app#2003).
  - When two closures list the same sale, its payments that name no session count in the closure stored first. Two closures stored at the same moment can both have counted it: with a float of 11.00 and one listed cash sale of 10.00, both store 21.00 as expected. Read again later, the one whose storing began second shows 11.00; if both began at exactly the same time, both still show 21.00. The same can happen with a sale or refund that belongs to a reopened session's closure.
  - `GET /tally/v1/closures/{id}` lists what the closure of a session doesn't count, as `unlisted` (plugin contract 40, below). The till doesn't show the list yet (TallyUI/tallyui#3360). The store also writes a warning in the log on the first close that uses the store's figures, with the session id, how many sales, cash movements and payments on another session's sale were omitted, and up to 20 ids of each kind.
  - A sale finished as its register closed is in no closure: not in the one that closed, and not in the next session's. Once the closure is stored, its cash is not in any expected figure. If it was in the drawer when the drawer was counted, it shows as a surplus there; if it stays in the drawer, it is part of the float counted at the next opening. The till's Orders list marks the sale.
  - The till's own `tillExpected` and `counted` are stored unchanged as the fiscal record.
- **`POST /tally/v1/release-approvals`** checks a manager before the till releases a parked refund or a reader payment it can't check or cancel. The cashier sends the manager's `{ email, password }` with the cashier's own login. The manager needs `tally_pos:approve_variance` when RBAC is enabled. Success returns `{ approvedBy, approvedByName }`. Failed attempts share the limit with register approvals (`POST /tally/v1/register-approvals`), device clears (`POST /tally/v1/device-clear-approvals`) and closure recounts.
- **`GET /tally/v1/registers/{id}`** (the drawer id) returns `{ counters, session? }`: the register's counters, plus its latest session (the non-closed one first) with `expected` and `salesCount`. An unknown register is a `404`. It uses the same admin authentication and CORS as the command endpoint.
- **`GET /tally/v1/register-names`** (plugin contract 42) returns `{ registers: [{ id, name }] }`: the tills that opened a register, each with its latest name. `id` is the till's device id, the one an order carries as `tally_register_id`, not a drawer id. Tills without a name are left out. It lists at most 200 tills, the most recently opened first. Same authentication, `tally_pos:use` policy and CORS as the route above.
- **`GET /tally/v1/registers/{id}/closures`** returns `{ closures, more }`: the drawer's closures as submitted, newest first (by closure number). `limit` (1–100, default 50) and `before` (a closure number; pass the last row's `number` for the next page) page it; `from` and `to` (`YYYY-MM-DD`, inclusive) filter on the closure's business day, or its `openedAt` date when the till sent none. Each row carries the stored `tillExpected` and `counted`, not server-derived figures. From plugin contract 9, each row also carries `openingFloatMinor`, the session's counted opening float (left out when the session row is missing). From plugin contract 18, each row also carries `expected` and `variance` (per tender, in minor units), the figures the store judged the closure on; they are left out when the store did not judge it (a contract 1–2 close). From plugin contract 24 (register version 5), a row whose closure carried the cashier's count note also carries `countNote`, the note as stored (control characters other than line feeds removed, at most 1000 code points); it is left out when there is none, and `GET /tally/v1/closures/{id}` carries it the same way. From plugin contract 39 (register version 8), both routes also carry `leftOut` and `latePayments` as the till sent them; each is left out when the closure had none. From plugin contract 41, a corrected closure's row also carries `corrections`, oldest first and in the same shape as `GET /tally/v1/closures/{id}`; it is left out when there are none, and the row's recorded figures don't change. An unknown register is a `404`; a bad parameter is a `400` with a message. Same authentication, `tally_pos:use` policy and CORS as the routes above.
- **`unlisted` on `GET /tally/v1/closures/{id}`** (plugin contract 40) lists the sales, refunds and cash movements of the closure's session that the closure doesn't count. It is worked out each time the closure is read, so it can change after the close, and it changes no figure. Only this route carries it, not the closures list or the recount's answer.
  - `sales` and `refunds` each have `count`, `byMethod` (minor units) and `rows`; `movements` has `count` and `rows`. The rows are the newest 50. The count and the amounts cover up to the newest 1,000; `more: true` says that the list stopped there and may not be complete.
  - Each sale and refund has a `state`. `not_listed`: the store has it, and this closure doesn't count it. `unfinished`: the store hasn't completed the sale or the refund (for example, it is parked for an administrator); a refund's amounts are then what was asked, not what was paid. `counted_elsewhere`: another closure names it or received it before a reopening, and `closureNumber` is that closure's number on its own register. When this closure does so as well, the one stored first has it. An `unfinished` sale or refund has a `closureNumber` too when it belongs to another closure in this way, unless a payment of the sale names this session or the sale has no payment. A row with a `closureNumber` is left out of `count` and `byMethod`, because its money belongs to the other closure: that one counts it, lists it as missing, or left it out in its `leftOut`. (A closure that named a refund before it was paid keeps its stored figure without it.)
  - Of another session's sale it shows only the payments that name this session. A payment in the closure's `heldPayments` is not shown, also when the store later recorded another amount for it. Sales the store refused, voided movements, what the closure names in `leftOut`, and a sale whose payments all belong to another session or closure are not shown, also when that other session never gets a closure.
  - When the till's own figures were stored (it had unsynced sales the store didn't hold, or it closed with register version 1 or 2), an unfinished sale or refund that the closure names isn't shown either: those figures already have it. If an earlier closure names it too, that one's list still totals it. For a reopened session with such figures the list is only a hint: it takes everything received before the reopening as counted, while the till's figure starts from the cash counted at that moment. So it can name an unfinished cash sale from before the reopening although its cash was in the drawer when it was counted, for example on a till that lost its data. Compare the sale's time with the time of the reopening ([#2127](https://github.com/medusapos/app/issues/2127)).
  - The list follows what the closure would count now, and the stored `expected` doesn't change. A sale or refund that the closure names and that is finished, or arrives, after the close leaves the list. When the stored `expected` is the store's own figure, it doesn't have that sale or refund.
  - A sale whose till id is in `orderIds` but that hasn't reached the store can't be listed; `unsyncedCount` is the sign for those.
  - When the list can't be read, the closure is returned without `unlisted` and the store logs a warning.
- **`GET /tally/v1/orders`** returns TallyUI's `StoreOrderPage` (`{ orders, hasMore, total }`): the non-draft orders on the till's sales channel, till sales and others alike, newest first. It is read-only and its money is display-only, in minor units. `page` (from 1) and `perPage` (1–100, default 25) page it; `search` (digits match the order number, anything else Medusa's order search), `status`, `customerId`, `registerId` (the till's device id) and `after`/`before` (ISO instants ending in `Z`) filter it. **Different from v2.** The `customerId=guest` filter (plugin contract 34) lists only orders with no customer and no email (`customer_id` is null and `email` is null or empty). Up to plugin 0.9.0 it also listed orders with an email but no customer. Core's `cashierId`, `paymentMethod`, `storeId` and `createdVia` get `400 unsupported_order_filter` with the `fields`; a bad parameter is `400 invalid_query`. Same authentication, `tally_pos:use` policy and CORS as the routes above. `allChannels=true` (plugin contract 4) lists every sales channel's orders with the same filters instead of only the till's. With plugin contract 6, `ids` (1–100 comma-separated order ids) limits the page to those orders. With plugin contract 6, a refund the till made carries `lines` (`orderLineId`, `quantity`, `netMinor`, `taxMinor`), and a refund made in Admin carries none. From plugin contract 7, each product line carries `soldTotalMinor` and `soldTaxMinor` (its total excluding tax and its tax as sold, before any return) and `returnedQuantity` (the sum of Medusa's requested, received and dismissed return quantities). From plugin contract 10, an order whose sale took cash rounding carries `cashRoundingMinor`, the signed sum of its `tally_cash_roundings` (left out when zero). From plugin contract 11, a refund that handed back cash rounding carries `cashRoundingMinor`, signed, from its `tally_refund` row (left out when zero); the money the till handed back on that refund is `amountMinor + cashRoundingMinor`. From plugin contract 13, a refund that handed back only cash rounding has its own entry, after the Medusa refunds, with the `tally_refund` id, `amountMinor` 0, its lines and its `cashRoundingMinor`, so each rounding and each refunded line the till handed back sits on exactly one refund entry (#780). It shows full order rows, customer name and email included, from every channel to any user with `tally_pos:use`, matching v2 parity where a WCPOS cashier sees every store order.
  With plugin contract 23, `modifiedAfter` (an ISO instant ending in `Z`) returns orders whose order row changed, whose payment was created (authorized), captured or cancelled, or whose refund was recorded or till refund changed at or after that instant. If more than 5000 orders last updated before that instant had qualifying money changes, the route returns `400 invalid_query` and asks for a later instant; this cap counts orders in channel scope and created before `before` (if supplied), regardless of the other filters.

- **`GET /tally/v1/permissions`** (plugin contract 31) sets `permissions.editOrders` to `true` for any signed-in user when RBAC is off and only for users with both `order:read` and `order:update` when RBAC is on.
  Plugin contract 32 adds `permissions.editVariants`, which is `true` for any signed-in user when RBAC is off and only for users with `product_variant:update` when RBAC is on.
  Plugin contract 36 adds `permissions.editProductDetails`, which is `true` for any signed-in user when RBAC is off and only for users with `product:update` when RBAC is on.
  With RBAC on, the "POS manager" role still updates variants and may change only a product's name, status and categories unless another role on the same login grants `product:update`. Both POS roles have `order:read` but not `order:update`: they read the store's orders, and `editOrders` is `false` for them. When they edit a customer, both may change the email, name, phone, company and addresses, and nothing else. They may also add a customer, as before. The plugin knows the two roles by a mark the role script gives them, or by their original names, so they may be renamed once the script has run without an error. A role that gets permissions from one of them has the same limits on what it may edit; to allow a person more, give their login a second role of your own.
- **`GET /tally/v1/promotions`** (plugin contract 8) returns `{ coupons, limit, truncated }`, with at most 100 coupons sorted by code. `truncated` is also true when the query reaches its 1000-promotion load limit. With plugin contract 33, supplying any of `q` (every word must match the code or campaign name, ignoring case), `offset` (default 0) or `limit` (1–100, default 100) returns `{ coupons, count, offset, limit, truncated }` with an exact match count unless the scan reaches 20,000 promotions and sets `truncated` to true. It lists active, non-automatic item discounts (not buy-get) within their campaign window, allowed on the till's sales channel, with uses and campaign budget remaining. Optional `currency` (three letters, case-insensitive) is lowercased and must match the stored currency code exactly if the discount has one. Each row has `code`, `label` (campaign name or null), `type`, `value` (percentage or fixed amount in minor units), `currency` (stored code for fixed, otherwise null) and `endsAt` (ISO instant or null). Same staff authentication, `tally_pos:use` policy and CORS as the routes above. Per-customer budget codes are not listed but can still be typed. A typed code outside the list is still priced and applied as before; a listed code can still be refused if the sale would overrun its budget or does not meet its rules.

**The naming trap:** `order.create`'s `registerId`, stored as order metadata `tally_register_id`, is the **till's device id** (ADR 0017). The register commands, the `tally_register` tables and `/tally/v1/registers/{id}` mean the **drawer**. Never join the two.

## Receipt email

`POST /tally/v1/orders/:id/receipt-email` with `{ email, saveToBilling?, clientEmailId? }` emails a receipt; `id` is the Medusa order id the till received as `serverRefs.orderId`, and only till orders are accepted. `saveToBilling` is accepted but not applied yet (`savedToBilling: false`). `clientEmailId` (1 to 64 characters) names one press of Send: a repeat with the same id, order and address sends nothing and answers 202 with the first `notificationId`. A repeat of an id whose send failed is sent again. While a send is under way, a repeat answers 502 `receipt_email_failed`; after 5 minutes without a result it is sent again. Without the field every request sends.
It sends through the Notification Module on channel `email` with template `tally-pos-receipt`; the store maps that id to its provider's template.
Template `data` contains `order` (money in minor units; `order.customerTaxIds` lists the sale's customer Tax IDs as stored, each `type`, `value` and optional `country`, empty when none, with the till's labels in `WCPOS_TAX_ID_LABELS` from `@tallyui/pos`) and `posTotals` (the till's `tally_pos_totals`).
`order.payments` lists how the sale was paid, as the till recorded it: `method`, `methodId`, `amountMinor`, `tenderedMinor` and `changeMinor`, the last two and `methodId` `null` when the till recorded none. It is empty for an order without such a record. A card reader payment is listed only once the store has captured it: one that failed or isn't confirmed yet is left out, so the list can add up to less than the total. A payment recorded later in Medusa Admin isn't in it. With cash rounding the list adds up to the rounded amount; `posTotals.settlement.cashRoundingMinor` has the difference. Apart from that the amounts aren't compared with Medusa's payments, and references of card payments are left out.
`order.note` is the order's note (`tally_note`) or `null`. Someone who may edit orders can change it after the sale; the email has the note of the moment it is sent. **A note can be meant for the staff: print it only if yours are for the customer.**
`order.customer` has the `name` (first, then last) and `company` of the sale's billing address, each `null` when it has none. A sale without one has `null` for both, also when the order is linked to a customer in Medusa. For a sale billed to an address outside the region they stay as they were at the sale. Medusa keeps the data of every email it sends, so the name, the note and the payments are stored with the notification too.
After goods came back, `order` keeps the figures of the sale, as the till's own receipt does: `items[].returnedQuantity` says how many units came back, and `order.refundedMinor` how much Medusa recorded as refunded on payments that weren't canceled. Print them if your template should name the refund. Shipping that was added to the order in Medusa after the sale, such as the charge for the return, is not in these figures; until goods came back it is part of Medusa's total and so of the email.
`refundedMinor` is Medusa's exact amount: cash handed back can differ by the cash rounding, and money paid by hand counts once Medusa has a refund for it.
Two cases keep Medusa's current figures, as before: an order with no returned units, and an order with an item the till didn't sell, for example after an exchange or after an item was added in Medusa Admin. Money refunded without goods can already have lowered that total, so don't subtract `refundedMinor` from `order.totalMinor`; `posTotals` has the total of the sale.
Responses: 202 accepted; 400 `invalid_payload`; 404 `order_not_found`; 502 `receipt_email_failed`; 503 `receipt_email_unavailable`.
A store needs a Notification Module provider on channel `email`. For a dev store, add this to `defineConfig` (the local provider logs instead of sending): `modules: [{ resolve: '@medusajs/medusa/notification', options: { providers: [{ resolve: '@medusajs/medusa/notification-local', id: 'local', options: { name: 'Local Notification Provider', channels: ['email'] } }] } }]`

## Order note

`GET /tally/v1/orders/:id/note` and `POST /tally/v1/orders/:id/note` (plugin contract 35) read and change the note of a finished order, kept in the order's `metadata.tally_note`. Any order that is not a draft is accepted, a web order too. Same staff authentication, `tally_pos:use` policy and CORS as the routes above; the login must also be allowed to edit orders in Medusa (`permissions.editOrders`).
GET answers `{ orderId, note }`, with `null` for no note. POST takes `{ note, expectedNote }`, each text or `null`: `expectedNote` is the note the till last read. The new note is trimmed, and a blank or `null` note removes the key. Only that key and the order's `updated_at` change.
Responses: 200 `{ orderId, note }`, also when the order already has this note; 400 `invalid` (a missing field, over 1000 characters, or text Postgres can't store); 403 `forbidden`; 404 `order_not_found`; 409 `order_canceled`; 409 `note_changed` with the stored `note` when it is not `expectedNote`.

## Customer display

These routes implement TallyUI's customer-display signalling seam (`DisplaySignalling`, TallyUI ADR-085): a second device shows the sale to the customer, paired to one till, with WebRTC signalling and a snapshot fallback carried through the store. TallyUI's `displaySignallingContract` runs against them in `integration-tests/http/display-signalling.spec.ts`. The `tally_display` module keeps the devices, codes, pending pairings, displays, signals, snapshots, failed-claim windows and adoptions; it prunes lazily on every call.

**Till side.** Admin authentication and `tally_pos:use`, CORS from `adminCors`, and the capability `customer_display.pair`, which is the policy `tally_pos:pair_display` (in both POS roles; with RBAC off, every POS user holds it). Every call except the first carries the till device in `X-Tally-Device-Id` and `X-Tally-Device-Key`. A call is refused `forbidden`, then `device_refused`, then `not_found`, and a refused call changes nothing.

| Method | Path | Body → answer |
|---|---|---|
| POST | `/tally/v1/display-devices` | `{ deviceId }` → `201 { deviceKey }` (the key is returned this once) |
| POST | `/tally/v1/display-codes` | → `201 { code, expiresAt }` |
| GET | `/tally/v1/display-pairings` | → `200 { pairings }` |
| POST | `/tally/v1/display-pairings/:claimId/confirm` | → `204` |
| POST | `/tally/v1/display-pairings/:claimId/decline` | → `204` |
| GET | `/tally/v1/displays` | → `200 { displays }` |
| DELETE | `/tally/v1/displays/:displayId` | → `204` |
| POST | `/tally/v1/displays/:displayId/signals` | `{ type, payload }` → `204` |
| POST | `/tally/v1/display-signals/drain` | → `200 { signals }` |
| PUT | `/tally/v1/displays/:displayId/snapshot` | `{ snapshot: <any JSON> }` → `204` (body limit 256 kB) |

**Display side.** No login; CORS from `adminCors` (the display page is the app's web origin). The display's token goes only in `X-Tally-Display-Token`, never in a URL.

| Method | Path | Body → answer |
|---|---|---|
| POST | `/tally/v1/display/claim` | `{ code, displayName, token? }` → `201 { claimSecret, checkCode }` |
| POST | `/tally/v1/display/collect` | `{ claimSecret }` → `200 { status: 'pending', checkCode }` or `{ status: 'paired', displayId, token }` |
| POST | `/tally/v1/display/signals` | `{ type, payload }` → `204` |
| POST | `/tally/v1/display/signals/drain` | → `200 { signals }` |
| GET | `/tally/v1/display/snapshot` | → `200 { snapshot }` (`null` when none is held) |
| GET | `/tally/v1/display/info` | → `200 { customerDisplay }` (the same object `/info` carries) |

**Errors** are `{ code, message }`, with one fixed message per code that never names a key, token, secret, code or hash: `forbidden` 403, `device_refused` 403, `token_refused` 403, `not_found` 404, `limit` 429, `rate_limited` 429, `claim_refused` 403, `collect_refused` 403, `too_large` 413. No plugin refusal is 401: a codeless 401 is Medusa's own missing or expired session. A malformed body is 400 with code `server`; a signal's `type` is `offer`, `answer` or `ice`, and its `payload` a string of at most 65 536 characters.

**Secrets.** Device keys, claim secrets and display tokens are 128 bits from `crypto.randomBytes`, base64url, stored only as SHA-256 hex and compared in constant time. The token is made at a display's first successful collect, so it exists in plaintext only in that answer. Pairing codes are 6 digits from `crypto.randomInt`, single use, live 10 minutes; a device holds at most 5 unspent codes. A snapshot is kept for 60 s, at most 204 800 bytes as `JSON.stringify(snapshot)` gives it. A code is claimable only while unspent and unexpired; the first claim spends it. Displays unseen for 30 days are pruned with their token, snapshot and signals, and devices idle 30 days that own nothing.

**Failed claims** are limited to 5 a minute per source and 20 a minute store-wide, so a store-wide pause ends within a minute after the failures stop; once either limit is reached, every claim is refused before it waits on other display traffic until the window ends. Refused token and collect calls share a limit of 20 a minute per source, using the same source key as failed claims; this count is held in memory per server process and resets on restart. Once the limit is reached, all four calls answer `rate_limited` until the window ends, valid tokens included. The source is Express's `req.ip` (an IPv6 address counts by its /64). Medusa sets Express's `trust proxy` to one hop, so `req.ip` is the last `X-Forwarded-For` entry: a store behind exactly one reverse proxy (which sets that header) gets the client's address. A store reached directly, with no proxy in front, lets a client choose its own per-source key with that header, so there the per-source limit is advisory only. What still holds is the store-wide limit and the cashier's confirm of the display's check code on the till. Medusa sets this in its Express loader; the plugin does not change it. Displays behind one shared address, such as a shop's NAT, share the per-source limits: TallyUI's display client forgets a refused token and stops polling, so an unpaired or pruned display costs at most two refusals when it starts and none after, and only ten or more such displays starting within one minute can reach the limit, which leaves the shop's paired displays offline, still paired, until the window ends.

**Advertisement.** `GET /tally/v1/info` carries `customerDisplay: { v: 1, iceServers, snapshot: 1 }`, the shape TallyUI's `parseDisplayAdvertisement` reads. A paired display reads the same object from `GET /tally/v1/display/info` with its token in `X-Tally-Display-Token`, since `/info` needs a login. `iceServers` is the plugin option `customerDisplay.iceServers` when it is a valid list (only `stun:`, `stuns:`, `turn:`, `turns:` URLs; a TURN entry needs `username` and `credential`; `[]` means LAN only), else the two default STUN servers, with one warning at start when the option is invalid. The defaults are TallyUI core's: `stun:stun.cloudflare.com:3478` (Cloudflare) and `stun:stun.l.google.com:19302` (Google), so with no option set, the till's and the display's browsers contact those two operators to learn their public addresses. Set `customerDisplay: { iceServers: [] }` to keep display traffic on the local network and contact neither.

**Admin reset.** From the store's directory, `npx medusa exec node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-display-reset.js <deviceId>` deletes that till device with every display, token, snapshot, code, pending pairing and signal it owns, so the id registers as a new device. Use it for a lost or replaced till; its displays pair again.

## Experimental sync (G4)

This is a change journal and two read routes for TallyUI's G4 sync experiment. The design is [ADR 0020](../../docs/adr/0020-medusa-side-of-g4-sync.md), and the event evidence is the [G4 events spike](../../docs/spikes/g4-medusa-events.md). **It's experimental and unversioned:** the route shapes and the `sync: [1]` capability may change without a version bump until TallyUI's G2 names the driver interface. **It's off by default.**

- **The switch** is the plugin option `experimentalSync: true`. When it's off, the subscriber writes nothing, both routes answer `404`, and `/tally/v1/info` doesn't list `sync`. The dev store reads it from `TALLY_EXPERIMENTAL_SYNC=1`.
- **The `tally_sync` module** keeps:
  - a `tally_change` journal (a gap-free `bigserial` `seq`, the collection, the object id, and `upsert` or `delete`);
  - a one-row `tally_sync_state` (the epoch and the price-list watermark).

  The first route call mints the epoch and backfills one `upsert` row per live product, once. There's no retention in G4.
- **What feeds the journal:**
  - One subscriber listens to the module entity events for products, variants, options and option values, prices, inventory levels and items, and to the product↔sales-channel, variant↔price-set and variant↔inventory-item link events. It resolves each to its product ids. The op is `delete` when the product is soft-deleted, `upsert` otherwise.
  - **Price lists emit no event** when they're updated, change status, or start or end. A watcher covers them: it runs on every `/changes/tick` (at most once every 5 s per process) and every minute as a scheduled job. It journals the products of any price list whose `updated_at` passed the watermark, or whose `starts_at` or `ends_at` fell since the last run.
- **`GET /tally/v1/changes?since=&limit=&collections=&epoch=`** returns `{ epoch, head, horizon, changes: [{ seq, collection, id, op, revision }], more }`. A cursor from another epoch, one ahead of `head`, or `since > 0` without an `epoch`, gets `410 { code: 'cursor_expired', epoch, head }`.
- **`GET /tally/v1/changes/tick?since=&epoch=`** returns `304` when nothing changed, otherwise `{ epoch, head, horizon }`.
- Both routes use the same admin authentication and CORS as the command endpoint.

**Only writes made by the server (or its workers) are journaled.** Events reach subscribers in the process that wrote. On the local bus they never leave it, and on the Redis bus they're dropped at the emitter when that process has no subscriber for them (spike findings).
- **`medusa exec` scripts are not journaled.** On the local bus, 5 of 5 direct price writes from `medusa exec` committed, and none reached the journal: no subscriber ran before the script exited.

  **Catch up with a rescan** after an import, a script or raw SQL, from the store's backend directory: `npx medusa exec ./node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-sync-rescan.js <since>`. `since` is a required ISO timestamp that must include a timezone (`Z` or `±hh:mm`, e.g. `2026-09-29T10:00:00Z`): use the time the import or script started, a little earlier to be safe; duplicates are harmless. It journals every product whose row, variants, prices, inventory items or levels, options, option values, inventory-item and price-set links, or sales-channel links have an `updated_at` or `deleted_at` after `since`. A soft-deleted product gets `delete`, any other `upsert`. It doesn't cover price lists, which are the watcher's job (any `/changes/tick` runs it), or hard-deleted rows. With `experimentalSync` off it does nothing, and before the first route call it logs `journal not initialized`. The path above assumes the plugin is installed under the backend's own `node_modules`; in a hoisted monorepo, point `medusa exec` at wherever `@medusapos/medusa-plugin` resolves instead, for example with `node -p "require.resolve('@medusapos/medusa-plugin/package.json')"` (documentation only, not something we run).
- **Catalogue changes made by a script** reach tills through a rescan, or sooner through a later edit of the same products. Before initialization, the install backfill covers them.
- **A demo reset** clears the journal and the sync state, so the next route call mints a new epoch. Every till's cursor then answers `410 cursor_expired`, and the till resyncs.

**Journal ordering:** every journal write takes one advisory lock, so `seq` order is commit order and a cursor never skips a row. The lock wait is capped at 10 s. An event that times out is retried once, then logged as `tally_sync: journal lock timeout: … dropped` with its event name and id.

**Not covered**, so these reach tills only through a later edit (or, from P3, the digest audit):
- writes from `medusa exec` scripts or any other process that doesn't run the server, and raw SQL;
- rows Medusa hard-deletes (a price removed through a price-set update, option values, product↔option links), when no sibling event fires. Every admin workflow measured does fire one.
- a price-list change whose transaction commits longer than 10 s after its `updated_at` (the watermark lags `now()` by 10 s);
- an event dropped after its lock-timeout retry;
- an event lost if the process crashes between the commit and the subscriber (ADR 0020, E2.1).
