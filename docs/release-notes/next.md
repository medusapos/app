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
- **A till started offline remembers whether the store takes cards on a reader.** (#1144)
  - **The store uses a reader:** Card reads "Needs a connection" until the store is back. Before, a till started offline showed the card method for a separate terminal, where the cashier types a reference.
  - **The store had no reader when the till last asked, up to seven days ago:** the separate-terminal card works as before.
  - **The till has no answer, or a "no reader" answer older than seven days:** the separate-terminal card still works, but the tender says no reader was checked. The payment's reference starts with "No reader checked", and that prints on the receipt.
- **On a phone, menus and number keypads open from the bottom of the screen.** That covers the product variations and the quantity and price keypads in the cart. The number keypad for quick discounts in Cart Settings, and the tag, collection and category lists in Products, still open where you press. (TallyUI 6.58.0)
- **A product that is on several lines of a sale gets a new line.** After you split a line, the next tap or scan of that product starts a new line at the catalogue price. Before, it raised the first of those lines, with that line's price or discount. (TallyUI 6.60.0)
- **An order the store refused keeps its lines apart when you reopen it.** Two equal lines used to come back as one, so the total could be a cent or more away from what the customer paid. A sale that was reopened and parked with an earlier version keeps its merged line. (TallyUI 6.60.0)
- **A short barcode scanned into an open number keypad is read as a scan.** The keypad now goes by the shortest barcode length in your scanner settings. Before, a code of fewer than 8 characters was typed in as a number. (TallyUI 6.60.0)
- **Discard a parked sale that no longer opens.** When the store's settings changed since a sale was parked, the till may refuse to open it. Under that message there is now a **Discard sale** button. If the sale holds cash taken in a register session, the till asks whether the cash was given back or stays in the drawer. Cash given back lowers the open register's expected cash; cash that stays in the drawer changes nothing. A sale that holds such cash or another payment needs a manager's approval, a connection and an open register; one with only cash taken outside a register session doesn't. A card payment isn't refunded by the discard, and the manager's dialog says so. A sale with a payment still in progress, or in a currency the store no longer uses, has no such button. (TallyUI 6.58.0)
- **A refund without a clear answer says what to do next.** (#2016)
  - **The store is still working on it:** wait two minutes, then retry on the same till. If the message stays, a manager signs in on that till and retries it there.
  - **The store didn't answer:** retry to check the same refund. If there is still no answer, a manager checks the order in the store admin.
  - **In both cases:** don't refund the customer another way meanwhile, because the first refund may have gone through.

## Register figures

- **Expected cash now includes cash taken on a sale in progress.** When the register is viewed with the sale screen closed, the drawer's expected cash includes cash already taken on an unfinished sale. That cash is in the drawer; before this release it was left out of the figure. With the sale on screen it's counted once, as before. (#1415)
- **Your sales today and Reports now both count a sale the store refused.** It counts until a new sale replaces it, the money is given back when the sale is discarded, an admin rejects it for good, or its store order is cancelled or reversed. Before, Reports counted a sale taken again twice. (#1919)
- **Your sales today, Reports and the closure agree on a failed or unconfirmed card payment.** None of the three counts the sale. Reports and the closure still count the cash taken beside it. Before, Your sales today and Reports counted the whole sale. The sale stays listed in Orders. (TallyUI 6.57.0)
- **Each payment counts in the register session that took it, at the store too.** When a customer pays part of a sale before the register closes and the rest after it, the store's expected cash now matches the till's for both sessions, and it no longer asks for a manager's approval because of it. This needs the plugin version released with this app. (#1958)
- **A refund confirmed after its register closed is asked about at the next opening.** The till shows each such refund with its amount and date, and asks "Was this refund paid out already?" **Already paid** keeps it out of the new drawer's figures. **Not yet** takes it off the cash expected in the new session, and the cashier pays it from that drawer. The register opens once every question is answered. A refund made in a session that was taken over or abandoned is asked about too. (TallyUI 6.57.0; taken-over sessions since 6.58.0)

## Before you update

- **The first opening may ask about old refunds.** After the update, the first time a register opens, it asks about every older cash refund that is on no closure. Have the person who knows those refunds open the register.
- **There is no way back to the previous version.** The update changes how the till stores orders, refunds and printers on the device. If an earlier version opens again on that device, its Orders screen shows none of the orders kept on the device, not even those from before the update. Printers you added are missing there, and refunds and an open register can be missing too. A sale still waiting to be sent can't be sent from there. Nothing is lost: they are all back once the new version opens again. Before you update, send all waiting sales and refunds to the store.

## Known limits

- **Sales of a session another device took over are on no closure.** When one till takes over the register from another, the sales the first till made in that session stay in Orders and in the store, but they are on none of that till's closures, and it doesn't say so yet. (TallyUI/tallyui#3302)
- **A card payment decided later doesn't come back into the figures.** If the store took a sale but its card payment failed or is unconfirmed, Your sales today, Reports and the closure all leave the sale out of the sales count, the total and the tax. Cash taken beside that card still counts as taken. If the store later confirms the card payment, the till isn't told, so the sale stays out of all three. Check the payment in your store's admin.
- **A closure is never rewritten.** It is the record of what that close counted, while Reports shows how things stand today. If an admin rejects a sale after the register was closed, the sale leaves Reports but stays on the closure. (#1919)
- **A partly paid sale across a register close needs the new plugin version.** With an older plugin, the store still counts all of a sale's payments in one register session, so its expected cash is wrong for both sessions and it can ask for a manager's approval twice. The till's own closures are right either way. A register closed before the plugin was updated keeps the figures it has. (#1958)
- **A sale that finishes just as its register closes can shift the store's figure for that close.** If the sale reaches the store before the closure, the store counts it in that close although the till leaves it out, so it can ask for a manager's approval or store a difference that isn't there. No cash is lost, and the till's own closure is right. (#1983)
- **The Guest filter in Orders means "no customer record".** Someone who checked out on your storefront without an account but gave an email has a customer record in Medusa, so their order isn't listed under Guest. The same goes for a till sale with an email on it.
