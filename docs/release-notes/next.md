# Medusa POS, next release (notes in progress)

These notes are collected as changes merge, and become `v<version>.md` at release (see `docs/release-checklist.md`). They are not complete yet: changes merged before this file was started are still to be added.

## What's new at the till

- **A sale in progress survives a reload or restart.** Once a sale has a payment on it, the till keeps a copy on the device while you finish it. If the tab is reloaded, closed or crashes:
  - **If the sale reached the till's Orders:** the copy is removed.
  - **If not:** the till brings the sale back on screen, with the message "Sale brought back".
  - **If another sale is already on screen:** the brought-back sale is listed with your parked sales, marked "Unfinished".
  - **A card payment the till couldn't check before the restart:** the till asks you to check it before you can finish the sale. If the store's payments show no charge, you can release that payment, after ticking a confirmation.
  (TallyUI 6.43.0, medusapos/app#1415)
- **Clear All Local Data names unfinished sales.** A sale in progress with a payment taken is listed as an "unfinished sale", apart from parked sales. It still needs a manager's approval to clear. A sale that has already reached the till's Orders isn't listed again. (#1415)

## Register figures

- **Expected cash now includes cash taken on a sale in progress.** When the register is viewed with the sale screen closed, the drawer's expected cash includes cash already taken on an unfinished sale. That cash is in the drawer; before this release it was left out of the figure. With the sale on screen it's counted once, as before. (#1415)
