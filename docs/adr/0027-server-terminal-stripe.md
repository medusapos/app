# 0027. A web till takes card on a Stripe smart reader through Medusa's payment module

Status: Accepted (front desk 2026-12-10: design approved with amendments A1-A4 and rulings D1-D5, below)
Date: 2026-12-10
Implements: TallyUI's server terminal contract (the 4 Dec VendurePOS collect contract) for Medusa, read from `@tallyui/core` / `@tallyui/pos` 6.23.0.
Amends: ADR 0026 (refunds), in its section 5 below.
Cites were read against main at 3eba8455 (2026-12-10). Each PR's spec re-checks the ones it touches.

## Context

AUDIT row 23 (`docs/v2-parity/AUDIT.md:37`) is **Missing**. Today a card is an `external` payment:
- The app offers only TallyUI's default pair. `TILL_PAYMENT_METHODS = defaultPaymentMethods()` (`apps/expo/lib/card-payments.ts:5`), and the card descriptor is `capture.mode: 'manual'` (TU core `src/types/payment-methods.ts:82-97`).
- The cashier keys the reader's receipt number into Terminal reference (`components/src/sale/tender-pane.tsx:485,532`).
- Settings › Card readers (`apps/expo/app/settings.tsx:397-424`) lists the providers in the plugin option `terminalProviders` as "Not paired". It has no action (`:411-416`).

TallyUI already ships every client piece of a server-driven reader.

**The contract** (core `src/types/server-terminal.ts`):
- `ServerTerminalClient.collect | status | cancel`.
- `CollectRequest {clientPaymentId, amountMinor, currency, readerId, paymentIntentId?}`.
- States are `pending | authorized | declined | cancelled`. "authorized: the card holds the money and the server captures it when the order is recorded."
- Refusal codes: `unknown_payment`, `client_payment_id_reused`, `payment_recorded`, `already_captured`, `payment_cancelled`, `unknown_reader`, `reader_busy`, `reader_offline`, `store_configuration`, `invalid_payload`.
- On cancel, the POS releases the leg only on an ok `cancelled` answer or a `payment_cancelled` refusal. An ok `declined` answer or an `unknown_payment` refusal keeps the leg held.

**The driver** (pos `src/payment-driver/server-terminal-driver.ts`):
- `captureModes: ['server']`, `refund: false`.
- It calls `collect`, then `status` every `pollMs` (default 1000 ms) for up to `maxPolls` (default 120) pending answers, then cancels with `timed_out`. It makes `retries` (default 2) extra attempts on a retryable refusal or a thrown call (`:159-185`).
- After a break with a known intent, it sends one cancel and then reads status (`:193-200`).
- `settled()` (`:11-22`) maps `authorized` to captured, `cancelled` to cancelled, `declined` to declined, and a `payment_cancelled` refusal to cancelled.
- `NO_HOLD_REFUSALS` (`:9`) is `reader_busy`, `reader_offline`, `unknown_reader`, `store_configuration` and `invalid_payload`. These prove no hold was made, so the leg is declined. Any other failure throws `PaymentStateUnknownError` and the leg stays held.
- `void()` sends `cancel` (`:108-123`).

**What the till sends.** A server leg gets a UUID id (`use-sale.ts:650`). That id is the `clientPaymentId`, and the leg is recorded with `captureMode: 'server'` and `paymentIntentId` (`finalize.ts:286-292, 375-386`).
- order.create sends it as `{clientPaymentId, method: 'external', amountMinor, reference: paymentIntentId, methodId? (v10+)}` (pos `src/pos-order/command.ts:289-298`). The comment there reads "the store verifies a server leg's PaymentIntent from reference".
- The store answers capture problems as order.create **warnings**, not refusals:
  - `payment_capture_failed {clientPaymentId, paymentIntentId, holdReleased}`
  - `payment_capture_uncertain {clientPaymentId, paymentIntentId}`

  (core `src/types/commands.ts:191-201`, parsed at `core/src/server/command-result.ts:179-189`.)
- A reopened order can void its server hold through the driver (`use-sale.ts:1531-1548`).

**The plugin today:**
- order.create checks the payments against the total:
  - `tender_mismatch` (`workflows/tally-order-create/plan.ts:119-125`)
  - `underpaid` / `overpaid` (`:127-133`)
- It stores them raw in `order.metadata.tally_payments` (`plan.ts:181`).
- It records one `pp_system_default` collection for the whole total, marked paid (`workflow.ts:236-244`, provider constant `resume.ts:12`).
- Resume parks any other provider as `needs_admin` (`resume.ts:31-35`).
- Refunds load the order's first live payment (`tally-order-refund/execute.ts:77-78`) and refuse a provider other than the system one (`:412`).
- `PLUGIN_CONTRACT = 20` (`src/api/tally/v1/versions.ts:47`). order.create accepts versions 1-12 (`versions.ts:10`).
- The dev store and the integration `plugin-app` register no payment provider (`dev/medusa-store/apps/backend/medusa-config.ts:5-30`, `integration-tests/plugin-app/medusa-config.ts:4-20`).
- CI has one secret, `RXDB_PREMIUM` (`.github/workflows/ci.yml:45`).

**Medusa 2.21 facts this design rests on:**
- `@medusajs/payment-stripe` (`dist/core/stripe-base.js`) is a full `AbstractPaymentProvider` for PaymentIntents. It has no Terminal or reader calls.
  - `initiatePayment` (`:140-161`) passes `payment_method_types`, `capture_method` and `metadata` from the session data, always stamps `metadata.session_id`, and uses the session id as the Stripe idempotency key.
  - `getStatus` (`:386-417`) maps the PI's state:
    - `requires_capture` → AUTHORIZED
    - `succeeded` → CAPTURED
    - `canceled` → CANCELED
    - `requires_payment_method` → ERROR if it has a `last_payment_error`, else PENDING
  - `cancelPayment` tolerates a PI that is already cancelled, and `capturePayment` tolerates one that already succeeded (`:165-199`).
  - `refundPayment` calls `refunds.create({payment_intent, amount})` (`:203-223`).
- `normalizePaymentIntentParameters` (`:32-66`) uses `extra?.automatic_payment_methods ?? (options.automaticPaymentMethods ? {enabled:true} : undefined)`. So a registration with `automaticPaymentMethods` on cannot have it switched off from session data.
- Provider instances live in the payment module's private container (`paymentProviderService_`). A plugin cannot reach a provider's Stripe client.
- `authorizePaymentSession` (`@medusajs/payment dist/services/payment-module.js:218-273`):
  - It returns early once a session has a payment and `authorized_at` set.
  - Otherwise it asks the provider, creates the `Payment` row, and, **if that insert fails, cancels the payment with the provider** (`:261-268`).
  - `payment.payment_session_id` is unique (`migrations/Migration20240806072619.js:16`).
