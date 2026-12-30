# Throwaway end-to-end store

## Carry-over from the released build

`pnpm e2e:carryover` proves that the four app-owned collections and the register local document survive a released-to-current web OPFS upgrade, comparing whole documents and then syncing pending sales exactly once. Prepare a sibling released checkout locally:

```sh
git worktree add --detach ../released "$(node e2e/carryover/released-tag.mjs)"
~/.claude/bin/rxdb-premium-install.sh ../released
E2E_RELEASED_SRC=../released pnpm e2e:carryover
```

`e2e/.tmp/carryover/released` is reused until the tag, commit, backend URL or RxDB pin changes; delete it to rebuild. Native is not covered: native storage is memory (`apps/expo/lib/product-cache.ts:27-30`).

From the repo root, with dependencies and Playwright Chromium already installed:

```sh
pnpm e2e
# or
./node_modules/.bin/playwright test -c e2e/playwright.config.ts --workers=1
```

Postgres must be running on port 5432. The default connection is role `claude`,
no password, host `localhost`; CI can set `DB_USERNAME`, `DB_PASSWORD`, `DB_HOST`.
The role needs permission to create and drop **medusapos_e2e**.

Locally, each checkout gets its own backend port, app port and database,
derived from the checkout's absolute path (`e2e/ports.ts`), so two checkouts
can run the harness at once without colliding. CI keeps the fixed values used
throughout the rest of this doc: `:9100`, `:8099` and `medusapos_e2e`. Started
without those env vars (as a manual probe does — see below), `start.sh` keeps
the same defaults.

Playwright builds and packs the plugin, installs that local tarball into
`dev/medusa-store` without changing lockfiles, drops/recreates `medusapos_e2e`,
migrates and seeds five taxed EUR products, and creates `e2e@tally.test` /
`e2e-password`. Only the local tarball is installed; npm runs offline.
Migration scripts are skipped to exclude the starter catalogue; `seed-e2e.ts`
provides the e2e data. The backend uses `medusa develop --port 9100` so no
backend production build is needed. npm and Medusa configuration stay in `e2e/.tmp/`.

The web export is built with backend URL `http://localhost:9100` and served on
`http://localhost:8099`, with SPA fallback. The smoke test signs in, sells
E2E-1 and E2E-4 for exact cash, reads the EUR 15 receipt (including 25% VAT),
then checks the completed, captured Medusa order and inventory decrement.
The offline test makes 25 sales (5 online, 20 offline), including cash with
change and a terminal sale of 3 × E2E-5 against stock of 2. It checks growing
pending counts, reconnects without reloading, then verifies exactly one paid,
completed Medusa order per captured client ID, POS totals, exact payment
amounts, inventory deltas (E2E-5 ends at −1), and the stock warning under
Orders → Needs attention. Both tests use their own client IDs and starting
stock, so either file can run first; Playwright uses one worker.

The till prices through TallyUI's store settings (TV4) and Medusa's store
API (D2b), so the seed also has two regions and no default region: Europe
(dk, prices exclusive through the EUR currency preference) and Germany (de,
inclusive through its own region preference). It has one publishable key (the
one Medusa creates at boot) linked to the E2E channel, and an unlisted product, `E2E unlisted` (`E2E-U`), priced and
stocked but only in another sales channel. (Medusa 2.21.0 skips the store
API's channel filter only when the store has at most one sales channel; with
several, a product in no channel is excluded for every key. Its own channel
keeps it unlisted for the E2E key either way.) A fresh sign-in therefore shows "Set up this
till"; `signIn` picks Europe (its `region` argument), so the other specs keep
their Danish 25% exclusive totals. `pricing.spec.ts` proves the choice screen,
the "does not cover" error for Germany (the Copenhagen location is in dk, and
the country always follows the stock location), Medusa's calculated Europe
price for `E2E-1` in the catalogue, an exclusive sale applied with no
warnings, that `E2E-U` stays hidden ("5 products"), that a region change
resyncs the catalogue at the new region's price (the test gives `E2E-1` a
Germany price and moves the location to de, then restores both), and that the
choice survives a reload. It sells only `E2E-1`.

