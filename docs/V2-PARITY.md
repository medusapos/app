# Core POS features: what the Medusa app has

See `docs/v2-parity/AUDIT.md` (2026-11-10) for the gap map against WCPOS 2.0.0. This file lists the core POS features a Medusa merchant expects and says how far the MedusaPOS app has each one, so that choosing the next item never needs a ruling.

**Each row is a user expectation, built Medusa's own way.** WCPOS v2 is the reference for which features a POS needs, and for taste. It is not the spec for how they work: a row is built with Medusa's own pieces (RBAC roles and policies, regions and price lists, sales channels and stock locations, payment providers, promotions, returns, the notification module), never by copying how WCPOS does it on WooCommerce (Paul, 2026-10-07). Where a WooCommerce mechanism has no Medusa meaning, the row says so. The lane takes the first open row of **Default order** (at the end) unless the front desk says otherwise. Update this file in the PR that changes a row.

Read on 2026-10-07:
- **The app:** medusapos `main` at `88af56c`, `@tallyui/*` 3.8.0 (pinned in `apps/expo/package.json`), plugin 0.2.2 (`packages/medusa-plugin`). `apps/desktop` is a stub (its build script is a TODO); the MVP is web only (`docs/A-TRACK.md`).
- **WCPOS:** the WCPOS wiki (`~/Projects/wiki`), i.e. the shipped 1.10 line plus the merged but unreleased 2.0 features.
- **Refreshed 2026-11-29:** the three Orders and refunds rows, against `main` at `bdb1c12a` (`@tallyui/*` 5.12.0, plugin 0.3.0, `PLUGIN_CONTRACT` 9). The other rows are still as read on 2026-10-07; `docs/v2-parity/AUDIT.md` and `docs/v2-parity/DEMO-PARITY.md` are the current ratings.

Quoted test names are Playwright tests in `e2e/` (repo root); each row names its file.

**Key**
- **WCPOS tier:** Free, Pro, or 2.0 (merged, not yet released).
- **Status:** Has, Partial, Missing, or N/A (no Medusa meaning).
- **Owner:** where the missing part belongs.
  - **TallyUI:** platform-neutral; a TV job there, then a version bump here.
  - **app:** `apps/expo` (and `apps/desktop` if a row needs it).
  - **plugin:** `packages/medusa-plugin`.
  - **dev store:** `dev/medusa-store`.

**Wiki sources** (paths under `~/Projects/wiki/`)
- `FS` `product/features/free-selling.md`
- `FR` `product/features/free-receipts-and-printing.md`
- `PRO` `product/features/pro-and-add-ons.md`
- `CMP` `product/features/comparison-and-pricing.md`
- `RS` `architecture/client/register-screen.md`
- `MS` `architecture/client/management-screens.md`
- `RG` `architecture/client/register-sessions.md`
- `PC` `architecture/client/payments-contract.md`
- `RC` `architecture/client/reports-and-closures.md`
- `CR` `architecture/client/checkout-refunds.md`
- `BS` `support/products/barcode-scanning.md`
- `INT` `support/international.md`
- `PERM` `support/permissions.md`

## Selling and cart