- The Stripe webhook acts on any PI carrying `metadata.session_id` (`stripe-base.js:418-500`). Medusa's `processPaymentWorkflow` authorizes the session when no cart is linked (`core-flows dist/payment/workflows/process-payment.js:141-153`). Stripe webhooks are account-wide, so a store that has the web Stripe webhook set up will also deliver Terminal PI events to it.
- An order can carry more than one payment collection. They are linked as `createOrderPaymentCollectionWorkflow` does (`core-flows dist/order/workflows/create-order-payment-collection.js:48-56`). The order's payment status aggregates across all its collections (`order/utils/aggregate-status.js:25-28`).

**Stripe facts** (docs.stripe.com, fetched 2026-12-10, server-driven integration):
- A Terminal PI needs `card_present` in its allowed payment method types; `capture_method: manual` is allowed.
- `POST /v1/terminal/readers/{id}/process_payment_intent` hands the PI to the reader. The call is acknowledged straight away, and the outcome comes from the Reader's `action.status` (`in_progress | succeeded | failed`), the PI status, or the `terminal.reader.action_*` webhooks.
- `POST /v1/terminal/readers/{id}/cancel_action` resets the reader. It fails with `terminal_reader_busy` while an authorization is under way.
- Errors on reader calls:
  - `terminal_reader_busy`: only one payment runs at a time.
  - `terminal_reader_offline`: no signal from the reader for 2 minutes.
  - `terminal_reader_timeout`: "retry", and "on rare occasions … a false negative": the reader did get the command.
  - `intent_invalid_state`
  - `connection_error` as an action `failure_code`: "fetch the PaymentIntent status to verify if the payment is successfully authorized".
  - `customer_canceled`
- "You must manually capture PaymentIntents within **two days** or the authorization expires."
- After a decline, Stripe recommends reusing the PI. If a new PI is made instead, "you must cancel the failed PaymentIntent to prevent double charges".
- Testing: `POST /v1/test_helpers/terminal/readers/{id}/present_payment_method` with `type=card_present` and `card_present[number]`. Decline cards:
  - `4000000000000002` → `card_declined`
  - `…9995` → `insufficient_funds`
  - `…0069` → `expired_card`
  - `…0119` → `processing_error`
  - `4000000000005126` → the refund fails asynchronously

  "This integration type doesn't support offline card payments."

**v2 behaviour** (`~/Projects/docs/versioned_docs/version-2.x`):
- "Each till keeps its own reader: what you connect here is not shared with your other tills" (`hardware/card-readers/index.mdx:14`).
- Smart reader rows read **Use this reader**, **Selected**, or **Set by the store** when tills are locked to the store's default reader (`:46-60`).
- The store sets **Default terminal** and **Enabled terminals** (`payment/gateways/stripe-terminal.mdx:97-98`).
- The till ticks off **Sent**, **On terminal**, **Approved**, **Captured**. It has **Cancel on terminal**, and a decline offers **Try again** / **Choose another way** (`:217-245`).
- A restricted key needs Terminal, PaymentIntents and Refunds set to Write (`:113`).

## Decision

The card-present PaymentIntent is **a Medusa payment session on the stock Stripe provider**. Its whole money lifecycle runs through Medusa's payment module: create session, authorize, capture, cancel, refund.

The plugin adds **a narrow Stripe Terminal client** for the four reader calls that the provider interface has no place for. It adds **one record table** keyed by `clientPaymentId`. It also adds three routes for TallyUI's contract and one route for the reader list.

order.create links each card leg's collection to the order and captures it after the order is recorded. order.refund refunds a card leg through its own Medusa payment.

The app wires TallyUI's `createServerTerminalDriver` last, behind a plugin contract, so a till on an older plugin keeps today's `external` card.

## Details

### 1. The PaymentIntent lives in Medusa's payment module, on a dedicated Stripe registration

**Decision: (a), the payment module plus the stock `@medusajs/payment-stripe` provider.** There is no fork and no subclass.

**The collect path:**
1. `paymentModule.createPaymentCollections({currency_code, amount})`.
2. `createPaymentSession(collection.id, {provider_id, currency_code, amount, data})`, where `data` is `{payment_method_types: ['card_present'], capture_method: 'manual', metadata: {tally_client_payment_id, tally_register_id}}`.
3. The PI id is `session.data.id` (`stripe-base.js:157`).

Authorize, capture, cancel and refund go through `authorizePaymentSession`, `capturePaymentWorkflow`, `cancelPayment` / `deletePaymentSession` and `refundPaymentWorkflow`. Admin then shows each card leg as a real Stripe payment on the order, and Medusa's own capture and refund rules apply.

