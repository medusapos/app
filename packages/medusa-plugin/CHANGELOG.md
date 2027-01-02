# Changelog

## Unreleased

### Upgrading from 0.9.0

In this order:
1. Install the new version with `npm install @medusapos/medusa-plugin@<version>`.
2. Run `npx medusa db:migrate`. The plugin has five new migrations. Without them the backend starts, but every read of a register or a closure fails.
   If your store has POS roles, open Settings, Users after this step and check that each person has only the role you gave them.
3. If you use the "POS cashier" or "POS manager" role, run the role script (next point).
4. Restart the backend.

- **If you use the "POS cashier" or "POS manager" role, run the role script again after upgrading, then restart the backend:** `npx medusa exec ./node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-pos-roles.js`. Both roles can then read what they could not before: every order of the store, web orders with the customer's name and address included, and draft orders. While an order is being changed in Medusa Admin, the order's preview shows them the open change too. They can also start Medusa's own order export; fetching the file needs other rights. A right you took away from one of the two roles by hand comes back when the script runs again. Until the script has run again, a till signed in with one of these roles shows only its own sales in Orders and says so.
- **To go back to 0.9.0, finish these on this version first:**
  - Let every till send its sales, and close every register. On 0.9.0 a register left open can show a shortage that isn't there, because cash already counted in an earlier drawer counts again.
  - Settle each refund that `tally-refunds list` shows. On 0.9.0 don't run `resume` on a refund whose goods came back in Medusa Admin: it can add them to the stock twice.
  - Settle each card payment that the log says needs a person, with `tally-terminal-resolve <clientPaymentId> record|end <who>`. 0.9.0 doesn't have this command, and its own check can take such a payment although the order is already paid.
  - Change the two roles as the next point says.

  Then run `npm install @medusapos/medusa-plugin@0.9.0` and restart the backend. The database needs no change. What the newer version stored stays there and is used again after the next upgrade. The fixes below are gone on 0.9.0.

  Going back was tried on a local store, with the role changes below. Settling a card payment with `tally-terminal-resolve` was not tried. Not tested: the till app, a real Stripe account, a card reader.
- **If you go back to an older plugin version after running the script**, first take `customer:update`, `customer_address:create` and `customer_address:update` away from the "POS cashier" and "POS manager" roles, and `product:update` away from "POS manager": in Medusa Admin under Settings → Roles, open the role and choose "Manage permissions" in its menu. On 0.9.0 the POS roles are not limited as they are in this version. Go back only for as long as you must, and upgrade again before cashiers use the till. Give both roles their old names back as well: an older version knows them only by name. If you ran its role script while they had other names, it made two more roles with the old names. After the next upgrade the script then stops and says what to do. You may also take `order:read` away from both roles: an older version doesn't need it, and the next run of the script gives it back.
- **The role script also puts a mark on the "POS cashier" and "POS manager" roles, and the plugin knows them by it.** Once the script has run on this version without an error, you may give them other names. Until then keep the two names. If you renamed one of them earlier, give it its old name back, run the script, and then rename it again. If you ran the script first, it made a new role with the old name and put the mark on it. Use that new role from then on: give it to everyone who has the role you renamed, and remove them from the renamed one. The plugin no longer limits the renamed role, because it has neither the POS name nor the mark. Your staff must sign in again after the change. You may then give the new role the name you want. Don't give the old names to other roles afterwards. The script looks for the mark first. When the mark is on one role and another role has the old name, or when a role has the name of one POS role and the mark of the other, the script changes nothing, ends with an error, and says what to do. Follow its steps in their order. A role that gets permissions from a POS role above it has the same limits on what it may edit; to allow more, give the login a second role. This starts with the upgrade, before you run the script. It deletes only what its permissions say, as the POS roles do. A role that gets nothing from a POS role stays your own. A login whose roles were all deleted may no longer make the changes the POS roles are limited in.
- **Known limit of the register closure:** when a closure names a payment in `heldPayments` for an order the store has refused or not finished creating, the expected figures take the amount the till states. The store has nothing to compare it with yet, and it doesn't compare again when the sale is finished later. The till sends the amount it took, so its closures are right. If you send closures from a client of your own, send the full amount: too small an amount hides a shortage in the drawer.
- **Known limit of the list of sales a closure doesn't count:** after a closed register was reopened, the list can name an unfinished cash sale from before the reopening although its cash was in the drawer when it was counted. It happens only when the closure stored the till's own figures, because a sale was still waiting to be sent, and when the till no longer reports that cash sale, for example because it lost its data. No figure changes. Compare the sale's time with the time of the reopening before you look for missing money ([#2127](https://github.com/medusapos/app/issues/2127)).

### Added

- **The till can refund a web order that was partly paid with store credit, once everything left on it comes back** (plugin contract 43). The refund gives back the price of the goods coming back, but never more than what is left on the payment. The store credit stays as it is: the plugin doesn't give any back.
  - Before the refund, `POST /tally/v1/orders/{id}/refund-quote` says what stays open afterwards: `openStoreCreditMinor` for the store credit and `openPaymentMinor` for the payment. Settle those amounts in Medusa Admin. `order.refund` version 2 has to send both figures back. If they are missing, the store refuses with `order_state` and `data.state: "store_credit_open"`, and the message names the amount. An older till app can't send them, so it shows that message and refunds nothing.
  - Goods returned in Medusa Admin first count as back, with or without money given for them. A return that is only requested there has to be received or cancelled first.
  - Known limits: when only some of the items come back, refund them in Medusa Admin. A gift card used as store credit at checkout is treated the same way. Shipping or an extra amount can be refunded only after the goods were received in Medusa Admin, as for every web order.
