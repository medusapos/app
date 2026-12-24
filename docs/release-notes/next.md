# Medusa POS, next release (notes in progress)

These notes are collected as changes merge, and become `v<version>.md` at release (see `docs/release-checklist.md`). They are not complete yet: changes merged before this file was started are still to be added.

## What's new at the till

- **A sale in progress survives a reload or restart.** While the register is open, the till keeps a copy of the sale on the device from its first item until you finish it. If the tab is reloaded, closed or crashes:
  - **If the sale reached the till's Orders:** the copy is removed.
  - **If not, and the same register session is still open with nothing on screen:** the till brings back the latest such sale, with the message "Sale brought back" if it already had a payment.
  - **Any other leftover sale:** it is kept as a parked sale. The Open orders list, opened from the sale count when the tabs don't all fit, shows it as "Unfinished"; the tabs themselves don't mark it yet. That covers a sale from an earlier register session, older ones, and a sale when another is already on screen.
  - **A card payment the store captures, taken before the restart:** press Check payment before you can complete the sale. The check confirms the payment, or voids it.
  - **A card payment whose result the till doesn't know:** look for it in the store's payments. If there is no charge, release it, after ticking that no charge was found. If the customer was charged, refund it with the card provider first.

  (TallyUI 6.43.0, medusapos/app#1415; a sale with no payment yet since TallyUI 6.50.0)
- **Open orders shows how long each sale has been open.** The age in the Open orders list counts from the sale's first item. Before, parking a sale again set it back to "now", and the sale on the till always read "now". (TallyUI 6.50.0, medusapos/app#1487)
- **Clear All Local Data names unfinished sales.** A sale still in progress is listed as an "unfinished sale", apart from parked sales; sales already in your parked list, "Unfinished" ones included, count as parked sales. Clearing either needs a manager's approval online, and is refused offline, as before. A sale that has already reached the till's Orders isn't listed again. (#1415)
- **The filter bar follows your order.** Drag In Stock, On Sale, Tag and Collection into any order in Product settings, and the Sale's filter bar shows them in that order. Before, In Stock and On Sale always came first. (TallyUI 6.50.0, medusapos/app#1500)
- **Sync on the product sheet.** A product opened from the Products area has a Sync button at the bottom. It brings in the store's latest product changes, as the arrow under the list does, and the open product updates. (TallyUI 6.50.0, medusapos/app#1500)

## Register figures

- **Expected cash now includes cash taken on a sale in progress.** When the register is viewed with the sale screen closed, the drawer's expected cash includes cash already taken on an unfinished sale. That cash is in the drawer; before this release it was left out of the figure. With the sale on screen it's counted once, as before. (#1415)

## Known limits

- **Finish a partly paid sale before you close the register.** The store counts all of a sale's payments in one register session, even when part of the money was taken before a close and the rest after it. The till's own closures are right, but the store's figures are not. Example: on a €10.00 sale, €6.00 is taken before the close and €4.00 after it. The store then expects €6.00 too little for the first session and €6.00 too much for the second, and asks for a manager's approval both times. Differences up to the approval limit (€5.00 unless you changed it) go through without a question, and the store keeps the wrong expected amount. The count screen warns when a sale is partly paid. If the customer isn't coming back, cancel the payment before that first close. After it, finish the sale rather than cancel: money given back for an earlier session isn't in the till's own figures either, so the drawer comes out short. (#1958)
- **Give the right to manage roles only to the store's owners.** With Medusa's roles on, someone who can change roles can widen what their own login may do, so the limits of the "POS manager" role don't hold for them.
- **A manager with a second role that may create products can also set prices on the products they create in a batch.** With Medusa's roles on, the "POS manager" role alone can't create products.
- **Sales today and Reports can differ on the same day.** Sales today leaves out sales the store refused. Reports still counts them under All orders.
- **The Guest filter in Orders means "no customer record".** Someone who checked out on your storefront without an account but gave an email has a customer record in Medusa, so their order isn't listed under Guest. The same goes for a till sale with an email on it.