**The plugin-private Stripe client.** It is `src/modules/tally-terminal/stripe-terminal.ts`, calling Stripe's REST API with `fetch`, with no `stripe` SDK dependency. The SDK is not a safe dependency here: the provider nests `stripe@15.12` while `@medusajs/payment` hoists `stripe@19.1`, so the plugin would get whichever copy the store's package manager hoists (R5). It makes only these calls:
- `terminal.readers.list({location})`
- `terminal.readers.retrieve`
- `terminal.readers.processPaymentIntent`
- `terminal.readers.cancelAction`
- `paymentIntents.retrieve`, read only
- `refunds.list` (`GET /v1/refunds`), read only: the sweep's and card resume's refund check (R4, #1108)
- in test mode only, `testHelpers.terminal.readers.presentPaymentMethod`

**No call that creates, captures, cancels or refunds a PI happens outside the payment module.**

The stated reason for the client:
- `AbstractPaymentProvider` has no reader concept.
- The provider's Stripe instance sits in the module's private container.
- The other route, a custom provider subclassing `StripeBase` through a deep import of `dist/core/stripe-base`, couples us to a package with no `exports` map, so any Medusa patch could break it. Rejected.

**A dedicated registration.** The store registers the provider a second time for the till: `{resolve: '@medusajs/medusa/payment-stripe', id: 'terminal', options: {apiKey, capture: false}}`, which gives `pp_stripe_terminal`.
- `automaticPaymentMethods` on the web registration would put `automatic_payment_methods` on a `card_present` PI, and session data cannot unset it (`stripe-base.js:51-53`).
- A separate id keeps till card payments apart in Admin.
- The plugin answers `store_configuration` on every terminal route when the named registration is missing, or when it has `capture: true` or `automaticPaymentMethods: true`.

**The secret.** The plugin reads `apiKey` from that registration's own options in the payment module's config, resolved from the container's `configModule`. So the key stays where the store already keeps it, typically `STRIPE_API_KEY` in `medusa-config`.
- There is no new env var and no second copy of the key.
- It is never logged and never returned by a route.
- A restricted key works with v2's permission set (`stripe-terminal.mdx:113`).

**The plugin option** sits beside the existing ones (`run.ts:19-29`): `terminal: {providerId: 'pp_stripe_terminal', locationId: 'tml_…', readerIds?: string[], defaultReaderId?: string, lockToDefault?: boolean}`.
- Without `terminal`, `/info` advertises no terminal, and the routes answer `store_configuration`.
- The old `terminalProviders` option keeps working for apps below the new contract.

### 2. Routes and contract

All routes need the session token and `X-Tally-Protocol: 1`, like the other `/tally/v1` routes. Answers are HTTP 200 with the contract's body. A transport failure is a 5xx, which the driver retries.

**The record.** It is a new module `tally-terminal`, with model `tally_terminal_payment` and these columns:
- `id`, `client_payment_id` (unique), `register_id`
- `payment_collection_id`, `payment_session_id`, `payment_intent_id`
- `amount_minor`, `currency_code`, `reader_id`
- `state`: `pending | authorized | declined | cancelled | recorded`
- `order_id`, `capture_state`: `none | captured | failed | uncertain`
- `created_at`, `updated_at`

Every terminal route takes a Postgres advisory lock on `client_payment_id`, the same pattern as `execute.ts:81-84`. The row is inserted **before** the first Stripe call, so a crash leaves a row that a retry can resume, never an orphan PI with no record.

**`POST /tally/v1/terminal/collect`**, body `CollectRequest`:
1. **Shape.** `clientPaymentId` must be a UUID, `amountMinor` a positive integer, and `currency` one of the store's currencies. `readerId` must be in the allowed list (`readerIds`, else every reader at `locationId`), and when `lockToDefault` is set it must be `defaultReaderId` (A3). Otherwise the answer is `invalid_payload`, or `unknown_reader` for the reader.
2. **A row exists for `clientPaymentId`.**
   - A different `amountMinor`, `currency` or `readerId`, or a `paymentIntentId` that is not the row's: `client_payment_id_reused`, with the row's `paymentIntentId`.
   - The row is recorded on an order: `payment_recorded`.
   - Otherwise it is a retry. The route answers the current state as `status` does. If the row never reached the reader, it sends `process_payment_intent` again.
3. **No row, but the request has a `paymentIntentId`:** `unknown_payment`.
4. **New.** Insert the row, create the collection and the session, and check the PI's `amount` equals `amountMinor`. A mismatch means the major↔minor round trip failed for that currency (`get-smallest-unit.js`). Cancel the session and answer `store_configuration`. Then `process_payment_intent`, and answer `{ok: true, paymentIntentId, state: 'pending'}`.
5. **Stripe errors from `process_payment_intent`:**
   - `terminal_reader_offline` or `terminal_reader_hardware_fault` → `reader_offline`
   - `terminal_reader_busy` → `reader_busy`
   - `resource_missing` on the reader → `unknown_reader`
   - `terminal_reader_invalid_location_for_payment` → `store_configuration`

   Each of these proves the card was never asked. So the route cancels the PI first (`deletePaymentSession`) and marks the row `cancelled`, because these codes are in `NO_HOLD_REFUSALS`.
   - `terminal_reader_timeout` may be a false negative (Stripe). So the route **does not** refuse. It answers `ok pending` and lets `status` find out.
   - A network failure towards Stripe is `{ok: false, code: 'store_unavailable', retryable: true, paymentIntentId}`. It is not a no-hold code, so the driver keeps the leg held and retries, or throws `PaymentStateUnknownError` (TU S3).

**`GET /tally/v1/terminal/status?clientPaymentId&paymentIntentId`.** It **never authorizes** a session (the race note under Risks says why). It may cancel a declined or customer-cancelled PI through the module, under the leg's lock (A1). The PI status is the truth; the reader action is only a hint:
- PI `requires_capture` → `authorized`.
- PI `canceled` → `cancelled`.
- PI `succeeded` → `already_captured`. The row is `recorded` → `payment_recorded`.
- PI `requires_payment_method`, and the reader's `action` for this PI is `failed` or the PI carries `last_payment_error`:
  - `failure_code` `customer_canceled` → cancel the PI, answer `cancelled`.
  - `connection_error` → read the PI again, then use the rules above.
  - Otherwise → **cancel the PI**, as Stripe asks when a new PI follows a decline, because a TU leg that declined is dead and the next try is a new leg with a new id. Answer `declined` with `failureReason` set to the `decline_code`, else the `failure_code`.
- Anything else → `pending`.
- No row → `unknown_payment`.

**`GET /tally/v1/terminal/find?clientPaymentId` (contract 25).** A till that restarts with a card leg but no PaymentIntent id uses this route (TallyUI#2466).
Under the leg's lock, it answers `unknown_payment` if there is no row or the row has no PaymentIntent: `collect` stores the PaymentIntent id before it asks the reader, so the leg never reached a reader.
Otherwise it answers exactly as `status` does. An `authorized` answer from `collect`, `status` or `find` carries `amountMinor`.

**`POST /tally/v1/terminal/cancel`**, body `{clientPaymentId, paymentIntentId}`:
1. Call `cancel_action` on the reader if its action is this PI. A `terminal_reader_busy` (mid-authorization) answers `ok pending`, so the driver reads status and tries again.
2. Then cancel the PI through the module: `cancelPayment` if the session already has a Payment (a webhook authorized it), else `deletePaymentSession`. This applies whether the PI is `requires_payment_method` or `requires_capture`.
3. Read the PI again and answer `cancelled` when it is `canceled`.

With manual capture nothing is ever captured until order.create, so a cancel always wins in the end. Other answers:
- A recorded row → `payment_recorded`.
- A PI that succeeded → `already_captured`.
- No row → `unknown_payment`.

**`GET /tally/v1/terminal/readers`** → `{readers: [{id, label, status: 'online' | 'offline', default}], defaultReader, lockToDefault}`. This is TU's `PaymentHardware` shape for `discovery: 'server'` (core `types/payment-methods.ts`). It comes from `readers.list({location})`, filtered by `readerIds`. `label` is the reader's Dashboard label.

**Contract.** `PLUGIN_CONTRACT` takes the next free number. It is 21 at 3eba8455; check main at merge. `/info` gains `terminal: {provider: 'stripe', currency: [...]}` only once order.create can record the leg (PR 2). The app's constant is `TERMINAL_PLUGIN_CONTRACT`, set to the **refund** PR's contract (PR 3), so a till never takes a card it cannot refund. The flag off keeps `defaultPaymentMethods()`.

order.create needs **no new version**:
- The server leg's fields (`reference`, `methodId`) exist in every version the plugin accepts.
- The store recognises a terminal leg by its `clientPaymentId` row, not by a payload flag.

### 3. Readers: the store lists them, each till keeps its own choice on the device

- **Settings › Card readers**, at the new contract, lists `GET /terminal/readers`. Each row has its label, Online/Offline and the method's name, and **Use this reader** or **Selected**. When `lockToDefault` is set, the default reader reads **Set by the store** and the other rows have no button. This copies v2 (`hardware/card-readers/index.mdx:46-60`).
- **Starting offline** (added 2026-12-25, #1144): the till keeps the store's last definite `/info` answer, with its time, per store on the device. A remembered terminal keeps the reader method at any age, so no manual card is offered offline. A remembered "no terminal" is trusted for 7 days. With no answer, or an older one, the manual card stays available: the tender says no reader was checked, and the payment's `reference` starts with `No reader checked`. An answer read in this run replaces the stored one. Once this run has read a terminal, a later "no terminal" is stored, but the till keeps the reader method until it restarts.
- Below the contract, the page stays as today (`settings.tsx:408-418`).
- **The chosen reader id is device-local, per store.** It is a `defaultStorage()` key `medusapos.card-reader.<baseUrl>`, like `medusapos.till-name.<baseUrl>` (`lib/till-name.ts:4,28`) and the printing settings (`lib/printing-settings.ts:10`).
  - v2: "Each till keeps its own reader: what you connect here is not shared with your other tills" (`hardware/card-readers/index.mdx:14`).
  - The register is not a server record with settings: `DEFAULT_REGISTERS` is a constant (`lib/register-context.tsx:21-25`), and `tally_register` has no settings columns (`models/tally-register.ts:3-12`). So the register is not the place.
- **Fallback order:** the till's own choice while it is online, then the store's `defaultReader` while online, then the only reader when there is just one, as v2 does (`:56-60`).
- The store's `readerIds`, `defaultReaderId` and `lockToDefault` are plugin options in `medusa-config`. That is the Medusa way for store configuration with no Admin UI yet. An Admin widget is its own AUDIT row (ruling D4).
  - **Update, 2026-12-10 (desk ruling on AUDIT row 40):** the three settings can now also be stored under the store's metadata key `tally_terminal`. The plugin validates them (`modules/tally-terminal/reader-settings.ts`) and they are read and written through `GET/PUT/DELETE /admin/tally/terminal`, which needs `store:read` to read and `store:update` to change.
    - Stored settings replace all three option fields; there is no per-field merge.
    - When nothing is stored, the plugin options apply.
    - Stored settings that are invalid refuse new legs and the reader list with `store_configuration`; they never fall back to the options.
    - No table and no migration. The Admin widget that edits them is the next PR on row 40.

### 4. Capture happens inside order.create, after the order is recorded

`DriverCaptureMode` is `'device' | 'server'` (pos d.ts:4006). For `server`, the till records the leg as captured on an `authorized` answer, and the **store** captures when it records the order (core `server-terminal.ts` doc on `ServerTerminalState`).

**Plan phase**, before any write, under the existing `clientOrderId` lock (`execute.ts:81-84`) and then, in sorted order, the advisory lock of every terminal leg's `client_payment_id`. The leg locks are held until each row is `recorded` (A1), so a cancel cannot land between this check and the commit:
1. A terminal leg is any payment whose `clientPaymentId` has a `tally_terminal_payment` row. Every other payment is handled as today.
2. Each terminal leg must have:
   - `method: 'external'`
   - `reference` equal to the row's `payment_intent_id`
   - `amountMinor` equal to `amount_minor`
   - a row currency equal to the order's currency

   Any mismatch is refused `invalid_payload` naming the `clientPaymentId`. A row recorded on another `clientOrderId` is refused `invalid_payload`.
3. Retrieve each PI from Stripe:
   - It must be `requires_capture`, with `amount_capturable` equal to `amountMinor`. Otherwise the refusal is **`payment_not_authorized`** with `data: {clientPaymentId, state}`. This is a new code; TU keeps unknown codes (`known-warnings.ts`), see Found.
   - Stripe unreachable → `503 transient` (`process.ts:16-32`). Nothing is written.
4. `tender_mismatch`, `underpaid` and `overpaid` are checked over all legs, as today (`plan.ts:119-133`).

**Workflow** (`workflow.ts:209-269`):
1. The `pp_system_default` collection now covers `exactTotal − Σ terminal legs` (`plan.ts:159`), and is skipped when that is 0.
2. Each terminal leg's existing collection is linked to the order with the same remote link `createOrderPaymentCollectionWorkflow` creates.
3. Its session is authorized if it is not yet: re-read the session first, and call `authorizePaymentSession` only when `authorized_at` is null. This creates the Medusa `Payment`.
4. The row becomes `recorded` with the `order_id`, and `completeOrderWorkflow` runs.

**Capture, after the order commits**, one `capturePaymentWorkflow` per terminal leg, outside the order transaction:
- **Success:** `capture_state = captured`. The order's payment status aggregates to captured (`aggregate-status.js:25-28`).
- **Stripe refuses** (expired authorization, `capture_charge_authorization_expired`, `payment_intent_unexpected_state`):
  - The order stays recorded, `capture_state = failed`.
  - The plugin cancels the PI. `holdReleased` is true only when that cancel answered `canceled`.
  - The applied result carries the warning `payment_capture_failed {clientPaymentId, paymentIntentId, holdReleased}`, and the order is unpaid in Admin.
  - Whenever the plugin works the answer out again (the answer was lost, or the sweeper found the hold cancelled before the sale was sent again), it repeats this warning from the row, with `holdReleased` as the row says and false when the row says nothing. It asks Stripe nothing and changes nothing (#2011).
- **Timeout or 5xx:** `capture_state = uncertain`, warning `payment_capture_uncertain`, no cancel. The sweeper below settles it later.
- **A crash between commit and capture** leaves `recorded` and `capture_state = none`. A retry of the command answers the stored result (`execute.ts:47-48`). The **capture sweeper**, a scheduled job every 15 minutes, captures rows that are `recorded` and `none` or `uncertain`. It also cancels rows still `pending` after 15 minutes (A4) and rows still `authorized` with no order after 36 hours (D2). It takes each row's leg lock and re-reads the row and the PI under it (A1). The provider tolerates a PI that already succeeded (`stripe-base.js:183-199`), so this is idempotent. The same job then runs the R4 refund check (#1108): it writes only a note and a marker, never money or a figure.
- `resume.ts:31-35` learns that a collection on the terminal provider is ours to capture, not `needs_admin`.

**order.create refused after authorization.** No order is written, and the hold stays on the card:
- The till's rejected sale reopens. Its server leg is voided through `cancel` (`use-sale.ts:1531-1548`), or kept and re-sent on a fixed order.
- Server side, the sweeper also **cancels rows still `authorized` with no order** after **36 hours** (ruling D2), so a hold is never left to Stripe's two-day expiry. Under amendment A2, a failed or compensated order write leaves the hold in place for the till to cancel or re-send.

### 5. Void and refund

**Void before order.create** goes through `POST /terminal/cancel`, as section 2 describes. The TU leg is released only on `cancelled` or `payment_cancelled` (core `server-terminal.ts`, #1944).

**Refund after order.create** goes through ADR 0026's `order.refund`. Stripe refunds the `card_present` charge with the ordinary Refunds API (`refunds.create({payment_intent})`, `stripe-base.js:203-223`). Interac would need an in-person reader refund; we only create `card_present` PIs, so it does not arise.

**What changes in ADR 0026:**
1. **"One payment per till order" no longer holds** (0026 Context). `execute.ts:77-78` loads every live payment of the order, across its collections. Each `tally_payments` tender that has a `tally_terminal_payment` row maps to that row's Medusa payment. Cash and manual external tenders map to the system payment.
2. **Decision 2, step 3, becomes one `refundPaymentWorkflow` per Medusa payment the split touches.** The `tally_refund` row's single `medusa_refund_id` becomes a per-payment list, so a resume knows which payments are already refunded. This is a migration (one-way), and the stepwise resume of decision 2 now runs per payment.
3. **Decision 4 (`original_method`, non-cash first) puts a card leg's share on that leg's own Stripe payment**, up to what it took less earlier refunds. The rest goes on cash, from the system payment.
   - `destination: cash` on a card-paid sale: ruling D1 (refused beyond the cash part).
   - **The test ADR 0026 already names** ("a card + cash sale, refunded in full") now moves real money on Stripe. It needs the fake-Stripe assertion that `refunds.create` was called once, for the card leg's amount.
4. **The provider guard at `execute.ts:412`** (and its resume twin at `:496-500`) is lifted **only for payments owned by a `tally_terminal_payment` row**. Any other non-system provider is still refused as today. A web Stripe order on the till's channel stays under the 2026-12-07 AUDIT 19 rules; see Found.
5. **`moneyUnconfirmedMessage` (`execute.ts:45`) assumes the money was handed back by hand.** For a card refund it says the refund was sent to the card.
   - Per memory note `execute-ts-never-reword`, the PR that touches `execute.ts` also rewords the `:190` "never under-counts" comment.
6. **An asynchronous refund failure is not seen by Medusa.** Stripe may fail it later (test card `4000000000005126`). A webhook endpoint on API 2024-04-10 hears a card refund's failure only as `charge.refund.updated` with `status: failed`; `refund.updated` / `refund.failed` cover charge-backed refunds only from API 2024-10-28.acacia, so the endpoint's API version decides which arrive, and the till's figures would already count the refund. Risk R4.
7. `PLUGIN_CONTRACT` moves up once more. The app's `TERMINAL_PLUGIN_CONTRACT` equals this number.

The rulings still hold:
- remainder pricing (`refund-remainder-ruling`)
- cash rounding stays on the cash leg (`cash-rounding-ruling`, 0026 decision 9)
- never show a total that differs from what is refunded (`q1-own-payment-remainder-ruling`)

### 6. Tests without hardware

- **Required CI needs no Stripe key.** The Stripe Terminal client is a small interface in `stripe-terminal.ts`. The integration specs map every `require('stripe')` to an in-memory fake through jest's `moduleNameMapper`. That covers the provider's nested copy, which a `jest.mock('stripe')` in a spec would miss. The plugin's `fetch` client is pointed at the same fake. The fake holds PIs and readers, follows the PI states above, and has a `present(readerId, card)` that plays `present_payment_method`, with the decline numbers from Stripe's testing page.
- **The fake must reject what Stripe rejects** (~/Projects/CLAUDE.md, the fake-lock lesson):
  - `process_payment_intent` on a PI that is not `requires_payment_method` → `intent_invalid_state`
  - `cancel_action` while authorizing → `terminal_reader_busy`
  - capture on a PI that is not `requires_capture`
  - `automatic_payment_methods` together with `payment_method_types`

  The fake is checked once against Stripe test mode in the opt-in suite below.
- `integration-tests/plugin-app/medusa-config.ts` registers `@medusajs/medusa/payment-stripe` with `id: 'terminal'` and a dummy `apiKey`; the provider does not call the network at boot. It also sets the plugin's `terminal` option.
- **Unit tests** cover the pure parts with no database:
  - the Stripe → contract mapping
  - the record state machine
  - the error-code table
  - the capture-sweeper selection
- **App:** unit tests run TU's real `createServerTerminalDriver` against a fake `ServerTerminalClient`. A Playwright spec mocks the four plugin routes, as `e2e/settings.spec.ts:504-` mocks payment-providers, and proves the flag-on tender and the flag-off `external` tender in Chromium.
- **Live Stripe test mode (opt-in, not a required check).** One script starts the plugin's integration runner (a real Medusa app on Postgres, with `@medusajs/medusa/payment-stripe` registered; the dev store has no payment provider), creates a PI through it, hands it to a **simulated reader** registered in a Stripe test account, calls `present_payment_method` (approve, `4000000000009995` insufficient funds, `4000000000005126` refund fail), runs order.create and a refund, and asserts the Medusa payment and refund rows.
  - It needs a Stripe test account with Terminal and a test-mode restricted key. **CI has no such secret today** (`ci.yml:45`) and gets none (ruling D3).

### 7. Money combination table

Every row is a test that must have run before READY. "P" means plugin integration (`integration-tests/http/terminal-*.spec.ts`, fake Stripe), "A" means app unit or e2e, "L" means the live opt-in suite.

| # | Case | Expected | Test |
|---|---|---|---|
| 1 | Card for the exact total | One `pp_stripe_terminal` collection linked to the order and captured at `amountMinor`. There is no system collection, and payment status is captured. | P `terminal-order-create.spec.ts` "card exact total captures once"; L "approve" |
| 2 | Split cash 4.00 + card 6.00 on 10.00 | A system collection of 4.00 marked paid, and a Stripe collection of 6.00 captured. `tally_payments` keeps both legs, and the order is paid in full. | P "split cash and card: two collections, each its own amount"; A `split-tender` flag-on case |
| 3 | Card leg ≠ the row's amount, or reference ≠ PI | `invalid_payload`, no order, no capture | P "card leg amount differs from its collect: refused, nothing written" |
| 4 | Currency: the leg's row is in USD, the order in EUR | `invalid_payload`. Collect in a currency the store doesn't sell: `invalid_payload`. | P "card leg in another currency refused"; P collect "currency not sold" |
| 5 | Zero-decimal (JPY) and 3-decimal (KWD) | JPY: the PI amount equals `amountMinor`. KWD, where Stripe needs a multiple of 10: `store_configuration` unless the amount round-trips; PI cancelled. | P collect "JPY round trip" and "KWD not a multiple of 10 refused, PI cancelled" |
| 6 | Capture succeeds | `capture_state = captured`, no warning | P row 1 |
| 7 | Capture refused (authorization expired) | Order recorded and unpaid. Warning `payment_capture_failed` with `holdReleased: true` after the cancel answered `canceled`, and `holdReleased: false` when the cancel failed. | P "capture refused: order recorded unpaid, hold released" + "cancel also fails: holdReleased false" |
| 8 | Capture times out | Warning `payment_capture_uncertain`, no cancel. The sweeper captures it on its next run, and the provider tolerates a PI that already succeeded. | P "capture timeout: uncertain, then swept to captured once" |
| 9 | Cancel before the card is presented | `cancel_action`, then the PI cancelled. Answer `cancelled`, the leg released, no Payment row. | P `terminal-routes.spec.ts` "cancel pending"; A driver "cancel releases" |
| 10 | Cancel after authorize, before order.create | The PI in `requires_capture` is cancelled through the module, answer `cancelled`. A later order.create with the leg: `payment_not_authorized`. | P "cancel authorized hold"; L "approve then cancel" |
| 11 | Cancel mid-authorization | `terminal_reader_busy` → `ok pending`. The driver reads status: `authorized` keeps the leg, then it cancels again. | P "cancel during authorization answers pending" |
| 12 | Cancel after the order recorded it | `payment_recorded`, nothing changes at Stripe | P "cancel recorded leg refused" |
| 13 | Retry collect with the same id and same body | Same PI, no second PI, no second `process_payment_intent` once it reached the reader | P "collect retry is idempotent: one PI" |
| 14 | Same id, different amount or currency | `client_payment_id_reused` with the original `paymentIntentId`, no PI created | P "reused id with another amount refused" |
| 15 | Same order.create sent twice | The second answers the stored result (`duplicate`), one capture only | P "order.create retry captures once" |
| 16 | order.create refused after authorize (e.g. `unknown_variant`) | No order, no capture, the hold stays. A till cancel releases it. Past the window, the sweeper cancels it. | P "refused order leaves hold; cancel releases"; P sweeper "stale authorized row cancelled" |
| 17 | Decline (`4000000000009995`) | `declined` with `failureReason: insufficient_funds`. The PI is cancelled, so a later tap can't authorize it. | P "decline cancels PI"; L "insufficient funds" |
| 18 | Reader offline / busy / unknown at collect | `reader_offline` / `reader_busy` / `unknown_reader`. The PI is cancelled and the row `cancelled`, so the TU leg is declined with no hold. | P table test over the three codes |
| 19 | `terminal_reader_timeout` at collect | `ok pending`, not a refusal. Status settles it. | P "reader timeout is not a no-hold refusal" |
| 20 | Full refund of a card-only sale | One `refundPaymentWorkflow` on the Stripe payment for the total, and the fake records one `refunds.create`. | P `order-refund.spec.ts` "card sale refunded to card"; L "refund" |
| 21 | Partial refund of a split cash + card sale, `original_method` | The card share first, up to what the card took, on the Stripe payment. The rest goes on cash from the system payment. Two Medusa refunds, `byMethod` sums to `totalMinor`. | P "split sale partial refund: card first then cash" |
| 22 | Second refund after a partial one | The card cap is what is left on that leg. Remainder pricing as ruled (3 × 0.99 ex 19% case). | P "second refund uses the card leg's remainder" |
| 23 | Refund that fails asynchronously (`4000000000005126`) | Recorded as refunded. The failure is surfaced only by R4's follow-up. | L "refund_fail: documented gap" (asserts today's behaviour, linked issue) |
| 24 | A cash-rounded split sale | The rounding stays on the cash leg. Medusa's exact money is split card first. | P "rounded cash + card refund keeps rounding on cash" |
| 25 | Flag off (plugin below the contract, or no `terminal` option) | The app offers `external` "Card terminal" with Terminal reference, as today. Terminal routes answer `store_configuration`, and `/info` has no `terminal`. | A "flag off keeps external card"; P "no terminal option: routes refuse, info silent" |
| 26 | A1: a till cancel races order.create on the same leg | Either `payment_recorded` (the order won) or `payment_not_authorized` (the cancel won). Never a recorded order with a cancelled PI. | P "cancel racing order.create never leaves a paid order without a hold" |
| 27 | A2: the order workflow fails or compensates after authorize | The PI stays `requires_capture`, the row stays `authorized`, and no order is written | P "failed order write keeps the hold" |
| 28 | A3: a store locked to its default reader gets another `readerId`, or one outside `readerIds` | `unknown_reader`, no PI created | P "locked store refuses another reader" |
| 29 | A4: a row still `pending` after 15 minutes | The sweeper calls `cancel_action` if the reader shows this PI, then cancels the PI; the row becomes `cancelled` | P sweeper "stale pending row released" |
| 30 | D1: `destination: cash` for more than the cash part of a card + cash sale | `order_state` with "Refund the card part to the card." No refund is written. | P "cash refund of the card part refused" |
| 31 | A `payment_intent.succeeded` webhook arrives after our capture | Still one captured amount in Medusa, with no second capture | P "late succeeded webhook records no second capture" (PR 2's re-derive) |

### 8. PRs

Every PR is one-way (money, a migration, the plugin contract). Each goes READY to the front desk after one Opus re-derive review on its head. Under `route-implementation`, each spec goes to Codex. The app spec needs a Playwright proof, so it goes to an Opus one-shot with its spec file.

The plugin acceptance commands are:
- `cd packages/medusa-plugin && npm run typecheck`
- `npm run test:unit -- --maxWorkers=2`
- `DB_USERNAME=claude npm run test:integration:http -- --maxWorkers=2 integration-tests/http/<named specs>`, under `~/.claude/bin/test-slot-run`. Name the specs: never the whole suite (memory `lanes-never-full-suite`).

0. **This ADR** as `docs/adr/0027-server-terminal-stripe.md`, plus an amendment block in 0026. Docs only.
1. **Plugin: the record and the routes.**
   - Contents: module `tally-terminal` (model, migration), `stripe-terminal.ts`, the `terminal` option and its `store_configuration` checks, the collect, status, cancel and readers routes, the fake Stripe, the `plugin-app` registration.
   - `/info` does **not** advertise yet, and the contract does not move.
   - Specs: `terminal-routes.spec.ts`, `terminal-readers.spec.ts`. Rows 5, 9-14, 17-19, 25 (the route side) and 28.
2. **Plugin: order.create records and captures.**
   - Contents: the plan checks, the split of the system collection, the link and authorize, capture with the two warnings, `resume.ts`, and the scheduled sweeper. `PLUGIN_CONTRACT` moves to the next free number, and `/info` gains `terminal`.
   - Also run `commands.spec.ts` and `execute.spec.ts` (memory `order-create-acceptance-specs`) and the contract-literal sibling specs (memory `contract-bump-sibling-asserts`).
   - Rows 1-4, 6-8, 15, 16, 26, 27, 29 and 31.
3. **Plugin: refunds to the card** (the ADR 0026 amendment).
   - Contents: multi-payment load, per-payment refund rows (migration), the narrowed provider guard, the reworded messages, including the `:190` comment. The contract moves once more.
   - Also run `order-refund.spec.ts`.
   - Rows 20-24 and 30.
4. **App, last.**
   - Contents:
     - `lib/terminal-client.ts`, a `ServerTerminalClient` over the four routes
     - a `capture.mode: 'server'` card descriptor from `/info` + `/terminal/readers`
     - a `createPaymentDriverRegistry()` with `createServerTerminalDriver({provider: 'stripe', client})`, passed to the tender
     - Settings › Card readers with Use this reader / Selected / Set by the store, and the device-local `medusapos.card-reader.<baseUrl>`
   - All of it is behind `TERMINAL_PLUGIN_CONTRACT` = PR 3's number. The flag-off test is row 25.
   - Acceptance: `apps/expo` typecheck, the named unit tests, and `npx playwright test e2e/card-reader.spec.ts e2e/split-tender.spec.ts e2e/settings.spec.ts --workers=2` (fresh worktree: `npm ci` in `dev/medusa-store` and `packages/medusa-plugin`, memory `e2e-fresh-worktree-store-install`).
   - Capture shots for DEMO-PARITY 15d.
5. **The live suite (required by ruling D3)**, `scripts/stripe-terminal-live.ts`. It runs once by hand, with the test key the front desk provides, before PR 4 goes READY, and confirms R3's exact Stripe error. It is never in required CI. The test account is a US account, so the suite sells in USD from a US Terminal location (Stripe refuses `card_present` in EUR there). **Its green run is USD-only proof:** it says nothing about EUR `card_present`, which needs a European Stripe account and has not been run live. The EUR paths are covered only by the fake (§6); a EUR live run would need a European test account.

## Amendments (front desk, 2026-12-10)

Each amendment is a named test before its PR goes READY.

- **A1. One lock per card leg.**
  - order.create takes the same advisory lock on every terminal leg's `client_payment_id`, in sorted order, after the `clientOrderId` lock. It holds them from the plan check until the row is `recorded`.
  - The cancel route and both sweepers take the same lock and re-read the row and the PI under it.
  - Without this, a till cancel could land between the plan check and the commit and record a paid order whose hold is gone.
  - Test (PR 2): a cancel racing order.create ends as either `payment_recorded` or `payment_not_authorized`, never as a recorded order with a cancelled PI.
- **A2. A failed order write keeps the hold.**
  - If the workflow fails or compensates after the authorize step, the PI stays `requires_capture`. Medusa's stock authorize step compensates by cancelling the payment; the plugin does not inherit that.
  - Test (PR 2): a forced failure after authorize leaves the PI `requires_capture` and the row `authorized`.
- **A3. The reader rules are enforced on the server.**
  - collect enforces `readerIds` and `lockToDefault`, not only Settings. A locked store answers any `readerId` other than the default with `unknown_reader`.
  - Test (PR 1).
- **A4. Pending rows are swept.**
  - The sweeper also cancels rows still `pending` after 15 minutes: first `cancel_action` if the reader still shows this PI, then the PI itself. A dead till never leaves a reader or a PI waiting for a tap.
  - Test (PR 2).
- **For PR 2's re-derive review:** prove that a `payment_intent.succeeded` webhook arriving after our capture does not record a second capture in Medusa.

## Rulings (front desk, 2026-12-10)

- **D1. Cash refund of a card-paid part: refused.**
  - With `destination: cash`, the cash part is capped at the system payment's refundable money.
  - Beyond that, the refusal is `order_state` with "Refund the card part to the card."
- **D2. An authorized hold with no order** is cancelled by the sweeper after **36 hours**: a constant, with this reason in its comment.
  - A cancelled hold whose order arrives late is a lost sale with the goods gone, while a hold kept a few hours longer costs the customer nothing permanent.
  - 36 hours leaves 12 hours before Stripe's two-day expiry.
- **D3. Live Stripe test mode.**
  - The front desk sources a Stripe test-mode restricted key and says where it is kept. PRs 0-3 do not wait for it.
  - The live suite (PR 5) runs once, by hand, before PR 4's READY. There is no CI secret.
- **D4. Reader configuration** lives in plugin options (`readerIds`, `defaultReaderId`, `lockToDefault`). The Admin widget is its own AUDIT row.
- **D5. Tips on the reader are parked**, with their own AUDIT row. The captured amount always equals the leg.

**Scope:**
- No PR adds anything beyond this ADR; tips and Admin UI are out.
- Web Stripe orders refunding through their own payment (AUDIT 19, other channels) stay refused until the front desk rules. PR 3 lifts the provider guard only for payments owned by a `tally_terminal_payment` row.
- The TallyUI refusal code `payment_not_authorized` is filed as TallyUI/tallyui#2091. The plugin sends it before TallyUI names it; TallyUI keeps unknown codes as strings.

## Risks

- **R1. Webhook and plugin authorize the same session at once.**
  - `authorizePaymentSession` cancels the PI at Stripe when its `Payment` insert loses the unique `payment_session_id` race (`payment-module.js:261-268`, `Migration20240806072619.js:16`). The web Stripe webhook authorizes Terminal sessions too (`process-payment.js:141-153`).
  - Mitigation:
    - The status route never authorizes.
    - order.create re-reads the session and authorizes only when `authorized_at` is null, seconds or minutes after the webhook normally landed.
    - The plan phase reads the PI again after a failed authorize. A cancelled PI is refused `payment_not_authorized`, so no unpaid order is written and the hold is already released.
  - What remained before the webhook guard (below): a rare refused sale that the cashier collects again. With the guard, the webhook never authorizes a till session, so neither side of the race occurs.
  - The reverse side (found in the PR 2 re-derive, medusapos/app#1104):
    - Medusa returns early once a session is authorized (`payment-module.js:233-235`), so the race needs both calls inside `authorizePaymentSession` before either commits.
    - When order.create wins and the webhook loses, the webhook's `authorizePaymentSession` cancels the PI after order.create's checks passed. The order is completed, its capture fails on the cancelled PI, and order.create answers `payment_capture_failed {holdReleased: true}`.
    - The till shows that warning on the sale at once (#1741, as R2), so the cashier collects again. The sale is recorded unpaid, never paid without money.
    - Closed by the terminal webhook guard (medusapos/app#1105, desk ruling 2026-12-10). A middleware on `POST /hooks/payment/:provider` checks every Stripe-family provider (`stripe`, `stripe-<method>`); other providers pass through with no lookup.
    - A till PI's events are answered 200 and never reach Medusa's webhook subscriber. Every other event passes on with its raw body untouched, so Stripe signature checks still hold.
    - It recognises a till PI without trusting metadata alone:
      - T1 looks up the event's PI id (`data.object.id`, or `data.object.payment_intent` on `charge.*`) in `tally_terminal_payment` (indexed).
      - T2 covers the window before the row has its PI id: the metadata `session_id` is only a pointer, and the decision is that session's `provider_id` in the database, equal to `terminal.providerId`.
    - A lookup error answers 503, so Stripe retries. Only order.create and the sweepers authorize Terminal sessions, so the reverse side now ends in a paid order (test "S1: till PI webhook…").
- **R2. The two-day authorization.** An order.create that sits offline for two days loses its hold. Capture then fails, and the order is recorded unpaid with `payment_capture_failed`. The till already shows this warning (#1741). The server-driven flow itself needs the network (Stripe: no offline payments).
- **R3. `automaticPaymentMethods` on the registration** would break `card_present` PIs. The dedicated registration and the `store_configuration` check guard it. Stripe test mode, 10 Dec 2026: HTTP 400 with no `code`, message "You cannot enable `automatic_payment_methods` and specify `payment_method_types`."; the fake answers the same.
- **R4. An asynchronous refund failure is invisible.** Medusa maps none of `charge.refund.updated`, `refund.updated` or `refund.failed` (it maps only `payment_intent.*`); on API 2024-04-10 a card refund's failure arrives only as `charge.refund.updated` with `status: failed`. Follow-up #1108, ruled 2026-12-16: the plugin's sweep polls Stripe's refunds against Medusa's per till card payment, flags, notes and lists a mismatch, and changes no figure; card resume checks the same and parks when Stripe cannot be read.
- **R5. A Stripe SDK version mismatch.** The provider pins `stripe ^15.5.0`, and `@medusajs/payment` brings `stripe@19`. The plugin takes no SDK: its `fetch` client pins the `Stripe-Version` header to `2024-04-10`, the API version of the provider's SDK (`stripe@15.12` `cjs/apiVersion.js:5`), so both send the same API version.
- **R6. A contract race with other lanes.** The contract numbers are taken at merge time, and every bump also updates the sibling literal asserts.

## Consequences

- The till takes a card on a Stripe smart reader, and Admin shows every card leg as a real Stripe payment on the order. Capture and refund follow Medusa's own rules.
- The plugin owns one new table (`tally_terminal_payment`) and one scheduled sweeper.
- ADR 0026 changes in the five places listed in section 5. Refund rows become per-payment, which is a migration.
- The contract moves twice (PR 2 and PR 3). The app turns the reader on only at PR 3's contract, so a till never takes a card it cannot refund.
- Native readers (Tap to Pay, Bluetooth) stay parked with the native build lane (desk 2026-12-09, D-a/b/c).
- Known gap, R4: an asynchronous refund failure is not seen. It gets a follow-up issue when PR 3 opens.
- Upstream note, R1: Medusa 2.21's `authorizePaymentSession` cancels the provider payment when it loses a concurrent authorize. This is recorded here and not posted upstream.

## Amendment — 2026-12-27 — a second look compares the amounts, and a failed payment is followed

Section 4 let the sweeper capture a row that is `none` or `uncertain` without looking at the PaymentIntent, because the provider tolerates one that already succeeded. The provider then answers as if the full amount was received, whatever Stripe received. So a second look now reads the PaymentIntent first. A second look is the sweeper, or an `order.create` whose order existed before the command began.

- Stripe received the expected amount: the capture is recorded in Medusa, if it isn't yet.
- Stripe received another amount, or doesn't answer: nothing is recorded, and the row is `uncertain`. This also holds when Medusa already has the capture.
- Stripe still holds the money, or gives any other state: the capture is tried, as before. If Medusa already has the capture, nothing is tried and the row is `uncertain`.

A row that an older plugin already marked `captured` is not looked at again.

The first capture of a sale is unchanged and sends no extra read.

**An interrupted capture (#2012).** Medusa saves a capture row before it asks Stripe, then marks the payment captured, then adds the order transaction. A process that stops in between leaves one of two states, and Medusa's own capture gets out of neither:

- A capture row without a captured payment: every later capture fails, because the row already holds the full amount.
- A captured payment without its order transaction: the plugin skipped a captured payment, so the order stayed unpaid.

When a second look has read `succeeded` with the full amount, the plugin therefore runs Medusa's capture again, also for a captured payment: Medusa then adds the transaction only if it is missing. Before that it removes the payment's capture rows, but only if every one of them is older than 10 minutes, none has an order transaction, and the payment is neither captured nor cancelled. The 10 minutes keep a capture that is still running safe; Stripe's client gives up well before. Two looks at one payment can't do this at once: both hold its leg lock. The lock is per payment, not per order. On an order with two such card payments, two whole checks at the same moment on two servers can each find room and each record one. A captured payment without its transaction waits for the same 10 minutes, because Medusa's own capture may be about to add it and takes no lock. If Medusa still refuses, the row keeps its state (`uncertain`, or `failed` when it came from there) and the log asks for a person.

When the payment wasn't marked captured yet, Medusa sends Stripe a second capture request. Stripe refuses it, because the payment is captured already, and Medusa takes that refusal as captured. No money moves twice.

**An order that is already paid.** Somebody who sees the money at Stripe may mark the order as paid in Medusa Admin before the plugin looks again. So a second look, and any look at an `uncertain` row, first compares the order's net money plus this payment with what the sale could ever be owed. That is the larger of two figures: the till's own exact total, which the order keeps from the moment it is created, and Medusa's highest total over the order's versions from the second one on. If the sum is more, nothing is recorded, captured or released. The row stays `uncertain`, and `needs_person` says which of two jobs is waiting: `received` (Stripe has the money) or `held` (Stripe only holds it). A row with `needs_person` is left alone by every later look, whatever room the order has by then, until Medusa has the whole payment or the hold is cancelled at Stripe: room can come from a refund in Medusa Admin that lowers the order's total, and a check must not charge a card because of it. The person decides, with `record` or `end`, and `end` works with room too. The cost is that an order edited upward no longer settles such a payment by itself. The present total would be too low after a return, and Medusa's `original_order_total` is only the total before the latest change; both would refuse a payment that is owed. Medusa's first version doesn't count, because its total is wrong for some sales: without the discount for a sale with a coupon, without the tax for prices that don't include it. The till's total takes its place, also when it is higher than Medusa's (`total_mismatch`), because that is what the customer paid. The second version exists before a look can happen: the goods of a till sale are handed over with it. `tally-terminal-resolve <clientPaymentId> record|end <who>` is the way out: `record` books the payment after all, `end` closes the row without touching Medusa. Both refuse when Stripe took another amount than the order expects. Neither refunds: a payment taken twice is refunded at Stripe by a person. A row marked `failed` keeps the older rule: its money is recorded with a log line, also when the customer paid again.

The sweeper also follows a `failed` row whose hold isn't known to be released, for 30 days. It never tries to take that money: it records a capture only after Stripe says `succeeded` with the full amount. `hold_released` keeps what Stripe said about the hold. `POST /tally/v1/payment-outcomes` (plugin contract 38) gives the till the stored state and asks Stripe nothing.