- **`GET /tally/v1/info` says what time the store has**, as `storeTime`. The till compares it with the device's clock when a register is opened, so a wrong clock is noticed before the first sale.
- **`GET /tally/v1/registers/{id}/closures` lists the corrections of each corrected closure**, as `corrections`, in the same shape as `GET /tally/v1/closures/{id}` (plugin contract 41). The recorded figures don't change, and a closure without corrections has no such field.
- **The "POS cashier" and "POS manager" roles can read the store's orders** (`order:read`), so the till's Orders area lists every order. Both roles only read orders and draft orders; changing them stays refused. See "Upgrading from 0.9.0".
- **A login with a POS role can no longer create a draft order, or read an order's list of changes, its line items or its shipping options at Medusa's own addresses**, unless another of its roles grants `order:update`, `order_change:read`, `order_item:read` or `shipping_option:read`. The till uses none of these.
- **`GET /tally/v1/closures/{id}` lists what the closure doesn't count**, as `unlisted`: sales, refunds and cash movements of its session that aren't in it, that the store never finished, or that belong to another closure (plugin contract 40). It changes no figure.
- **The receipt email's template data says how the sale was paid, its note and who bought it**: `order.payments`, `order.note` and `order.customer` (`name` and `company`). A card reader payment is listed only once the store has captured it. Nothing else in the data changes, so a template that doesn't read them sends the same email. The note can be meant for the staff; print it only if yours are for the customer.
- **A held payment the store has recorded counts as recorded.** When a closure names a payment in `heldPayments` with another method, or with less than the store recorded, the recorded payment counts in the expected figures and is stored with the closure. Before, the closure's own amount counted, and too small an amount hid a shortage. An amount above the recorded one still stands.
- **A register closure can leave out failed and unconfirmed card payments**, and list the ones decided later (`leftOut` and `latePayments`, register version 8). `GET /tally/v1/registers/{id}/closures` and `GET /tally/v1/closures/{id}` return both (plugin contract 39).
- **`POST /tally/v1/payment-outcomes`** tells the till what happened to its reader payments (plugin contract 38). For this the 15-minute check now also follows a failed payment whose hold is still open, for 30 days. If Stripe took that payment in full after all, the capture is recorded in Medusa, so an order that looked unpaid can become paid. Migration: a new nullable column, `hold_released`, on `tally_terminal_payment`.
- **An unconfirmed card payment is compared with Stripe before it is recorded.** The 15-minute check, and a sale the till sends again, now read the payment at Stripe first, also when an earlier try never got as far as the capture and when Medusa already has the capture. If Stripe received another amount than the sale expects, or doesn't answer, the plugin records nothing. The payment stays unconfirmed, and for another amount the log asks for a person to check it. Before, the full amount was recorded whatever Stripe had received. A sale sent again waits for one answer from Stripe per unconfirmed card.
- **`GET /tally/v1/orders`** accepts `customerId=guest` for the orders with no customer (plugin contract 34).
- **`GET` and `POST /tally/v1/orders/:id/note`** read and change the note of a finished order, for logins that Medusa lets edit orders (plugin contract 35).
- **`GET /tally/v1/permissions`** also reports whether Medusa lets this login update products, as `permissions.editProductDetails` (plugin contract 36).
- **`GET /tally/v1/register-names`** lists the tills with their latest names, so the till's Orders area can name another till (plugin contract 42).
- **`POST /tally/v1/release-approvals`** checks the manager who releases a parked refund or a reader payment the till can't check or cancel (plugin contract 37).
- **`tally-ledger-resolve <commandId> receive`** records the returned goods of a parked refund in Medusa without paying anything. Use it when `resume` can't pay the refund, for example because the sale has a payment the plugin can't refund, or when you already paid the customer in Medusa Admin. A refund that only Stripe shows can't be recorded this way yet (#1975). The refund stays parked; after that `apply`, `unbaseline` and `resume` work as for any refund whose goods were received. Their messages now name `receive` while the goods aren't recorded (#1972).
- **`tally-ledger-resolve <commandId> end <who> <reason>`** ends a parked refund that received no goods and started no money, for example because its goods were refunded another way. It cancels the refund's own return in Medusa if one was begun, takes the refund off the `tally-refunds list`, and frees its units and money for a new refund. It pays nothing and moves no stock. A till that sends the refund again is told that a manager ended it. A refund with received goods can't be ended. When the order shows other money since the refund began (a credit line, money of a till refund that isn't a plain goods return, a refund in Medusa recorded with a baseline) or a refund in Medusa that nothing records, it refuses and names what it found. A manager who made sure that the customer isn't paid twice runs `end <who> other-money <reason>`. A refund in Medusa that nothing records has to be recorded first, unless something else took units of these goods. The messages of a parked refund that must not be resumed now name `end` (#1985).
- **The "POS cashier" and "POS manager" roles may now edit a customer**: the email, name, phone, company and addresses, and only these fields. When they edit a customer, the groups and metadata stay closed to both roles, and so does deleting one, unless another role on the same login grants the permission. Adding a customer works as before. The `tally-pos-roles` script adds `customer:update`, `customer_address:create` and `customer_address:update` for this. If you already created the roles, run the script again as described under "Upgrading from 0.9.0".
- **The "POS manager" role may now change a product's name, status and categories.** Changing other product fields, sending a batch of products, and importing products require another role on the same login that grants `product:update`. The `tally-pos-roles` script adds `product:update` for this. The "POS cashier" role does not change. **If you already created the role, run the script again after upgrading, then restart the backend:** `npx medusa exec ./node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-pos-roles.js`. Running the script again keeps the existing role description.

### Fixed

- **A manager's password check that gets no answer no longer counts as a wrong password for 15 minutes.** For device clears, closure recounts and release approvals, a running check counts for 60 seconds and a wrong password counts for 15 minutes from the answer. Approvals for register differences keep the earlier rule (medusapos/app#2286).
- **A late recount can no longer replace a newer one.** The optional `afterRecount` is the sequence of the latest recount shown on the till, or 0 if none. If the store has a newer recount it refuses the write with HTTP 409 `newer_recount`. Requests without the field are recorded as before. No contract number changes.
- **A receipt is emailed once per press of Send.** When the store's answer got lost, the till asked again and the customer could get the same receipt more than once. The till now names each press (`clientEmailId`), and a receipt the store knows was sent isn't sent again for it. A send that failed is still tried again. Two can still arrive when a try stopped half way, or when the email provider took the receipt but reported an error. The store needs this version of the plugin for it; with an older plugin everything works as before.
- **A second failed card refund of the same amount on one payment is flagged too**, also when the 15-minute check didn't run between the two. Before, without a check in between, it was taken for the first one, which had already been undone, and the second could not be undone. `apply-stripe` and `adopt-stripe` settle such a note too, as `refund-failed` does (#2289).
- The advice for a stopped refund now checks every return of its own before suggesting `end`, even after one was marked as other goods. If only units of other lines came back, `end` explains why the refund must stay parked (#2239).
- After a return is marked as other goods, the instructions saved with the refund command now include the warning about when to run neither `resume` nor `receive`. The warning says that `receive` returns the units too. When several returns, order edits or fulfillments are marked for one refund, it names every one that still counts (#2239).
- When a stopped refund's own return already received some of its units, the advice now says to leave the refund parked. Before, it said to run `end`, which refuses such a refund. When the advice is to leave a refund parked because some units did not come back, it now also says to check that the customer was not already paid (#2239).
- The advice for a stopped refund also says to return the units that are part of a fulfillment that still stands when a fulfillment was cancelled and an exchange or a claim is listed, or too few units are left on the order. Before, it only said to settle the rest, and nothing said to return them. A return of the refund's own that already received units now counts as holding them (#2239).
- The advice for a stopped refund no longer reads as "pay the whole refund" when only some of its units came back, and, when a fulfillment was cancelled too, says to receive a return that is only requested only if all its units are part of another fulfillment that still stands (#2211, #2212).
- **Refunding everything a customer bought works for a sale paid on a card reader whose rest was written off by cash rounding.** For example, a sale of 20.04 was paid with 20.00 on the reader and the last 0.04 was written off. The refund that took the last units was refused with "The sale's cash rounding cannot come off this refund." Now the card gets back what is left on it, and nothing is handed out in cash (#2219). Such a refund is still refused when no other part of it can carry the written-off amount and the order's own payment no longer holds that whole amount, because some of it already went back in cash or a stopped refund still waits for it.
- **Such a sale can also be refunded when the shipping is kept or an amount is deducted.** This is about a sale paid on a card reader whose rest was written off by cash rounding, and the refund that takes the last units. The card reader then gives back the written-off amount less, and that amount is booked on the order's own payment, which holds it. It works only while all of the written-off amount is still there, and only for a refund that gives at least that much back on the reader. When the till can't settle the rounding, it now says so and sends the cashier to Medusa Admin (#2237).
- **A refund to the original method no longer asks a used-up payment for money.** This is about a sale paid partly on a card reader and partly by a hand-typed card or cash. When an earlier refund in cash had used up the part the reader didn't take, the next refund still counted on that part, so the store refused the money and the refund stayed parked. Now the card reader gives back what the other part can't (#2244).
- **After a card refund failed and was undone, the next refund asks that card again.** The till still counted the failed refund as money given back, so it took too much from the drawer, or the refund stayed parked. Now the card reader's payment counts as holding that money again. In two rare cases the till now refuses a refund it paid before, because the sale's cash rounding can't be settled with it: the sale has a rounding up recorded on the card reader's payment, or a stopped refund still waits for the money the rounding belongs to. Nothing moves then: refund it in Medusa Admin (#2278).
- **The advice for a stopped refund is clearer.** It says once what to do about cancelled fulfillments, names the refund's own open return, and says that "the rest" to settle includes the refund's amount for the units that came back and any shipping or adjustment in it; take off any money already given back for it and, if other goods were given instead of those units or a fee was added to the order, what they cost less any extra money the customer paid for them, and pay nothing if nothing is left (#2189).
- An interrupted refund whose order can't be refunded at the till any more, for example a web order canceled in Medusa Admin meanwhile, no longer answers "still in progress" for good. When a manager sends it again after two minutes, the store parks it, pays nothing and says what to do. On a canceled order, look at what the cancellation paid back before anyone pays the customer. [The README](README.md#interrupted-refund-order-refused) says how to end the refund there, and what to do when it has to stay parked (#2019).
- **Behaviour change:** a refund at the till covers only the shipping that was sold with the order, and it is paid only from the payments that paid the sale. For shipping added later in Medusa Admin the store answers `order_state` with the reason `shipping_added_later` and "This shipping was added in Medusa Admin. Refund it there." (#2180). The shipping of a web order's own checkout is refunded as before. A sale whose card payment failed after the order was made and that was then paid another way in Medusa Admin is refunded there too: the till answers `nothing_to_refund`. When another part of the sale was paid, it refuses what doesn't fit the order's money (`money_drift` or `amount_mismatch`); while the failed payment is still open on the order, it refunds goods up to the part that was paid.
- **A refund at the till gives better advice when an order was paid later in Medusa Admin** and that payment is still there. For a sale without any payment of its own it now says "This order was paid in Medusa Admin after the sale. Refund it there." Before, it said there was nothing to refund. For a sale whose card payments all failed, also when they were cancelled after that, it now says "This sale's card payment failed. If the customer paid another way after that, refund it in Medusa Admin. If not, there is no money to give back." Before, it gave one of several refusals, for example `amount_mismatch`. A refund sent with its own total gets this answer, with the code `nothing_to_refund`. While the till is still asking for the price, a request for more units than are left keeps its own answer when the sale still has a payment of its own. So does a request on an order changed in Medusa Admin, except when a product was added there and paid. A sale with a card payment that is still being checked keeps its answer too (#2228, #2238, #2253).
- A till sale to which a product was added in Medusa Admin can be refunded at the till again once that product is fully paid: the products the till sold, up to the money the sale itself took. For the added product the store answers `order_state` with the reason `product_added_later` and "This product was added in Medusa Admin. Refund it there." Web orders, and orders with an exchange or a claim, keep the answers they had (#2227).
- **Behaviour change:** the till now refuses three kinds of refund that it made before, on a till sale that was changed in Medusa Admin. The first is a refund of a product added in Medusa Admin when something was already returned there: refund that product in Medusa Admin. The second is a refund of goods while added shipping or an added product isn't paid. The third is a refund of goods after a return was asked for in Medusa Admin, while a quantity (#2295) or a price (#2307) raised there still isn't paid. In the last two cases the store answers `order_state` with the reason `added_not_paid` and "Something added to this order in Medusa Admin isn't paid yet. Settle that in Medusa Admin first, then refund here." An open amount under half a cent doesn't count as owed, and neither does a credit of the order of at most 0.01 in its currency, as earlier refunds can leave it. So a debt of less than one and a half cents (with three decimals, 0.0105) can be missed. When a product came back in Medusa Admin without its money, the till then refunded another one, and something was added after it, the cents those refunds were rounded by no longer count as owed (#2311). The same goes for a raised price that is covered by what came back (#2336). The till can still refuse the goods of such a settled order when those cents add up to one and a half or more, when it gave an extra amount, or when the order has a discount, rounded cash, a credit, a return or refund that isn't finished, or a payment or refund made in Medusa Admin. It can also refuse them while a sold product costs something else than at the sale, when a product whose price was changed costs nothing now, came back both in Medusa Admin and at the till at different prices, or had a return cancelled. Refund them in Medusa Admin. When a sold product's quantity was also raised and not paid, or a card payment of the sale failed, the till can still refuse the goods after the addition is settled (`money_drift`): refund them in Medusa Admin. When the sale's own card money was never captured and something was returned in Medusa Admin, a refund of an added product, paid or not, is still paid from the sale (#2252).
- **Behaviour change:** after a failed card refund was undone (`refund-failed`), the till limits an extra amount (goodwill or an amount without goods) while something added in Medusa Admin isn't paid: at most the undone amount that isn't paid back yet, less what is still unpaid. Returned goods and the sale's own shipping are refunded as before. The store answers `order_state` with the reason `added_not_paid` and names the most the till can pay back until the addition is paid. If the customer doesn't have to pay for the addition, a manager can refund the rest in Medusa Admin, from the payment's own menu. The message names what the till can pay back now, what of the undone card refund is open beyond that, or both with the till's part first, and offers no refund in Medusa Admin once the money has been paid back (#2313). It counts only money given back after the card refund was undone. That refund also covers the addition, as far as the money still due to the customer goes; when more was added, the order keeps asking for the difference.
- The last units of a sale can be refunded at the till again after a product added in Medusa Admin was paid and then returned there, also when the sale has a cash rounding or an earlier goodwill refund. On such a sale a part refund can now differ by a few cents from before, because it is worked out like on a sale without an addition (#2252).
- **A coupon whose campaign has ended is refused with "This coupon has expired."** Before, it said "This coupon isn't active right now.", the same as a coupon that hasn't started. The code in the answer is still `not_active`.
- **The emailed receipt of an order with returned goods shows the sale again.** Its lines, tax and total covered only the units the customer kept, so a fully returned order read 0.00. The template data also has two new fields, `items[].returnedQuantity` and `order.refundedMinor`. **If your template works out a refund from the lower total, print `refundedMinor` instead; don't subtract it from the total** (#2161).
- When the first answer to a sale was lost and one of its card payments failed, before or after that, the answer to the resent sale now names the failed payment. Before, it said nothing, so the till counted the card money as taken. An answer that was already saved without it stays as it is (#2011).
- When the store stopped between Stripe taking a card payment and Medusa recording it, the order stayed unpaid or partly recorded in Medusa for good, and the till kept hearing `unknown`. The 15-minute check, and a sale the till sends again, now finish that record once Stripe says it received the full amount. The unfinished record must be older than 10 minutes. When the order already has its full amount without that payment, for example because somebody marked it as paid in Medusa Admin, nothing is recorded or captured: the log names the payment, and `tally-terminal-resolve <clientPaymentId> record|end <who>` settles it. Once a person was asked, no check records or captures that payment, whatever changes on the order; only `record` does. `tally-refunds apply-stripe` now refuses a Stripe refund of a card payment the order never got, and the refund check leaves such a payment out when Medusa has a capture for it and no refund. Without a capture in Medusa, a refund at Stripe stays on the check's list although nothing is wrong (README, "Card payments that need a person"). The `tally_terminal_payment` table gets one new column, so run the migrations. `payment.captured` can be emitted twice for such a payment (#2012).
- A till refund that is continued after an interruption also asks a manager when a fulfillment with units of its lines was cancelled in Medusa Admin since it began. Medusa puts those units back into stock itself, so the refund's own return added them a second time. It parks as `goods_returned` and names the fulfillment; `tally-ledger-resolve <commandId> return <fulfillmentId> other` says that all of the refund's units are part of another fulfillment that still stands. `end` no longer advises a return for goods that are already back in stock that way. A first attempt is not checked, as before (#1987).
- A parked refund now goes by the units that came back on a Medusa Admin return, not by the return's status. A return that was received and then asked for again, or deleted, is seen, and `tally-ledger-resolve <commandId> return <returnId> same` records it without adding its units to the stock a second time. Units received in several goes all count, so a return whose last unit came later no longer keeps the refund parked. Units received more than five minutes before the refund began don't count for it, unless a manager names a return that was finished by then. When enough units were already received on a return, the message says so and doesn't ask staff to receive them again.
- `tally-ledger-resolve <commandId> apply <medusaRefundId>` says "Recorded" only when it recorded the refund. When another command changed the parked refund at the same moment, it now says so and writes nothing. After `apply` or `adopt-stripe` records one payment of a split refund, the message stored with the parked refund is replaced: it names the refunds recorded so far and the payments still open, and says how to finish. Both commands print it. The reason code stays (#1971).
- A continued refund no longer pays too much when Medusa recorded an earlier refund on the payment but not on the order. The amount missing on the order is taken off before the plugin compares what Medusa still owes. A refund that is right can stop too, for example when the missing one was for goodwill: the message then gives the balance with and without the missing refunds, when each is right, how to work it out when neither is, and how to pay the customer (#1994).
- When the store's figures decide a register close (contract 3 and later), approval and the stored expected figures now use the sales and movements the closure lists. A sale finished as the register closed no longer raises the expected cash; if its cash was already in the drawer when it was counted, it shows as a surplus. A register opened again after it lost its data keeps what the store already had, and a closure of another session stored later doesn't count those sales and refunds a second time, unless both were stored at the same moment (#1993); the README names the limits. An older closure read again follows this rule and can show other figures than before. When two closures list the same sale, its payments that name no session count in the closure stored first. Sales, cash movements and payments a closure leaves out are named in the log. Expected figures already stored don't change.
- A cashier who resends a refund the store has begun now gets its recorded outcome, “needs a manager” or “still in progress” instead of “only a manager may refund”. A resend that overtakes the manager's first copy is refused for good: the store keeps the refusal, the first copy pays nothing when it arrives, and a manager makes the refund again (#1992). When a refund sent by the till loses its connection, it keeps its command and can be resumed immediately. An older copy that lost its claim can no longer start a refund, and one command can't get a second refund record.
- When the till receives a refund confirmation late, the refund comes off the drawer that pays it out. A refund no till reports at closing stays in the store’s refund list and comes off no drawer. During the update, a refund can come off two closes if an older till already counted it and an updated till reports it again.
- When a customer pays part now and the rest after the drawer closes, each payment counts in the drawer that took it. This includes money the till reports on a parked, discarded or refused sale. Older tills still count payments with the finished sale. A card payment whose capture failed and a sale cancelled in Medusa still count in the store’s figure. If the store refuses a sale only after the drawer closes, that close stays short.
- The till can safely start a new refund when the store confirms it has permanently refused the previous one (#1982).
- Before each payment of a continued refund, the plugin checks how much Medusa still owes for the returned goods. If an unpaid charge, a dearer exchange or a return fee leaves too little, it parks and shows the manager both amounts and how to settle or correct the order (#1988).
- A till refund that is continued after an interruption asks a manager first when its goods may already be back: after a return in Medusa Admin, another till refund of the same line, or an order edit that takes units off the refund's lines. It no longer asks once its own goods are received, in its own return or by `same`. It parks as `goods_returned` and moves no money or stock. Use `tally-ledger-resolve <commandId> return <returnId> same|other` to record whose units they are, check whether the customer was already paid, then continue. It also stops before paying when a store credit was given on the order after the refund began, or when its own return was finished in Medusa Admin with fewer units. Returns that hold only part of the refund's units, exchanges and claims are still settled in Medusa Admin (#1979).
- A refund that was started once now keeps its record when Medusa won't start its return, for example while an order edit is open. Before, the record was removed and the till's next retry counted as a first refund, without the check for money already given back. It now stays parked with Medusa's reason: confirm or cancel an open edit, cancel an open return, claim or exchange of the same goods (don't receive it), then run `resume` (#1974).
- A refund that had already started could tell you to refund it in Medusa Admin when the sale has a payment the plugin can't refund, which could pay the customer twice. `resume` no longer names an amount or tells you to pay. It says that the customer may already have the money, and asks you to compare the payment provider's records with the order's refunds in Medusa and work out what is still owed. If money may already have gone out, Medusa shows a refund the till didn't record, or the register session has closed, the refund is parked with that reason. The same goes for a refund of a web order paid through Stripe that stopped halfway, and for a refund that hadn't finished when its register session closed: both messages now ask you to check whether the customer was paid another way, and to work out what the customer is still owed before anyone pays. The till no longer says that no money was refunded when the session closed first, and no longer says that no money moved when a part is already paid. A till that sends such a refund again with a manager's login is no longer told that it was refused. `baseline` now offers `hand-made` only for a refund made for something else. If you see an old `payment_provider` park, run `resume` again before you refund anything in Admin (#1551).
- Before undoing a failed till card refund, `refund-failed` now checks Stripe's own record of which refund failed, and whether another recorded refund explains the missing money. It refuses when Stripe can't be read, and for 31 days when Stripe has no readable record of the till refund. The Stripe key needs read access to Events. After that it can undo the refund without the record, and lists the refund ids to check in the Stripe Dashboard (#1495).
- **The Guest filter in Orders** now lists only orders with no customer and no email, matching the offline till (#1917). Through plugin 0.9.0 it also listed orders with an email but no customer.
- **Order search** now finds a till sale by the shipping or billing recipient's name, company or phone. You can also search for an order number together with other words, such as `1042 watch`.
- **The order list's tax rows** (`GET /tally/v1/orders`): two tax rates with the same percentage and tax code are no longer both listed under the first rate's name. The row carries the tax code, or the percentage when there is no code.
- **"POS manager" could not change a price, a barcode or a stock count** on a store with Medusa RBAC on. The till reads the store's price lists before each of these edits, and the role lacked `price_list:read`. The `tally-pos-roles` script now adds it. **If you already created the role, run the script again after upgrading, then restart the backend:** `npx medusa exec ./node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-pos-roles.js`.
- **A till signed in with a POS role sold without tax** on a store that sets `MEDUSA_FF_RBAC_FILTER_FIELDS=true` as well as `MEDUSA_FF_RBAC=true` (#1951). Medusa then leaves out whatever a login may not read, without an error, and the POS roles could not read the tax rates. On prices without tax the customer paid too little, while Medusa's order had the tax in it. On prices that include tax the total was right, but the till and its receipts may have shown no tax. A manager's price, barcode and stock edits did not work, and the till did not see a customer's saved addresses. Both roles now read tax rates, prices, categories, options, tags, collections and customer addresses. None of these lets them change anything. **If you use this setting:**
  1. Upgrade the plugin and run the script again: `npx medusa exec ./node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-pos-roles.js`. For roles from 0.9.0 it reports `12 policies added` for "POS cashier" and `14 policies added` for "POS manager" (among them `order:read`, the three for editing a customer and, for the manager, `product:update`, all described under "Added"), and `0 policies added` when you run it once more.
  2. Restart the backend.
  3. Reload the till and ring up one taxed product: the cart must show its tax.
  4. If your prices are without tax, look in Medusa Admin for earlier till orders that were paid less than their total.

  If your tills sign in with a role of your own, give those people the "POS cashier" or "POS manager" role as well. Stores with the setting off, Medusa's default, were not affected.

### Security

- **A login with the "POS cashier" or "POS manager" role now changes products and deletes records in Medusa's admin API only as far as the role's permissions say.** A manager can change a product's name, status and categories and update its variants. Changing other product fields or image links, sending a batch of products, and importing products require another role on the same login that grants `product:update`. A cashier changes no product. Neither deletes stock items, price lists or tax rates. Another role on the same login that grants more still counts, and no other role changes. The till itself needs nothing beyond this. Upgrade and restart the backend. If you created the POS roles earlier, run the `tally-pos-roles` script again as described under "Fixed". The plugin knows the two roles by the mark the script gives them, or by their original names, and a role that gets permissions from one of them has the same limits on what it may edit; see "Upgrading from 0.9.0".

## 0.9.0 — 2026-12-21

**Upgrade if your operators use `tally-ledger-resolve … resume` or `move` on parked till refunds.** In 0.8.0 and earlier, those commands and the till's retry of an interrupted refund could pay a customer who had already been paid back another way while the refund was parked (#1501). See "Fixed" below.

### Upgrading from 0.8.0

From an earlier version, read the upgrade steps of the versions in between first.

In this order:
1. Run `npm install @medusapos/medusa-plugin@0.9.0`.
2. Restart the backend.

There is no migration since 0.8.0: `npx medusa db:migrate` finds nothing new from the plugin. This release has:
- no new plugin tables or columns, and no change to Medusa's tables;
- no new or changed options;
- no peer dependency change (Medusa 2.21.0);
- nothing new needed on the Stripe key.

The plugin contract goes from 30 to 33 (31 `editOrders`, 32 `editVariants`, 33 coupon search and paging).

The MedusaPOS app still works with 0.8.0. It asks for each newer answer only when `/info` reports the contract that has it. With an older plugin:
- the Coupons area lists the first 100 coupons and searches only those, as before;
- nothing else changes: no released app reads `editOrders` or `editVariants` yet.

To go back, install 0.8.0 and restart. `tally-refunds unbaseline` keeps each removed entry on the order under `tally_refund_baselines_removed`. 0.8.0 ignores that key, and an entry removed there stays removed. The fixes below are gone after a downgrade. On 0.8.0, don't run `resume` or `move` on a parked till refund whose customer may have been paid back another way: upgrade again first.

### Added

- **`GET /tally/v1/promotions`** accepts `q`, `offset` and `limit` to search by code or campaign name and page past the first 100 coupons (plugin contract 33).
- **`GET /tally/v1/permissions`** now reports whether Medusa lets this login update product variants in `permissions.editVariants` (plugin contract 32).
- **`GET /tally/v1/permissions`** now reports whether Medusa lets this login read and update orders in `permissions.editOrders` (plugin contract 31).
- **`tally-refunds unbaseline <commandId> <medusaRefundId> <who> <reason words...>`** removes one wrong entry from an order's refund baselines (#1497). Use it when a parked till refund's own money was recorded as a refund made outside the till, so that `apply` refuses it. It sends no money, keeps a copy of the removed entry with your name and reason, and prints the `apply` command to run next. If you followed "Check after upgrading" in 0.8.0 and left a refund parked because no command could remove its entry, this is that command. See "Removing a wrong baseline" in the README.

### Fixed

- **A refund run that was interrupted** (a restart or a lost connection while it ran) stayed `in_progress` until the till retried it, and `tally-ledger-resolve <commandId> resume` refused it as "not needs_admin" (#1518). Plain `resume` now finishes it after the repayment check; `tally-refunds list` shows it under "interrupted refunds"; every other action on it refuses with "run resume first" and writes nothing.
- **`tally-ledger-resolve <commandId> resume` and `move`, and the till's retry of an interrupted refund,** could pay a customer who had been paid back another way while the refund was parked (#1501). They now make the check that `resume money-not-sent` makes. If a refund made since in Medusa Admin, in the Stripe Dashboard or at the till may have been the repayment, or Stripe can't be read, the goods are received, nothing is paid and the refund parks at step `refund` with a message that names what it found. A refund you recorded with `baseline … hand-made` and then resumed used to be paid on top; it now parks. See "Paying a parked refund again" in the README.
- **`resume money-not-sent`** made no such check on an order with no till card payment. Now it does, and it refuses without writing anything.
- **`tally-refunds unbaseline`** asked for a manual correction when the returned goods hadn't been received. Run `resume` first instead: it receives the goods without paying.

## 0.8.0 — 2026-12-20

**Upgrade if you run 0.4.0 to 0.7.0.** In those versions an operator command, `tally-ledger-resolve <commandId> resume money-not-sent`, could pay a customer twice. It takes two commands run by hand, or a repayment made in Stripe, in Medusa Admin or at the till and then that command, so a till on its own can't cause it. See "Fixed" and "Check after upgrading" below.

### Upgrading from 0.7.0

From 0.4.0, 0.5.0 or 0.6.0, read the upgrade steps of the versions in between first. From 0.4.0 or 0.5.0 you also need `npx medusa db:migrate` after the install, for the index 0.6.0 adds.

In this order:
1. Run `npm install @medusapos/medusa-plugin@0.8.0`.
2. Restart the backend.
3. If the till uses a restricted Stripe key, give it read access to Events. `adopt-stripe` needs it, and so does `apply-stripe` when a parked till refund is on the same payment. Without it they refuse.
4. If anyone ever ran `apply-stripe` or `resume money-not-sent` on 0.4.0 to 0.7.0, follow "Check after upgrading" below.

There is no migration since 0.7.0: `npx medusa db:migrate` finds nothing new from the plugin. This release has:
- no new plugin tables or columns, and no change to Medusa's tables;
- no new or changed options;
- no peer dependency change (Medusa 2.21.0);
- no change to the plugin contract (30), so the MedusaPOS app needs no update.

To go back, install 0.7.0 and restart. Refunds recorded with `adopt-stripe` stay valid, but 0.7.0 shows the cashier's reason on them together with the line saying who recorded it. The four fixes below are gone after a downgrade. On 0.7.0, don't run `resume money-not-sent`, `apply`, `apply-stripe` or `refund-failed` on an order that has a parked till refund or a refund recorded from Stripe: upgrade again first.

### Added

- **`tally-ledger-resolve <commandId> adopt-stripe <stripeRefundId> <your name>`** records in Medusa the card refund of a parked till refund that Stripe paid and Medusa lost. It sends no money. If the refund also has a cash part, it stays parked: run `tally-ledger-resolve <commandId> resume` before the register session closes, to pay the cash. It needs a Stripe key with read access to Events and works for 30 days after the refund. See "Recording a till refund that Medusa lost" in the README (#1109).

### Fixed

Four operator commands could record, undo or pay the wrong refund. Each now refuses and writes nothing:
- **`tally-refunds apply-stripe`** refuses while a till refund of the same amount on the same payment is parked or running with its money unrecorded. The Stripe refund may be that refund's own money, which would then be held twice against what is left to refund (#1109). The one exception is a Dashboard refund that Stripe proves isn't Medusa's, beside the till's own lost refund, created within 60 seconds before or 5 minutes after the till started it: record it first, then run `adopt-stripe`.
- **`tally-ledger-resolve <commandId> apply`** refuses a Medusa refund that is already baselined, because it already counts as a refund made outside the till (#632).
- **`tally-refunds refund-failed`** refuses a refund that `apply-stripe` or `adopt-stripe` recorded from Stripe while Stripe doesn't show that exact refund as failed or canceled. Its other checks still apply.
- **`tally-ledger-resolve <commandId> resume money-not-sent`** refuses when the customer may already have the money, on an order with a till card payment (#1497). In 0.4.0 to 0.7.0 it could pay a customer twice: when a refund had failed at Stripe or was parked, and the customer was then paid back another way (in the Stripe Dashboard and recorded with `apply-stripe`, in Medusa Admin, or as an amount at the till), it sent the parked refund as well, to the card or in cash. This only happened when someone ran the command by hand. Three things to know about the new check:
  - It only sees repayments recorded in Medusa, in Stripe or as a till refund that isn't a plain return of goods. On every order, first make sure the customer wasn't paid back some other way: cash from the drawer with nothing rung up, a bank transfer, a voucher, or a till refund rung up as a return of goods that didn't come back. On an order with no till card payment it looks for no repayment at all, as before, so check the order's other refunds yourself too.
  - It reads every till card payment on the order in Stripe, and refuses if one can't be read or doesn't match Medusa. If the register session has closed, `move` no longer pays such a refund: it parks again, and you run `resume money-not-sent` once more. An order with no till card payment is still paid by `move`.
  - It refuses some refunds that are still owed. "Paying a parked refund again" in the README says which, and what to do then.

### Check after upgrading

Do this if anyone ran `apply-stripe` or `resume money-not-sent` on 0.4.0 to 0.7.0. It finds customers who may have been paid twice, and parked refunds to leave alone. `tally-refunds list` doesn't print the times you need, so use a database client, and compare all times in UTC. Until the check is done, don't run `resume`, `resume money-not-sent` or `move` for any parked refund, and don't pay one in Medusa Admin.

**A. Refunds that `resume money-not-sent` paid**

1. In `tally_refund`, find the rows, whatever their status, where money was sent well after the refund was made: an item in `medusa_refunds` with a `refundId` and a `startedAt` more than a few minutes after the row's `created_at`. A plain `resume` leaves the same trace, so not every row you find was paid this way.
2. For each one, look for another refund that gave money on the same order before that `startedAt`, and after the row's `created_at` less one minute. If a card refund on the order had already failed at Stripe by then, look from that failure instead. It can be:
   - a refund made in Medusa Admin;
   - a refund made in the Stripe Dashboard and recorded with `apply-stripe`;
   - a till refund that gave money without taking goods back, or that also refunded shipping or an extra amount;
   - money given with no refund of its own to find: cash from the drawer with nothing rung up, a bank transfer, a voucher, or a till refund rung up as a return of goods that didn't come back. Only the store's own records show these.
3. If that other refund was meant to pay the customer back for this one, the customer was paid twice. No command takes it back.

**B. Refunds that `apply-stripe` recorded**

On those versions `apply-stripe` could record a till refund's own money as if it were a separate Dashboard refund.

1. Find the orders whose `metadata.tally_refund_baselines` has an entry with a `stripeRefundId`. Those are the refunds `apply-stripe` recorded.
2. For each entry, look up its `refundId` in Medusa's `refund` table to get the `payment_id`. Then look in `tally_refund` for a refund on the same order, with a `created_at` before the entry's `at`, for the same money: an item in its `medusa_refunds` with that `paymentId` and a `totalMinor` equal to the entry's `amountMinor`, or, if `medusa_refunds` is empty, a `total_minor` equal to it. Don't rule a refund out by its `startedAt` or `money_started_at`, because `resume money-not-sent` replaced them with the time it paid. If there is no such refund, the entry is fine.
3. Decide whose money the Stripe refund is. Open the entry's `stripeRefundId` in the Stripe Dashboard and find its `refund.created` event. Stripe keeps events for 30 days.
   - The event's idempotency key starts with `ref_`: Medusa made it, so it is the till refund's own money.
   - It has no key, or another one: it is a separate Dashboard refund.
   - The event is gone: if the Stripe refund was created between 60 seconds before and 5 minutes after the till refund's money step started, treat it as the till refund's own money. If `startedAt` is missing or later than the entry's `at`, the original start is lost, so compare with the row's `created_at` and allow a few minutes more. If the times don't settle it, pay nothing until the store's own records do.
4. Then, by the till refund's status:
   - **`applied`, with the entry's `refundId` in its `medusa_refunds`:** `apply` settled it with that same refund, so the customer was paid once. Leave it.
   - **`applied` any other way, and the Stripe refund is its own money:** the customer was probably paid twice. Check the payment in Stripe for a second refund of that amount, and the till for one in cash. No command takes it back.
   - **`applied`, and it is a separate Dashboard refund:** list A covers it. If that Dashboard refund wasn't a repayment of this one, there is nothing to do.
   - **Parked (`needs_admin`), and the Stripe refund is its own money:** the customer has the money, so don't pay it again. `apply` and `resume money-not-sent` both refuse this refund, and no command removes the entry yet (#1497), so it needs a manual correction. While no refund is running on that order, remove just that entry from `tally_refund_baselines` in the order's `metadata`. Then run `tally-ledger-resolve <commandId> apply <refundId>` with the `refundId` the entry had.
   - **Parked, and it is a separate Dashboard refund:** leave the entry in place, because removing it would count that refund as the till's. `resume money-not-sent` will almost always refuse, because the Dashboard refund was recorded after the till refund was made. If the till refund is still owed in full, refund each unpaid part in Medusa Admin, on its own payment and for exactly that part's `totalMinor`, and use `apply` with each new refund. If only part of it is owed, or nothing, see "Paying a parked refund again" in the README.

**C. Refunds still parked after `resume money-not-sent`**

On those versions the command forgot that the money step had started before it tried to pay. If it then parked the refund again (for example because the register session had closed, or the order was busy), 0.8.0 can't tell that refund from one that never started: `resume` and `move` pay it without looking for a repayment.

1. In `tally_refund`, find the `needs_admin` rows with an item in `medusa_refunds` that has neither a `refundId` nor a `startedAt` or, if `medusa_refunds` is empty, with no `money_started_at`. Some never started at all; check them the same way.
2. For each one, look for another refund or repayment on the order as in list A, step 2, up to now.
3. If there is none, `resume` or `move` may pay it. If there is one, run neither: work out what the customer is still owed and follow "After that refusal" under "Paying a parked refund again" in the README.

## 0.7.0 — 2026-12-19

### Upgrading from 0.6.0

In this order:
1. Run `npm install @medusapos/medusa-plugin@0.7.0`.
2. Restart the backend.

There is no migration this time: `npx medusa db:migrate` finds nothing new from the plugin. This release has:
- no new plugin tables or columns, and no change to Medusa's tables;
- no new or changed options;
- no peer dependency change (Medusa 2.21.0);
- nothing new needed on the Stripe key.

To go back, install 0.6.0 and restart. 0.7.0 stores nothing new: cashiers are read from the `tally_cashier_ref` the till already writes on each order. So a downgrade leaves nothing behind, and searches simply go back to 0.6.0's matching.

The MedusaPOS app still works with 0.6.0. It sends an eight-digit receipt search to the plugin only when `/info` reports plugin contract 29 or later; with an older plugin it searches as before.

### What's in it

- **Orders search (plugin contract 29, #1477).** `GET /tally/v1/orders?search=` now finds a sale the way a cashier asks for it:
  - The plugin finds orders where each of the first ten words matches somewhere on the order, in any order. A word can match the order's email, the customer's name, company or email, a billing or shipping name, company or phone, or a line's title, product title or SKU. A word of eight or more characters also matches the receipt reference (the end of the till's client order id, the eight characters printed on the receipt); a shorter part of a reference does not match it.
  - Every search except `#n` also includes the orders Medusa's own search (`q`) finds, so it is never narrower than Medusa Admin's. Those orders need not match every word. An all-digit search also matches the order number.
  - `#` followed by digits finds that order number exactly, and nothing else.
  - Each part of a search (the word match, Medusa's `q`, the order number) reads at most the 5,000 newest matching orders.
  - The matching uses `ilike` with no new index. How long it takes on a store with tens of thousands of orders is not measured yet (#1483).
- **Orders by cashier (plugin contract 30, #1480).** Each `GET /tally/v1/orders` row carries `cashierId`: the id of the Medusa user whose email matches the order's `tally_cashier_ref`, ignoring case. The route also accepts a `cashierId` filter.
  - An order has no cashier when its `tally_cashier_ref` matches no Medusa user, only a deleted user, or more than one user that is not deleted.
  - Filtering by an unknown or deleted user, or by one whose email (ignoring case) another user that is not deleted also has, returns no orders.
  - The filter reads at most the 5,000 newest orders by that cashier.
- **Web order refunds (#1484).** When a refund would leave Medusa recording store credit, the refusal now tells the cashier to refund shipping or an extra amount in Medusa Admin. The code `order_state` and reason `credit_line` are unchanged.

## 0.6.0 — 2026-12-19

### Upgrading from 0.5.0

In this order:
1. Run `npm install @medusapos/medusa-plugin@0.6.0`.
2. Run `npx medusa db:migrate`. Medusa's own migrations run first, then the plugin's one new migration script, `refund-checks-orders-index` (#1438). It adds one partial index to Medusa's `order` table. While the index builds, writes to `order` wait, so on a large store run it in a quiet hour.
3. Restart the backend.

This release has:
- no new plugin tables or columns;
- no new or changed options;
- no peer dependency change (Medusa 2.21.0);
- nothing new needed on the Stripe key.

To go back, install 0.5.0 and restart. The index can stay: only Postgres's query planner reads it. To remove it, see the first entry below. Refunds made under 0.6.0 stay valid under 0.5.0. After a downgrade, 0.5.0 prices part refunds at each unit's share again. On the refund that returns an order's last unit it refunds what is left of the line money, but refuses with `money_drift` when that differs from the units' shares by more than one minor unit per line (0.6.0 allows one more), so such an order needs Medusa Admin.

The MedusaPOS app still works with 0.5.0. It uses the store's refund quote only when `/info` reports plugin contract 28 or later, and the plugin's sale channel only when `/info` carries `saleChannel`.

### What's in it

- **The store prices till refunds (plugin contract 28, #1459).**
  - The new route `POST /tally/v1/orders/{id}/refund-quote` answers what the store would refund for a selection: each line's net and tax, the cash rounding and the total. It uses the same pricing the refund command uses.
  - The route is read-only. It takes no lock, writes nothing and does not record a command, and the refund itself is priced again when it is sent. Only a manager may ask; anyone else gets `forbidden`.
  - From contract 28 the MedusaPOS app shows the store's figures in its refund form and sends them (refunds to a web order's own payment are still priced by the app). If the store's figure changes before the refund is sent, the till asks the cashier to check the new figure and confirm again.
  - With an older plugin the app keeps pricing refunds itself.
- **A faster refund-checks read (#1438).** The migration script `refund-checks-orders-index` adds the partial index `IDX_order_tally_refund_mismatches` on Medusa's `order` table, so `GET /tally/v1/refund-checks` reads only the orders the refund sweep has noted instead of scanning every order.
  - It is the plugin's first change to one of Medusa's own tables.
  - It runs once, after Medusa's own migrations.
  - While the index builds, writes to `order` wait. On a large store, run the migration in a quiet hour.
  - To undo it, run `drop index if exists "IDX_order_tally_refund_mismatches";` in the store's database. Nothing reads the index except the query planner.
- **Part returns (plugin contract 27, #1407).** A part return may now refund a little less than its units' share of what the order paid (less than two minor units on an order of several lines); the difference is made up on the refund that returns the last unit.
  This way Medusa does not record store credit smaller than one minor unit. Units worth less than one minor unit plus the order's rounding drift (up to half a minor per line, shipping and fee item) are the exception: each refund of them is at least one minor unit until the order's line money is used up, and after that they come back as a stock-only return.
  A part refund is now refused (`money_drift`) when the difference between the payment after shipping and fees and the line total exceeds the rounding allowance of one minor unit per line, plus one, plus half a minor per shipping and fee item.
  A till older than contract 27 that sends the old per-unit figure gets `amount_mismatch` with the server's figure and refunds again at that figure.
  Each `GET /tally/v1/orders` line now carries `grossMajor`, the line's unrounded gross, when the store has it.
- **`refund-failed` and till credit lines (#1461).** The command no longer refuses an order because of a credit line one of its own till refunds left (Medusa books the part of a refund above what the order owed, such as refunded shipping, as a credit line). It traces each line to a refund recorded by the till, keeps the line and undoes the refund. Any other credit line still refuses.
- **/info advertises the sale channel (#1345).** `saleChannel: { id, stockLocationId? }` tells the till which sales channel and stock location the plugin sells from; apps use it in place of the store's default channel.

## 0.5.0 — 2026-12-18

### Upgrading from 0.4.0

Run `npm install @medusapos/medusa-plugin@0.5.0`, then restart the backend. This release has:
- no migrations;
- no new or changed options;
- no peer dependency change (Medusa 2.21.0);
- nothing new needed on the Stripe key.

To go back, install 0.4.0 and restart. There is nothing in the database to undo. One thing reads differently afterwards. From 0.5.0 on, the refund sweep also notes in an order's `tally_refund_mismatches` when a flagged card payment agrees with Stripe again, as a `kind: "match"` entry. `tally-refunds list` in 0.4.0 shows those entries, and every earlier entry for a payment, under "refund mismatches". Check each row's kind before you act on it.

The MedusaPOS app still works with 0.4.0. The till shows card refunds to check only when `/info` reports plugin contract 26.

### What's in it

- **Card refunds to check, on the till (plugin contract 26, #1387).**
  - The refund sweep may find that Stripe refunded more or less than the store recorded for a card payment. When that payment was taken on the till's sales channel, the MedusaPOS app lists the order under "Card refunds to check" on its Orders screen and counts it in the Orders badge.
  - Each row shows the order number, both figures, when the sweep checked, and that a manager must settle it with the store's refund tools. Tapping a row opens the order. The till changes nothing and shows no customer details.
  - A check leaves the list once Medusa's refunded total matches Stripe's again.
  - The app reads the new route `GET /tally/v1/refund-checks`. The route is read-only, scoped to the till's sales channel, and never calls Stripe. The sweep still runs every 15 minutes; the app reads every 5 minutes.
- **The refund sweep notes when a payment settles (#1387).** When a payment it had flagged matches Stripe again, it adds a `kind: "match"` entry to the order's `tally_refund_mismatches`. If the payment goes wrong again later, it flags it again.
- **`tally-refunds list` shows only what is still wrong (#1439).** A payment appears under "refund mismatches" only while its latest sweep entry is a mismatch, and only with that latest entry. Payments that have since settled no longer appear.
- **`tally-refunds list` and credit lines with two transactions (#1434).** For a pending credit line whose refund has more than one live order transaction, `tally-refunds list` used to say to rerun `apply-stripe`, but that rerun is always refused. It now says the line needs a manual correction.
- **Orders search finds products (#1429).** Searching the till's Orders also finds an order by a line item's title, its product title or its variant SKU.
- **No Refund on an order nothing was paid for (#1430).** The till no longer offers Refund on a store order with nothing captured, such as a pending web order. `GET /tally/v1/orders` marks an order `needsPayment: true` when its total is above 0 and no live payment has a capture; captured sales keep their shape. No contract change.

## 0.4.0 — 2026-12-18

### Upgrading from 0.3.0

**Back up the store's Postgres database before you upgrade.** Take a full `pg_dump`. This upgrade can only be undone by restoring that backup.

The upgrade adds six migrations. Run them with `npx medusa db:migrate` after `npm install @medusapos/medusa-plugin@0.4.0`, then restart the backend.

They create and change only the plugin's own `tally_*` tables. Medusa's own tables are untouched; one migration reads Medusa's `refund` table to fill a new column.

- **Card payments on a Stripe reader**
  - `Migration20261210090000` creates `tally_terminal_payment`, one row per card leg a till sends to a reader.
  - `Migration20261210120000` indexes it by PaymentIntent.
  - `Migration20261217090000` adds the nullable `closed_at` column: set when `terminal/find` saw no PaymentIntent for a leg, which closes that leg for good (#1423). Its `down` drops the column.
- **Refunds**
  - `Migration20261210140000` adds `medusa_refunds` to `tally_refund` (the Medusa refunds behind each till refund) and fills it for existing till refunds from Medusa's `refund` table.
  - `Migration20261216120000` adds the nullable `stripe_mismatch_at` column to `tally_refund`.
- **Registers**
  - `Migration20261214120000` adds the nullable `count_note` column to `tally_register_closure`.

Each migration has a `down`. Rolling back `Migration20261210090000` drops `tally_terminal_payment` with its rows, and with them the plugin's record of every card hold a till started. Once tills have taken card payments on 0.4.0, go back to 0.3.0 only by restoring the backup, and only after every card hold has been captured or cancelled in Stripe.

No peer dependency changed (Medusa 2.21.0). No option is required. New, optional:

- **Card readers (Stripe Terminal).** Register Medusa's Stripe provider a second time for the till: `{ resolve: '@medusajs/medusa/payment-stripe', id: 'terminal', options: { apiKey, capture: false } }` in the payment module's providers. Then add the plugin option `terminal: { providerId: 'pp_stripe_terminal', locationId: 'tml_…' }` with optional `readerIds`, `defaultReaderId` and `lockToDefault`; the Medusa Admin Store settings page can override the reader choices. Without the option, `/info` carries no `terminal`, so the till takes no card on a reader, and the terminal routes answer `store_configuration`.
- **Stripe key.** A restricted key needs Terminal, PaymentIntents and Refunds set to Write. The refund checks also read `GET /v1/refunds`.

The MedusaPOS app still works with 0.3.0: each feature below turns on only when `/info` reports the contract it needs. Card payments on a reader need contract 21. The till's lookup of a card leg after a restart needs contract 25.

### What's in it

- **Plugin contract 25** (`/info` `pluginContract`; each step is listed in `src/api/tally/v1/versions.ts`):
  - 21: card legs paid on a Stripe reader on `order.create`, and `terminal` on `/info` (ADR 0027).
  - 22: `order.refund` to a card leg's own Stripe payment, card first; cash refunds capped at the cash part.
  - 23: `modifiedAfter` on `GET /tally/v1/orders`.
  - 24: `countNote` on closure reads (register version 5).
  - 25: `GET /tally/v1/terminal/find` and `amountMinor` on authorized terminal answers.
- **Card payments on a Stripe reader (ADR 0027).**
  - The till sends a leg to the reader through `terminal/collect`, follows it with `terminal/status`, and can stop it with `terminal/cancel`; `terminal/readers` lists the readers it may use.
  - `order.create` captures the card legs of the sale it records.
  - A webhook guard keeps Medusa's Stripe webhook from acting on the till's PaymentIntents.
  - Every 15 minutes a sweep finishes a capture that `order.create` left open, releases a leg still pending after 15 minutes (a till that died or gave up), and cancels a hold whose order has not arrived after 36 hours, 12 hours before Stripe's own authorization expiry.
- **Behaviour change** (since 0.3.0): a till refund of a web order on the till's own sales channel, paid by Medusa's manual payment, is now refused `order_state` `credit_line` when its amount beyond its items (shipping, an adjustment, or no items at all) is more than the order owes. Plugin 0.3.0 let it through, and Medusa recorded the excess as store credit. A refund up to what the order owes still goes through. Refund any excess in Medusa Admin.
- Configure allowed card readers, the default reader and the checkout lock on the Medusa Admin Store settings page.
- Register version 5 (plugin contract 24): a closure can carry the cashier's count note, stored in the new nullable `count_note` column on `tally_register_closure` (migration `Migration20261214120000`) and returned as `countNote` on closure reads.
- Plugin contract 25 adds `GET /tally/v1/terminal/find?clientPaymentId`: for a card leg the till knows only by its client payment id, it answers like `terminal/status`, or `unknown_payment` if the store never started a PaymentIntent for that leg. Authorized terminal answers now carry `amountMinor`, the amount Stripe can capture.
- When `terminal/find` sees no PaymentIntent for a leg, it closes the leg (new nullable `closed_at` column on `tally_terminal_payment`, migration `Migration20261217090000`). A later collect for that clientPaymentId answers `payment_cancelled` without calling Stripe. A PaymentIntent created by an in-flight collect after the close is cancelled before it reaches a reader (#1423).
- Card refund checks against Stripe (#1108):
  - **Sweep.** Every 15 minutes the sweep compares Stripe's refunded total with Medusa's for each till card payment that had a refund in the last 30 days. When they differ, it flags the refunds and leaves a note; `tally-refunds list` shows them under "refund mismatches". It changes no session or closure figure. Payments are capped per sweep.
  - **Resuming a card refund.** It now reads Stripe first. If Stripe can't be read, or doesn't agree, the refund stays parked and pays nothing.
  - **Undoing a failed card refund.** `tally-refunds refund-failed <commandId>` undoes a refund that failed at Stripe by removing the refund and its order transaction.
    If the order has a live credit line or the command cannot find exactly one live transaction of the refund's amount, it writes nothing; the README's "Undoing a card refund that Stripe failed" names the manual correction (#1396).
  - **Recording a Stripe Dashboard refund.** `tally-refunds apply-stripe <stripeRefundId>` records a succeeded refund made only in the Stripe Dashboard as a Medusa refund, when the order already owes the customer that amount. When the refund is more than the order owes, it adds the credit line Medusa's own refund would add, through Medusa's credit-line workflow, on a fully paid order only; if that step fails it says `applied; credit line pending, run again`, and a rerun adds exactly one line. It writes nothing to Stripe.
  - **Migration.** `Migration20261216120000` adds the nullable `stripe_mismatch_at` column to `tally_refund`. Run `npx medusa db:migrate`.
  - **Stripe key.** The plugin now makes new read-only Stripe calls, `GET /v1/refunds` and `GET /v1/refunds/<id>`. A restricted Stripe key needs the Refunds read permission.
  - **Medusa upgrades.** `apply-stripe` runs Medusa's credit-line workflow by its id, `create-order-refund-credit-lines`, which `@medusajs/core-flows` registers but does not export. A unit test fails if a Medusa upgrade renames or drops it; check it before moving the plugin past Medusa 2.21.
- Till refunds of orders the till did not create (#1108 1C): the till now refunds a web order paid by Medusa's manual payment or by Stripe, including an order from another sales channel, restocking at the till's stock location. A refund that would leave the order owing store credit is refused. A Stripe refund of such an order that cannot be confirmed stays parked and cannot use `resume money-not-sent`. `refund-failed` undoes such a refund that Stripe failed. The refund sweep also checks these Stripe refunds.
- **Coupons.**
  - Order-level coupons and Buy X Get Y coupons now work at the till.
  - Buy X Get Y follows Medusa: the dearest eligible unit after the "buy" units is the free one, and refunds are as sold (`docs/release-checklist.md`, "Known behaviour").
  - A campaign budget is checked against the sum of the sale's coupon actions.
  - A second code for a coupon already on the sale is refused.
  - A coupon's line amounts add up to its rounded total (#1282, #1286, #1292).
- **Known limits, tracked:**
  - A card refund that fails at Stripe, or that Stripe shows but Medusa does not, has no till surface yet; resolve it with the `tally-refunds` commands (#1387, #1109). **Must be done before the first real merchant install (#1387).**
  - `refund-failed` cannot undo a failed amount-only card refund on a fully paid order (#1396).
  - Item refunds that round up can leave a sub-cent credit line on the Medusa order (#1407).
  - After a cold start, the till offers a manual card take while offline with card readers on (#1144).
  - The plugin option `locationId` can make the till's stock location differ from the sale's (#1345).
  - Coupon edge cases: a per-customer budget is summed at write but checked per code (#1305), and a zero-rounded coupon can drift one minor unit (#1307).
  - Buy X Get Y coupons are not yet listed in the till's picker or Coupons table (#1294).
  - Still open from 0.3.0: #762, #810, #697, #256, #1087, #1088.

## 0.3.0 — 2026-12-09

### Upgrading from 0.2.4

**Back up the store's Postgres database before you upgrade.** Take a full `pg_dump`. This upgrade can only be undone by restoring that backup.

The upgrade adds eight migrations. Run them with `npx medusa db:migrate` after `npm install @medusapos/medusa-plugin@0.3.0`, then restart the backend.

They create and change only the plugin's own `tally_*` tables. Medusa's own tables are untouched.

- **Registers**
  - `tally_register_approval`: manager approvals for a cash variance at closure. Closures gain `approval_id`.
  - `till_period_refunds_total_minor` on `tally_register_closure`.
  - `tally_register_closure_correction`: recounts, appended to a closure and never overwriting it.
- **Refunds**
  - `tally_refund`: every till refund and its progress.
  - Its `money_started_at` and `cash_rounding_minor` columns.
- **Customer display**
  - The pairing and session tables: `tally_display`, `tally_display_code`, `tally_display_device`, `tally_display_pending`, `tally_display_signal`, `tally_display_snapshot`, `tally_display_adoption`, `tally_display_claim_failure`.
  - `token_expires_at` on `tally_display`.
  - `tally_display_retired_token`.

Each migration has a `down`, but rolling back drops these tables with their rows: till refunds, closure approvals and recounts, display pairings. Once tills have used 0.3.0, go back to 0.2.4 only by restoring the backup.

No peer dependency changed (Medusa 2.21.0). No option is required. New, optional:

- `approvalThresholdMinor` (default 500) and `minRegisterContract` (both below).
- `customerDisplay.iceServers` (README, "Customer display").
- Region metadata `tally_cash_rounding_increment` (README, "Command endpoint").

The MedusaPOS app checks `pluginContract` on `/info`. An app build that needs contract 20 will not work against 0.2.4.

### What's in it

- **Plugin contract 20** (`/info` `pluginContract`; each step is listed in `src/api/tally/v1/versions.ts`):
  - `GET /tally/v1/orders` with filters, refunds, as-sold line figures and cash rounding.
  - Till refunds (`order.refund` versions 1 and 2), including a same-channel web order refunded to its own payment.
  - Coupons: `GET /tally/v1/promotions`.
  - Staff permissions: `GET /tally/v1/permissions`.
  - Device-clear approvals.
  - Closure detail and appended recounts.
  - Expected count and variance on judged closures.
  - Stock counts: `GET`/`POST /tally/v1/stock-levels`.
  - The customer display's pairing and advertisement routes.
- **`order.create` versions 1–12:**
  - per-line coupon shares;
  - cash rounding;
  - payment method ids;
  - informational customer addresses;
  - order meta, customer tax IDs and edited SKUs;
  - fees and shipping with their own `amountIncludesTax`.
- **Register commands versions 1–4:** take-over, closure approval, opening float.
- **Fixed:** a till refund cannot count units that Medusa has not shipped or has not yet recorded as returned (#1084, #1086).
- **Known limits, tracked:**
  - Cash-rounding increment drift is refused (#762).
  - Inclusive coupon-base limits are refused until TallyUI#1605 (#810).
  - Display pairing behind two proxies (#697).
  - The refusal of an approval for an MFA account is untested (#256).
  - Web-order refunds with two live payments are refused late (#1087).
  - A refused web-order refund can still write baseline metadata (#1088).
- **Added:** `GET /tally/v1/info` reports the installed plugin's package version as `pluginVersion`, or `null` if unavailable.
- **Fixed:** the store's automatic promotions no longer apply to POS orders: the order keeps the till's figures, including on the resume path after a crash (#290). Admin draft orders still get them. A dropped automatic promotion leaves no order–promotion link and no campaign budget usage.
- Orders already stored with an automatic promotion, below what the till charged, are left alone: correcting them is the store owner's call. The README's "Automatic promotions and POS orders stored before the fix" shows how to find them (#295).
- **Added:** `POST /tally/v1/register-approvals` with `{ sessionId, variance, email, password }`: a manager signs in at the till and gets a single-use proof valid for 15 minutes, bound to that session and variance. Under RBAC the manager needs `tally_pos:approve_variance` (0.2.3). Failed attempts are limited per requesting user and per manager email (429 `approval_rate_limited`). An account that needs MFA is refused `approval_mfa_unsupported`.
- **Added:** register contract 3. `register.closure.submit` accepts an optional `approval`; a cash variance over the threshold without one is refused `register_approval_required`, and a proof that is unknown, used, expired, or for another session or variance is refused `register_approval_invalid`. The closure answer carries `approvalVerified` at contract 3 only. Contracts 1 and 2 are unchanged.
- **Added:** plugin options `approvalThresholdMinor` (default 500) and `minRegisterContract` (unset accepts 1, 2 and 3); `/info` reports `registerApproval.thresholdMinor`.

## 0.2.4 — 2026-10-08

- **Added:** an Install section in the README: install from npm, register the plugin, migrate.
- **Changed:** releases are published from GitHub Actions with npm provenance (trusted publishing). No code changes.

## 0.2.3 — 2026-10-07

- **Added:** POS access for Medusa RBAC (ADR 0023, part 1, medusapos/app#253). The `tally_pos:use` and `tally_pos:approve_variance` policies; with RBAC on, every `/tally/v1` route requires `tally_pos:use`. With RBAC off, every admin may use the POS, as before.
- **Added:** the `tally-pos-roles` exec script creates or updates the "POS cashier" and "POS manager" roles; it is safe to run again.

## 0.2.2 — 2026-10-07

- **Fixed:** a command on a session that was taken over is refused `register_session_superseded` (with the take-over data) when that session was opened at register contract 2, whatever the command's own contract; a session opened at contract 1 still gets `register_session_closed`. Needs the new migration (`npx medusa db:migrate`).

## 0.2.0 — 2026-10-06

- **Breaking (meaning):** `insufficient_stock.quantity` changes from the level's whole shortfall in variant units to the units of this sale that stock did not cover: min(units sold, shortfall in variant units). Selling 1 unit when stock is −1 now reports 1 instead of 2. The warning shape is unchanged.
- **Added:** `session.rejected` on `GET /tally/v1/registers/{id}` (medusapos/app#230), present only when non-zero; absent means zero.