| Feature | WCPOS tier (source) | Status | Evidence / what is left | Owner of the rest |
|---|---|---|---|---|
| Cart: quantity, remove a line, edit a line's price | Free (FS, RS) | Has | TallyUI `Cart` with `canEditPrice` in `apps/expo/components/sale-screen.tsx`; `e2e/parked-sales.spec.ts` "an edited unit price settles in Medusa at the till's total with no warnings" | — |
| Line and order discounts | Free (FS) | Has | `order.create` v4; `e2e/discount.spec.ts` "a discounted sale is applied as order.create v4, with a \"POS discount\" adjustment of the line's discount" and "100% off the line completes with cash at €0.00 as one Medusa order" | — |
| Fees, shipping, custom lines | Free (FS) | Has | `order.create` v5 (`docs/adr/0021`); `e2e/charges.spec.ts` "a sale with a fee, shipping and a custom item reaches Medusa once at the till's total, with the shipping as a shipping method" | — |
| Park and resume a sale | Free (RS) | Has | TallyUI `ParkedSales`; `e2e/parked-sales.spec.ts` "park a sale, sell another, resume the first and complete it: both orders reach Medusa once at the till's figures" | — |
| Several open orders as tabs | 2.0 (FS, RS) | Missing | Parking only | TallyUI |
| Order note | 2.0 (FS, RS) | Has | The cart's `CartNoteInput` holds the sale's note (at most 1000 characters). The note is kept with a parked sale, printed on the receipt and sent as order.create v7. The plugin stores it as the Medusa order's `metadata.tally_note`, shown in Admin's Metadata section (ADR 0024). Tests: `e2e/order-note.spec.ts` and `integration-tests/http/order-create-v7.spec.ts` | — |
| Wide and phone layouts | Free (RS) | Has | Phone below 600 wide (`docs/adr/0009`); `e2e/phone-cart.spec.ts` "at 360 × 740 the lines scroll under pinned totals and pay, and the cart bar counts items" | — |
| Know before selling what is out of stock | Free (FS) | Partial | The till never refuses a sale; the plugin applies it and returns `insufficient_stock` (`docs/adr/0003`, `workflows/tally-order-create/stock.ts`). Nothing warns the cashier before checkout. Medusa's way: the variant's own `manage_inventory` and `allow_backorder` decide, against the stock location's levels | TallyUI, then app |

## Products and search

| Feature | WCPOS tier (source) | Status | Evidence / what is left | Owner of the rest |
|---|---|---|---|---|
| Search | Free (FS, RS) | Has | TallyUI `Catalogue`; `e2e/settings.spec.ts` "a saved minChars gates Enter in the Products search: a shorter code stays a search" | — |
| Grid/table toggle, category navigation | Free (FS, RS) | Has | TallyUI `Catalogue` with `showCategoryNav`, and `showViewToggle` above phone width; the view is kept per store on the device (`apps/expo/lib/catalogue-view.ts`); `e2e/catalogue-view.spec.ts` "a category narrows the catalogue, All products restores it, and the table view survives a reload" and "a phone shows the category nav and no grid/table toggle" | — |
| Variations: one tile, then pick the variant | Free (RS) | Has | Live variant chooser (`docs/adr/0007`); `e2e/live-stock.spec.ts` "stock change reaches the chooser without a catalogue pull" | — |
| Browse by tag, brand or shortcut; filter chips | 2.0 (RS) | Missing | No TallyUI component found in 3.8.0 | TallyUI |
| Region prices | Pro (PRO, store pricing) | Has | `e2e/pricing.spec.ts` "the catalogue shows E2E-1 at Medusa's calculated price for Europe" and "a region change resyncs the catalogue at the new region's price" | — |
| Fix a stock count or a price at the counter | Pro (PRO) | Missing | Not found in `apps/expo` or the plugin. Medusa Admin already edits both; at the till this means a quick change through Medusa's inventory levels and prices, as the signed-in user's role allows | TallyUI + plugin |

## Customers

| Feature | WCPOS tier (source) | Status | Evidence / what is left | Owner of the rest |
|---|---|---|---|---|
| Search and attach a customer; guest sales | Free (FS) | Has | TallyUI `CustomerPicker`; `e2e/customers.spec.ts` "a searched customer is linked to the Medusa order" | — |
| Create a customer at the till | Pro (MS) | Has | `e2e/customers.spec.ts` "a customer created at the till is linked to the Medusa order" | — |
| Look up and edit a customer at the till | Pro (MS) | Missing | No route in `apps/expo/app`. Medusa Admin keeps the full customer screens; the till needs the counter's view of Medusa customers | TallyUI, then app |

## Checkout and payments

| Feature | WCPOS tier (source) | Status | Evidence / what is left | Owner of the rest |
|---|---|---|---|---|
| Cash with change | Free (FS, PC) | Has | TallyUI `Tender`; `e2e/smoke.spec.ts` "cash sale is completed, captured and deducted from stock" | — |
| Card recorded as an external payment | Free (PC) | Has | `e2e/split-tender.spec.ts` (card leg) | — |
| Split payment | 2.0 (CMP) | Has | TallyUI `SplitTender`; `e2e/split-tender.spec.ts` "a split card-and-cash sale reaches Medusa once at the till's total, with both payments, and the receipt lists both" | — |
| Offline checkout | 2.0 (CMP) | Has | `e2e/offline.spec.ts` "25 sales, 20 offline, land exactly once" | — |
| Take a card on a terminal, Tap to Pay | Pro (PRO, PC) | Missing | Not found in TallyUI 3.8.0 or the plugin. Medusa's way: the store's own Medusa payment providers (Stripe and others), not a POS-side gateway list | TallyUI + plugin |
| Tips | Free (FS, PC) | Missing | Not found in TallyUI 3.8.0 or the plugin | TallyUI + plugin |
| Order status per gateway | Free (FS, PC) | N/A | A WooCommerce setting. A Medusa order carries its own payment and fulfilment status, which the plugin sets when it captures the till's payments | — |
| Customer-facing display | Pro (CMP) | Missing | Not found in TallyUI 3.8.0 | TallyUI |

