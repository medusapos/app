# Front desk decisions on v2-parity rows

Rulings that settle how this app answers a v2-parity row, newest first.
Row numbers are those of the list each ruling names. The gap maps
(`AUDIT.md`, `DEMO-PARITY.md`) give a row's status; this file gives the
reason behind a ruling.

## 2026-12-23: what is left of the v2 gap map

- **A finished order (AUDIT 18).** Built: editing the note (#1932), and an
  Edit tab on this till's own sales (#1931). Both only for logins that
  Medusa lets update orders. Parked: changing the tender, the customer, tax IDs and
  custom fields. Different: "Paid on", and changing the cashier or the
  store.
- **Refunds (AUDIT 19).** Different: "Refund as cash instead". ADR 0027 D1
  stands: a card part goes back to the card. When a card refund fails, the
  plugin parks it as `money_unconfirmed` and never guesses that it failed,
  so a cash refund there could pay the customer twice. "Record only" is
  parked.
- **Invoice to pay later (AUDIT 13).** Parked, for one ADR together with
  "pay now, ship later".
- **Cloud printers (AUDIT 22).** Parked: they need a print queue in the
  plugin.
- **Customer display (AUDIT 24).** The shop logo is parked until the
  plugin has a store logo setting. Greeting the customer by name is
  Different, because the display gets no customer data.
- **Switching the register with the drawer open (AUDIT 33).** Parked
  until a shop has a second register.
- **Rows closed.** AUDIT 21 and 25 are Has, with their hardware proof
  still owed. 34 is Different. 38 and 41 are Parked.

## 2026-12-21: host rows 4, 12, 31 and the barcode inline edit

Rows from TallyUI's host-row list for medusapos (`PARITY.md` at
1780d1f50, 2026-12-20).

- **Row 4, Tender: the last payment finishes the sale.** Follow v2. The
  till passes `completeOnPaid` to `TenderPane`, so the payment that
  covers the balance completes the order and opens the receipt in one
  press. This withdraws D7 of 2026-12-11 ("do not pass completeOnPaid").
  It ships as one PR on the money screen, with three conditions:
  - the change due is as readable on the paid screen as it is today;
  - a failed completion offers Retry and never takes the money again;
  - the capture set is redone, with before and after shots beside v2.

  Shipped in #1562 (`86c40d1e`, 2026-12-21). The desk read the shots and
  marked row 4 as matching v2.
- **Row 12, Featured and Brand pills.** Different. Medusa has no
  featured flag and no brand on a product. The collection and tag pills
  cover the same need, and the till already filters on both. No naming
  convention is added for either, because Medusa Admin would not know
  about it.
- **Row 31, Settings: printers.** Build Copy setup report now, as one
  small app PR. Its test proves the copied text holds no token, address
  or customer detail. Finding USB and Bluetooth printers stays parked
  until a printer is on the bench (as ruled on 2026-12-11).
- **Barcode inline edit in Products (AUDIT 30).** The spec is approved,
  with these changes:
  - the edit is gated on a new `editVariants` capability, read from
    Medusa's `product_variant:update` permission, not on `editProducts`;
  - offline, the barcode stays read-only and nothing is queued. This is
    Different from v2, which queues the edit;
  - a refused duplicate barcode shows Medusa's message in the cell and
    keeps the old value.

  The TallyUI part is filed through the tallyui worker. The plugin spec
  rides with `editOrders`.

## 2026-12-20: order edit, pay later, fully paid X

- **Order email and address edit (AUDIT 18).** Build it. Only logins
  that Medusa lets update orders may use it. The route already enforces
  that, so the Edit tab is hidden for every other login instead of
  showing a button that fails. Delete is Different.
- **Pay now, ship later.** Not a select on the sale. It is a feature
  that needs its own ADR, and it is on the backlog, not started.
- **Fully paid sale, X on the tender pane.** Follow v2. On a fully paid
  sale, X means Done: it fires once, only online, and only when the sale
  is not already saving. A part-paid sale still asks first. This is a
  `TenderPane` change in TallyUI for every host; the app adopts it at
  the bump that ships it.

## Decided by the MedusaPOS lane, not the front desk

Small choices the front desk left to the lane. The front desk can
overrule any of them.

- **2026-12-22, refused payments are shown to every cashier (AUDIT 18).**
  Different. v2 shows a refused payment only to the cashier who took the
  sale. This till shows it to every cashier who signs in there, so an
  unsettled payment does not disappear from the next cashier or the
  manager.
- **2026-12-22, direct scanner profiles belong to the till (AUDIT 25).**
  Different. v2 keeps them per cashier. The scanner is the till's
  hardware, and the browser's permission for it belongs to the till's
  browser. Per cashier, everyone would have to pair the same scanner
  again.
- **2026-12-22, the Customer column in Orders sorts by the name (AUDIT 18).**
  Different. v2 sorts it by the account number. A Medusa account ID means
  nothing to a cashier, so a list in that order would look unsorted.
- **2026-12-23, a till sale shows the store's billing address (AUDIT 18).**
  Once the store has answered, Orders shows the billing address the store
  holds, not the one the till sent, because the address can now be changed
  after the sale. While the store has not answered, the sent address shows.
- **2026-12-23, a sent sale shows the store's note (AUDIT 18).** The note can
  now be changed after the sale, so once the store has answered, Orders and
  the reprint show the note the store holds. A sale sent by a till too old to
  send its note keeps its own, and the receipt still says it was not sent.
- **2026-12-23, Find printers looks at the usual shop networks (AUDIT 22).**
  As v2. A browser does not tell a page its own network address, so the
  search tries seven common networks and sweeps at most two of them: the
  first two whose gateway answers or refuses at once, as a browser does not
  tell the two apart. A printer on any other network is added by its
  address. On a secure page only Chrome and Edge can search, after the
  cashier allows local network access; other browsers get a notice that
  says so.
- **2026-12-23, no "still owed" lines on a refund (AUDIT 19, 21).**
  TallyUI 6.54.0 can show which part of a refund the store still owes. It
  needs a refund answer that says so. Our plugin's refund either moves all
  its money and says succeeded, or parks the command for Medusa Admin and
  prints nothing, so there is never an owed part to show. If the plugin
  ever reports a part as pending, turn the lines on then.
- **2026-12-31, a refund needs a reason (AUDIT 19).** v2 lets the reason stay
  empty. Here the refund form asks for one before it can be sent. Different,
  kept as it is.
- **2026-12-31, lists go by width, not by pointer (AUDIT 18, 31, 32).** v2
  draws rows without column heads on any touch screen, a wide tablet
  included. Here a tablet gets the table with its column heads: Orders and Coupons
  from 600 px wide, Customers from 768 px. Narrower than that, a list
  gets the rows. Different, kept as it is.
- **2026-12-31, a refund counts on the day it was made (AUDIT 17).** Reports
  puts a refund on the day of the refund, by the device's day, the same as a
  sale. That holds for a sale older than the period too. A refund without a
  date stays on the sale's day. Sales figures don't change: sales and refunds
  stand side by side. Below plugin contract 23 the whole report counts
  refunds by the sale's day. v2 also counts refunds by their own date.