`E2E product 4` has a second variant (`E2E-4B`, alongside `E2E-4`) so the
variant chooser — the app's only stock display, which opens only for a
product with more than one variant — has something to exercise. `live-stock.spec.ts`
signs in, opens the chooser and, using the admin API directly (restoring the
level in `finally`), proves the app's ADR-060 stock reconcile reaches the
chooser without a catalogue pull: one test flips `E2E-4B`'s stock and
triggers a reconcile pass via a visibility change (overriding
`document.visibilityState` and dispatching `visibilitychange`, since the
app's `AppState` on web follows page visibility); the other sells `E2E-1`
while route-intercepting `/tally/v1/commands` to add an `insufficient_stock`
warning to the result, which the app treats as its own trigger for a pass,
with no visibility change needed. A third delays `/admin/inventory-items` 750 ms under an open chooser, which must turn Out of Stock with no reopen (ADR 0007: the chooser is live).
None of them sells `E2E-5` or leaves stock
changed.

`live-tab.spec.ts` proves ADR-061 (exactly one live tab per store): a second
tab takes over from the first, which shows a "MedusaPOS is open in another
tab" screen with no search box, and "Use here" hands the POS back; a payment
in the tender stage defers the hand-over up to 10 s before the second tab
goes live (no sale is completed); closing the live tab, rather than a
graceful hand-over, frees a waiting tab within 5 s; and a `pagehide`/
`pageshow` cycle (the browser's back-forward cache) parks the tab and then
reopens both the product cache and the order store fresh, checked with a
sale of `E2E-1`. It uses the shared sign-in fixture and sells only `E2E-1`.

`storage.spec.ts` proves the SQLite-wasm storage switch (ADR-061 part A): one
test sells `E2E-1` with `/tally/v1/commands` route-blocked (the sale stays
pending), then reloads with `/admin/products` also blocked — the catalogue
still shows the 5 products and the pending sale from the SQLite-wasm cache,
not the network — before unrouting both and checking the sale syncs. The
other seeds one pending `E2E-1` order into the pre-SQLite Dexie order
database via `window.__medusaposSeedLegacyOrder` (an `EXPO_PUBLIC_E2E_DEBUG`
hook, like `__medusaposCatalogue`) before signing in, then checks the order
carries over, syncs, and the legacy Dexie database is gone afterwards. Both
sell only `E2E-1` and check its stock delta, like `smoke.spec.ts`.
Both seed at `pos_orders` schema v0 (pre-TallyUI #123): the legacy hook, and
`__medusaposSeedV0Order` into the SQLite order store, whose test signs in with
`/tally/v1/commands` blocked, sees the migrated sale "Waiting to sync", then
one Medusa order.
Both open `pos_orders` through TallyUI's `addPosOrderCollection` (ADR-032 amendment 2); a DM4 has no e2e (production web storage doesn't validate), so `order-store.test.ts` covers DM4 then fix.

Every `window.__medusapos…` hook goes through `apps/expo/lib/e2e-debug.ts`
(`exposeE2eHook('Catalogue', …)`), the only app code that writes to `window`
for E2E. Its branch is guarded by `EXPO_PUBLIC_E2E_DEBUG === '1'`, which a
production export folds away together with the branch's marker
`medusapos-e2e-debug-hook`. `scripts/check-web-bundle.sh` fails closed: on
that marker (or a `__medusapos…` name or a key) in any exported `.js`/`.html`,
on any file it cannot read, and on app source outside that module and tests
that contains `__medusapos` or writes a `window` property.

The same file proves the storage-health prompts (ADR-061 part B): one test
completes a cash sale for `E2E-1` with its insert held
(`__medusaposHoldOrderInserts`, past the register check and session stamp
that read storage first, ADR 0017), kills the storage worker via
`window.__medusaposKillStorageWorker()` (another `EXPO_PUBLIC_E2E_DEBUG`
hook, terminating the worker without forgetting the storage), and releases
the insert into it — expecting "Saving is slow…", then "Storage stopped"
once Orders' Retry reads the dead storage, then a Reload that brings the app
back live (the killed sale itself is never checked). The other opens a second
page at the static worker URL and starts a bare `Worker` there to hold the
opfs-sahpool pool outside the coordinator, then signs in and expects the
blocked screen with Reload; closing the holder page and reloading recovers.

`discount.spec.ts` proves cart discounts (TallyUI ADR-062). One test signs in
(the plugin reports `order.create` 1 and 2, so the session stores 2), gives
two `E2E-1` a 10% line discount and a €0.50 order discount, checks that the
cart and the receipt show TallyUI's `order.display` rows (ADR 0008): the line
at €4.00 before its discounts, its "10% −€0.40" chip (receipt: "10% off"
−€0.40), then Subtotal €4.00, the order discount's "Discount −€0.50" row,
Discount €0.40 (the line's),
VAT €0.78 and Total €3.88. It pays exact cash,
and expects the outbox result `applied` with no warnings, a version 2 command,
Medusa's total equal to the till's, and one "POS discount" adjustment of the
line's `discountMinor`. The other route-intercepts `GET /tally/v1/info` to a
404 before a fresh sign-in (capability 1): applying a discount shows TallyUI's
`finalize: discounts are not supported by the server yet (order.create v2)`
at once, nothing is sent, and the undiscounted sale then goes out as version 1.
A third gives `E2E-1` 100% off and completes it with cash at €0.00: applied
with no warnings, a server `totalMinor` of 0 and one Medusa order (the plugin
needs no payment collection for it). These three sell only `E2E-1`. A fourth
gives two `E2E-1` and an `E2E-2` a 10% order discount: one "Discount (10%)
−€0.75" row in the totals and no chip, Checkout €8.44 as before, and its ✕
brings back €9.38.

`phone-cart.spec.ts` is the one spec at a phone viewport (360 × 740; the
others run at Desktop Chrome, 1280 × 720) and proves the phone sale layout
(ADR 0009). It adds two `E2E-1` by scan and checks that the cart bar is the
full width, at least 56 px tall and reads "2 items". It opens the cart, gives
the line 10% off and the order €0.50 off, and goes back to see the bar's
€3.88. It reopens the cart and expects the line, the Total row and the
side-by-side Cash and Card terminal buttons in the viewport, and again after
scrolling to the order discount's ✕. A tap on `E2E-2` stays on Products with
"3 items". With the order discount form open the two lines overflow, so
scrolling to its Cancel moves the first line out of view while Total and Cash
stay. It pays exact cash, and the new sale opens on Products with "Cart is
empty". A second test opens the cart, keyboard-wedge scans `E2E-2` in (sent
as `wedgeScan`'s keys stamped 10 ms apart, staying on Cart), scans an unknown code to see the "No
product matches" alert with nothing added, types into the line's discount
form without triggering a scan, then pays exact cash for `E2E-1` and `E2E-2`.

Paying needs an open register (ADR 0017), so `signIn` also binds the fresh
till to Register 1 and opens it with a €100.00 float (`openRegister`; on a
phone its register pill opens the cart view, where the picker shows).
`register.spec.ts`, at 1280 × 800 and at 360 × 780, signs in without that,
sees the picker and then the open card above a cart whose Cash refuses,
opens with 100.00, sells `E2E-1` for exact cash, checks the panel's "1 sale
this session" and expected cash, and records a €5.00 paid in and undoes it.
It then counts the drawer (ADR 0018) with the denomination tiles, exactly
the expected cash, closes under the €5.00 threshold, checks the closure
sheet, sees the open card prefilled with that count, and reads the last
closure's figures behind "Register ›". A second test counts €90.00
against €100.00 expected, gets "Manager approval", aborts the sign-in
request to see "Connect to approve, or count again." with only Cancel, then
approves with the e2e admin's own login. The closure shows "Approved by …",
and the password is in neither the URL nor web storage. A third test fails
the closure's write once (`window.__medusaposFailNextClosureInsert()`, an
`EXPO_PUBLIC_E2E_DEBUG` hook), which leaves the session closed with no
closure, as a restart mid-close does. It then checks that TallyUI's "Finish
closing" card completes the close with the stored count. Each state is
attached as a screenshot (also saved to `REGISTER_SHOTS_DIR` when set).

`cash-rounding.spec.ts` (AUDIT 11, ADR-094), at 1280 × 800, sets the Europe
region's `tally_cash_rounding_increment` to "0.05" through the admin API
before signing in, and restores it (and `E2E-1`'s stock) in `finally`, so
every other spec still sees no increment. Settings › Store reads "Nearest
0.05" and its Admin link opens `/app/settings/regions`. `E2E-1` with €0.02
off is €2.48: the cash tender shows €2.50 "Rounded from €2.48", Exact takes
a €2.50 leg, and the posted `order.create` carries `totalMinor` 250 and one
`cashRoundings` entry of +2 on the cash payment. The receipt shows the
Rounding row; Medusa's order and capture are the exact €2.48, with the
rounding in its metadata. The Z report prints "Cash rounding" after Sales,
and Reports' Taxes card shows the Rounding and a €2.50 gross.

`tax-rate-change.spec.ts` (AUDIT 4, 28), at 1280 × 800, changes the Danish
default rate from 25 to 10 % through the admin API while the till is open,
and restores it (and `E2E-1`'s stock) in `finally`. The sale already open
keeps €2.50 and the till says that the store's total is €2.20; the end of
that sale reads the rates again, so the next one charges €2.20 with 10 % tax
and the store agrees.

CI runs all tests on every PR in **End-to-end (web)** with Postgres 17 and
Chromium. Failures upload `test-results` and the HTML `playwright-report`.
Global teardown force-drops only `medusapos_e2e` after the run; a failed drop logs a warning without failing the run.

Every fresh harness start destroys only `medusapos_e2e`. It never touches the
shared dev store. Playwright stops the servers it starts. Outside CI, `E2E_REUSE=1`
reuses an already-running server; stop it yourself before repeating the full
suite, since the short-sale scenario requires E2E-5 to start at 2. Traces are saved on first retry;
results and temporary build/pack artifacts are ignored by Git.

## With Medusa RBAC on

`pnpm e2e:rbac` runs `e2e/rbac` against the same throwaway store with RBAC on (ADR 0023): `start.sh` with
`E2E_RBAC=1` sets `MEDUSA_FF_RBAC=true` (the dev store's `medusa-config.ts` then adds the RBAC module), runs
the packed plugin's `tally-pos-roles` script, and `seed-e2e-rbac.ts` adds `pos-cashier@tally.test`
("POS cashier" only), `pos-manager@tally.test` ("POS manager" only) and `no-pos@tally.test` (no roles), all with `e2e-password`. `e2e@tally.test` is
super admin. It uses the same ports and database as `pnpm e2e`, so run the two one after the other. The suite
runs twice, without and with `MEDUSA_FF_RBAC_FILTER_FIELDS=true`, where Medusa leaves out what a role can't read (#1951).

## Capture

`pnpm capture` (`e2e/capture`) shoots every `docs/v2-parity/DEMO-PARITY.md` row at desktop 1280×800, tablet
1024×768 and phone 390×844 against the same throwaway store, one row after another from a reset Sale, and writes
`<row>-<size>.jpg` plus a `README.md` index to `CAPTURE_OUT` (default `e2e/.tmp/capture`). `CAPTURE_ROWS=01,07`
shoots only those rows and keeps the other rows of the index already in `CAPTURE_OUT`; for a full run, delete the
folder first. The index names the commit it was taken at, with "dirty" when the tree differed. A row that cannot be reached is marked `failed:` in the index, the rest carry on, and the
run fails at the end. It refuses `E2E_APP_URL`/`E2E_BACKEND_URL`: it never shoots the shared demo.
The committed shots: `CAPTURE_OUT=docs/v2-parity/demo-shots/capture pnpm capture`.

## Against a hosted app and backend

Set `E2E_APP_URL` and `E2E_BACKEND_URL` (both, or the config refuses to load),
plus `E2E_EMAIL` and `E2E_PASSWORD`, to run against already-hosted servers:
Playwright then starts no servers and drops no database. The backend needs the
`E2E-*` fixture products from `seed-e2e.ts`; the hosted demo store has them
(see `deploy/demo-backend/README.md`). Run only `smoke.spec.ts` there:
the offline spec needs a fresh store where E2E-5 starts at 2.

## Intermittent SKU-lookup miss

**Symptom:** in `offline.spec.ts`, `sellBySku` types a SKU (E2E-3 or E2E-4),
presses Enter, and the search box keeps the SKU: the app's local catalogue
lookup found nothing at that moment.

**What is ruled out:** SKU lookup is local (over the replicated catalogue);
the catalogue replicates from `/admin/products`, which does not use the
search module. The `Search index "product" has no active version yet` lines
in the backend log come from search consumers before the first seed finishes
and are not linked to the lookup.

**Tally (2026-09-24),** e2e runs with the dev store's product search index
working (PR #28):
- before CI diagnostics (#33): 3 misses in 8 runs;
- with diagnostics, TallyUI 78cada7/851206a: 0 in 9;
- with TallyUI 6b1b0b7 (Medusa connector replication cursor fix, TallyUI
  #48): 0 in 10.

The cursor fix is a plausible cause of the change but not proven.

**Diagnostics:** CI keeps a Playwright trace for failed tests
(`retain-on-failure`), and e2e web builds (`EXPO_PUBLIC_E2E_DEBUG=1`) keep a
catalogue snapshot on `window.__medusaposCatalogue`; on a miss, `sellBySku`
attaches it to the test as `catalogue-snapshot` (in the `e2e-failure` CI
artifact). Production builds carry none of this.

**Rule:** a SKU-lookup miss is a bug, not a flake: do not rerun it away.
Download the `e2e-failure` artifact, read `catalogue-snapshot` and the trace,
and open an issue with them.