## Receipts and printing

| Feature | WCPOS tier (source) | Status | Evidence / what is left | Owner of the rest |
|---|---|---|---|---|
| On-screen receipt; browser print | Free (FR) | Has | TallyUI `Receipt` and the "Print receipt" button in `apps/expo/components/sale-screen.tsx`; receipt checked in `e2e/split-tender.spec.ts` | — |
| Email receipt (with an offline queue) | Free (FR) | Missing | Not found in TallyUI 3.8.0 or the plugin. Medusa's way: the store's notification module sends it | TallyUI + plugin |
| Receipt templates, gallery, fiscal mode | Free (FR) | Missing | One fixed layout | TallyUI |
| Thermal ESC/POS, cloud printing, routing between printers | Free (FR) | Missing | Printer settings "land here later (ADR 0016)" (`apps/expo/components/settings-screen.tsx`) | TallyUI |

## Orders and refunds

| Feature | WCPOS tier (source) | Status | Evidence / what is left | Owner of the rest |
|---|---|---|---|---|
| Order history from the store | Pro (MS) | Has | `apps/expo/components/orders-screen.tsx`: v2's table of the store's orders through TU connector-medusa `listOrders` and the plugin's `GET /tally/v1/orders` (#520, #556), under this till's unsent sales, with search, filter pills, a Billing Address column and day headers (#598); a row opens TU `OrderDetail` with Receipt reprint (#395) and Re-open (#624, #626). `e2e/orders-table.spec.ts` "each row shows its Medusa order's billing address, under one Today header" | — |
| Refunds | Pro (CR, PRO) | Partial | Medusa's way: the plugin's `order.refund` v1 makes one Medusa return plus one payment refund on the order (ADR 0026, #540). Refund in the Orders sheet of this till's synced sales: TU `RefundModal` (Refund Qty per line, Restock, Shipping, Adjustment, Reason, destination cash or the sale's own method) through TU `submitOrderRefund` (#559, #636); a cash refund comes off expected cash; Reports has a Refunds card (#609). `e2e/refund.spec.ts` "Two refunds on a cash sale: one unit, then the last unit, restocking each; no third refund", "A card sale offers Refund to Card (label only)". Not yet: a refund on an order another till or the web took (the sheet is read-only, the plugin answers `not_till_order`); a card refund is recorded against the card's label only, as card is `external` | app, plugin |
| Coupons in the cart | 2.0 (CMP, PRO) | Has | Medusa promotion codes, priced and applied by the store (ADR 0025; plugin #302, app #303), entered only on the Add Discount sheet's Coupon tab, as v2 does (2026-12-06, ab2; the "Coupon code" field and the "+" menu's Add Coupon are gone), which lists the till's usable codes from `GET /tally/v1/promotions` (contract 8; #679, #680) and also applies a typed code that is not listed. `e2e/coupons.spec.ts` "a €1.00 coupon typed in lower case prices the cart at €3.75, and Medusa writes the same order with the promotion's adjustment", "a listed coupon applies from the Add Discount Coupon tab". Medusa automatic promotions (no code) are a deliberate difference for now: the till applies codes only and does not auto-apply them (desk 2026-12-13, G4); revisit when a merchant asks | — |

## Registers, cash and reports

| Feature | WCPOS tier (source) | Status | Evidence / what is left | Owner of the rest |
|---|---|---|---|---|
| Open with float, cash in/out, count, close | 2.0 (RG, CMP) | Has | Register commands v1–2; `e2e/register.spec.ts` "bind, open with a float, a cash sale, a paid in and its Undo, and Close register" (1280×800 and 360×780) | — |
| A close whose closure write failed | 2.0 (RG) | Has | `e2e/register.spec.ts` "a close whose closure write failed shows TallyUI's Finish closing card, which completes it with the stored count" | — |
| Take-over by another till | 2.0 (RG) | Has | PR #243 (TallyUI 3.8.0) and PR #245; `e2e/register.spec.ts` "Register 1 open on another till: the conflict card names it, Take over, then a cash sale reaches Medusa" | — |
| Superseded refusal on the losing till; resume after lost local state | 2.0 (RG) | Has | `e2e/register.spec.ts` "Register 1 taken over by another till: this till's paid in is refused superseded, and it shows the register closed" and "a till that lost its local state opens Register 1 again and resumes its store session, then a cash sale reaches Medusa". TallyUI 3.8.0 has no superseded view of its own: the till shows the open card and the pill reads "Register closed" | — |
| Approval of an over-variance close | 2.0 (RG) | Partial | Plugin 0.3.0 (#254) issues and verifies a single-use proof (`POST /tally/v1/register-approvals`, register contract 3). The till still sends contract-2 commands with a second admin login (`apps/expo/lib/approval.ts`): recorded, not verified, until TallyUI builds a contract-3 `closure.submit` with `approval` | TallyUI, then app |
| Reports: today's sales on this register, closure history, X-report, reprint | 2.0 / Pro, still moving (RC, CMP) | Missing | TallyUI 3.8.0 `pos` has `export-csv.ts` and `closure-document.ts`; no reports screen in `apps/expo`. `GET /tally/v1/registers/:id` serves the open session, not a closure history | TallyUI + plugin |

## Offline and sync

| Feature | WCPOS tier (source) | Status | Evidence / what is left | Owner of the rest |
|---|---|---|---|---|
| Offline catalogue, queued orders, exactly-once | Free (FS) | Has | SQLite-wasm (`apps/expo/lib/web-storage.ts`); `e2e/outbox.spec.ts` "two cash sales in quick succession both reach Medusa once, with no reload"; `e2e/storage.spec.ts` "cold open, offline sale, and reload keep the SQLite catalogue and carry the sale forward" | — |
| Sync status; a refused batch | Free (FS) | Has | TallyUI `SyncStatus`; `e2e/strips.spec.ts` "refused strip: shows the store's refusal reason and recovers via Try again" | — |
| One tab per till | 2.0 (single instance) | Has | `e2e/live-tab.spec.ts` "a second tab takes over, and \"Use here\" reclaims it" | — |
| Log viewer | Free (FS) | Missing | Logging and "Send feedback" only (`apps/expo/lib/logging.ts`, `apps/expo/components/orders-screen.tsx`) | TallyUI |

## Users, sign-in and settings

| Feature | WCPOS tier (source) | Status | Evidence / what is left | Owner of the rest |
|---|---|---|---|---|
| Connect and sign in | Free (FS) | Has | `apps/expo/app/login.tsx` (Medusa admin login); `e2e/demo.spec.ts` "one click on /demo reaches the POS with products" | — |
| Sign in again without losing sales | Free (FS) | Has | `e2e/strips.spec.ts` "sign-in strip: outbox pauses after three 401s, resumes once signed in again" and "a product pull refused with 401 signs the till out". Shared strip waits on TallyUI#373 (`docs/PLAN.md`, #174 item 4) | TallyUI |
| Session list and revoke | Free (FS) | N/A | WCPOS lists WordPress sessions. Medusa tokens are stateless JWTs with no session to list or revoke; access ends by removing the user's POS role (at their next sign-in or refresh) or by rotating `jwtSecret` (ADR 0023) | — |
| Roles and capabilities | Free (PERM) | Has | With Medusa RBAC on, signing in and selling need the plugin's `tally_pos:use` policy. Its `tally-pos-roles` script creates the "POS cashier" and "POS manager" roles, and the till refuses a user without them at sign-in (`e2e/rbac/pos-access.spec.ts`). With RBAC off, any admin can sign in. `tally_pos:approve_variance` landed with #254 | plugin |
| Switching cashiers | Free (2.0.0 "Hand the till to"; wiki support/permissions/switching-cashiers.md) | Partial | Has: the user sheet's "Hand the till to" lists up to eight of this device's other cashiers from their sign-ins (`apps/expo/lib/cashiers.ts` `handToCashiers`, `apps/expo/components/user-sheet.tsx`, #953). TallyUI's `SwitchConfirm` warns about unsynced and parked sales and offers a hand-over slip. Parked sales are kept per cashier (`parkedFor` in `apps/expo/components/sale-screen.tsx`). No PIN in either app (v2 has none in 2.0.0). Missing compared with v2: the native v2 apps keep several signed-in users per store as badges that open without a password. Here, handing over signs the till out and the next cashier signs in with their Medusa email and password. The sign-in form is prefilled with the outgoing cashier's email, not the chosen one | app |
| Settings screen | Free (FS) | Partial | Register (till name) and Scanner (`apps/expo/components/settings-screen.tsx`); printer settings wait on TallyUI printing (Receipts and printing row) | app |

## Barcode, tax, stores, language

| Feature | WCPOS tier (source) | Status | Evidence / what is left | Owner of the rest |
|---|---|---|---|---|
| Keyboard-wedge scan, minimum length | Free (BS) | Has | `apps/expo/lib/use-wedge-scan.ts`; `e2e/phone-cart.spec.ts` "a keyboard-wedge scan in the cart view adds a product, and an unknown code alerts without adding one"; `e2e/settings.spec.ts` "a saved minChars gates the wedge scan, and the test-scan field reports its verdict" | — |
| Camera scan; scan sounds | Free (BS) | Missing | Not found in TallyUI 3.8.0 | TallyUI |
| Tax per rate | Free (FS) | Has | `Cart` `taxLabel` "VAT n%"; region tax-inclusive prices | — |
| Sell for more than one shop or location | Pro (PRO) | Partial | Each till sells on the store's default sales channel and chooses its region and one of that channel's stock locations (`StoreSettingsChoiceScreen`, `apps/expo/lib/store-settings.ts`); `e2e/pricing.spec.ts` "a fresh till chooses its region; Germany does not cover the Copenhagen location (D1)". Medusa's way is one store with several sales channels, regions and stock locations, not several stores. Left: choosing a sales channel other than the default, and switching without re-choosing | TallyUI + plugin |
| Translations, RTL, store locale | Free / Pro (INT) | Missing | English only | TallyUI |
| Extension directory, add-ons, Pro upsell | Free / Pro (FS, PRO) | N/A | — | — |

## App-local gaps

1. Register v2 e2e against plugin 0.2.2: the losing till's `register_session_superseded` refusal for a session opened at contract 2, and resume after lost local state (take-over itself is covered by `e2e/register.spec.ts`). Done (#247).
2. Pass `showViewToggle` and `showCategoryNav` to `Catalogue` (app). Done (#248).
3. Order note: the plugin accepts order.create 6 and 7 and stores the note (ADR 0024); the app wires `CartNoteInput`. Done.
4. Approval: recorded, not verified; proof design in ADR 0023 (accepted), the second of its two PRs, after a TallyUI ask for register contract 3. A user-exists check is ruled out (front desk, 2026-10-07): it would claim a verification it does not do. The follow-up's shape: the manager authenticates against the store with their own credential (PIN or login, verified server side), the store issues a short-lived single-use approval proof bound to the register session id and the variance amount, the close command carries it, and the plugin verifies it.
5. Settings screen: register and printer settings (ADR 0016) (app). Till name done (#250); printer settings are TallyUI's.
6. A POS role or capability for sign-in (plugin). ADR 0023's first PR: the `tally_pos:use` policy, the POS roles script, and the till's 403 handling. Done (#253).

## Default order

The next item is the first row here that is not done. Rows marked TallyUI start as a note to the front desk, which dispatches the TV job; this repo then takes the bump.

1. Register v2 store side and the till side: #174 item 1, PR #243 (TallyUI 3.8.0). Done.
2. The superseded refusal follows the losing session's own open: PR #245. Done.
3. The app-local gaps above, in their order.
4. Coupons: done (ADR 0025; #302, #303, #420; the store's coupon list #679, #680).
5. Order history from the store: done (`GET /tally/v1/orders`, #520, #556).
6. Refunds: done for this till's own sales (ADR 0026; #540, #559, #636); a refund on an order another till or the web took is still open (row above).
7. Everything else, in table order.
