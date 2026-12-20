# Phone sale layout

Status: Accepted
Date: 2026-09-25

## Context

The phone is the tester's main surface. Below 900 px the sale screen stacked
the catalogue and the cart 50/50, and TallyUI's `CartPanel` scrolled only the
lines under a pinned footer that held the order discount chips, the "Order
discount" button or form, the totals, the error and two full-width pay
buttons. In the bottom half of a 360 × 740 screen that footer left the lines
almost no height, so after a discount they were pushed out of view.

## Decision

**Phone mode, below 600 px window width.** The sale screen has two
full-height views and no split:

- **Products** (the default): the catalogue and sync status, with a cart bar
  pinned at the bottom. The whole bar is one button, at least 56 px tall:
  "Cart · 2 items" on the left (the sum of line quantities, "1 item" when
  singular) and the cart's own Total on the right, from the same
  `buildReceiptData` totals. Its label reads "Open cart, 2 items, €3.88", or
  "Cart is empty" and disabled. Adding a product, by tap or scan, stays on
  Products so scanning continues.
- **Cart**: a "Products" back button (at least 44 px) above the cart at full
  height. Going back never changes the sale.

While the sale is in tender, the Tender screen replaces either view at full
height. The receipt is unchanged, and a new sale starts on Products.

**The cart, at all widths.** Scrollable: the lines, then the order discount
section (its chips, the "Order discount" button or its open form) directly
after the last line. Pinned footer: the totals block as it was ("Includes
discounts of …" and `CartTotal`), the sale error, and Cash and Card terminal
side by side, each at least 48 px tall.

The cart uses TallyUI's `CartPanel` with its `afterItems` slot (TallyUI
#136) for the order-discount section. The earlier composition existed only
for the missing slot: the footer was always pinned, and react-native-web
gives every `View` `minHeight: 0`, so no app-side layout cause existed.

From 600 px the existing split stays (a column below 900 px, a row from
900 px), with the new cart structure.

## Consequences

- On a phone the lines, the Total and the pay buttons are always visible
  together; a long order discount form scrolls with the lines instead of
  squeezing them.
- The catalogue unmounts while the phone shows the cart, so its search text
  and scroll position reset on the way back; the sale itself never does. A
  scan made there still adds the product, through a wedge listener on the
  cart view itself (web; `apps/expo/lib/use-wedge-scan.ts`).
- The totals block moved unchanged, so its later replacement (#66) is a
  like-for-like swap in the footer.
- `e2e/phone-cart.spec.ts` runs at 360 × 740; the other specs stay at
  Desktop Chrome. Unit tests set the jsdom window width, which otherwise
  reads 0, that is, phone mode.

## Amendment 2026-11-17: v2's bottom tab bar

The cart bar and the Cart view's "‹ Products" back button are replaced by
WCPOS v2's phone tab bar (`docs/v2-parity/demo-shots/17-pos-demo-phone.jpg`):
two tabs, Products and Cart, under both views while the sale is in the cart
stage (`apps/expo/components/phone-tab-bar.tsx`). The Cart tab carries
TallyUI's `InCartBadge` with the sum of line quantities and is named "Cart",
"Cart, 1 item" or "Cart, 2 items"; it opens an empty cart too, as v2's does.
The bar shows no total (v2 shows none; the cart's Total is one tap away). The
Cart view keeps a head row only for the register control. Tender and receipt
hide the tab bar as before.

## Amendment 2026-12-15: v2's boundary

The Sale now uses `width < 768 || height < 480` for phone mode, matching v2's
`device.ts` rule and the app frame, so a sideways phone gets the Products/Cart tabs.
At 480 px high or more, the column runs from 768 to 899 px wide. The area tables keep their own 600 px breakpoint.

## Amendment 2026-12-20: two columns on portrait tablets

From 768 px wide and 480 px high the till always uses two columns, as in v2's `device.ts`.
The stacked layout from 768 to 899 px is withdrawn. On portrait tablets (768 to 834 px)
it showed only one row of products above the cart. Landscape phones now use phone mode
on the paid screen too.
