# MedusaPOS tester quick-start

MedusaPOS is a browser point of sale for your Medusa store. It takes cash, and
records card payments you take on a separate terminal. It can also charge cards
on a Stripe reader once you set one up: see
[Card readers](../packages/medusa-plugin/README.md#card-readers). You can keep
selling offline: every sale lands in your Medusa store exactly once, paid and
with stock decremented, when it syncs successfully.

## What you need

- A Medusa 2.21.0 store and access to its configuration.
- An admin user's email and password, without multi-factor authentication (MFA).
- An HTTPS backend URL. For local testing, `http://localhost:9100` or
  `http://127.0.0.1:9100` also works; use your store's port. Chrome then asks
  to let the POS access devices on your local network: choose **Allow**, or
  sign-in reports that it could not reach the store. An HTTPS POS cannot
  connect to a plain-HTTP backend on another machine.
- The hosted app, `https://app.medusapos.com`, in a current Chrome, Edge,
  Safari or Firefox, over HTTPS or on `localhost`. MedusaPOS keeps sales and
  the catalogue in the browser's own private storage; exactly one tab per
  store stays live at a time — see the [tester guide](testers.md#try-it) for
  what a second tab does.

## Install the plugin

In your Medusa store's directory, run:

```sh
npm install @medusapos/medusa-plugin
```

This installs the newest version. The hosted app always runs the latest build,
and with a plugin that is too old it says "Update required" instead of opening
the till. Run the same command to update, then `npx medusa db:migrate`, and
restart the backend.

Add this entry to the `plugins` list in `medusa-config.ts`, keeping any existing
plugins:

```ts
plugins: [{ resolve: '@medusapos/medusa-plugin', options: {} }]
```

You can set these optional IDs inside `options`:

- `salesChannelId`: the sales channel for POS orders; otherwise the store's
  default sales channel is used.
- `locationId`: the stock location for POS orders; otherwise the channel's
  first linked stock location is used.
- `shippingOptionId`: the shipping option for POS orders; otherwise the
  location's earliest shipping option is used.

Then apply the plugin's database migrations and restart your Medusa backend:

```sh
npx medusa db:migrate
```

### Running more than one Medusa instance

If you run more than one Medusa instance, configure a shared locking provider
first: Redis (`@medusajs/medusa/locking-redis`) or Postgres advisory locks
(`@medusajs/medusa/locking-postgres`). Medusa's default locking provider
only locks inside one instance, so two instances selling the same item at the
same time can lose stock updates. The plugin logs a warning at startup while
the default provider is active; one instance is fine. After switching to
`locking-postgres`, run `npx medusa db:migrate`: it ships a migration that
creates its `locking` table.

## Configure your store

1. Add the POS origin `https://app.medusapos.com` to `STORE_CORS`, `ADMIN_CORS`
   and `AUTH_CORS`, keeping existing origins. Write it exactly like that,
   without a path or trailing slash, then restart the backend. The till reads
   its prices through the store API, so without `STORE_CORS` it signs in but
   lists no products.
2. Make sure the default sales channel has a stock location with an address.
   Tax follows that address. If you set `salesChannelId` or `locationId`,
   configure the selected channel and location instead.
3. Create a shipping option at that location, such as in-store pickup, or set
   the plugin's `shippingOptionId` to the option you want to use.
4. Configure tax rates for the location's country. Prices include or exclude
   tax according to your currency's price preference in Medusa.
5. Create (or reuse) a publishable API key linked to your sales channel: in
   the Medusa admin, go to **Settings → Publishable API Keys**, then add your
   sales channel under that key's **Sales channels** tab. MedusaPOS needs
   this to price your catalogue and to see what the channel sells — see the
   [tester guide](testers.md#set-up-this-till) for the till's region and
   channel choice on first sign-in.
6. If you do not have an admin user without MFA, create one from your store's
   backend directory, replacing the email and password below with your own:

   ```sh
   npx medusa user -e you@example.com -p '<a strong password>'
   ```

   The POS signs in with that email and password.
7. Optional: choose who may use the POS. With Medusa's role-based access
   control (RBAC) off, which is Medusa's default, every admin user can sign
   in to the POS. To limit it to the people you choose, on Medusa 2.21:
   1. Turn RBAC on. Both of these are needed: set `MEDUSA_FF_RBAC=true` in
      your backend's environment, and add the RBAC module to `modules` in
      `medusa-config.ts`:

      ```ts
      modules: [{ resolve: '@medusajs/medusa/rbac' }],
      ```

      Then run `npx medusa db:migrate` and restart the backend.
   2. Create the POS roles from your backend directory:

      ```sh
      npx medusa exec ./node_modules/@medusapos/medusa-plugin/.medusa/server/src/scripts/tally-pos-roles.js
      ```

      If your project hoists packages to a workspace root, point at the
      plugin under that root's `node_modules` instead. The script creates
      "POS cashier" and "POS manager", and is safe to run again. A POS
      cashier can sell, and add and edit a customer: email, name, phone,
      company and addresses. A POS manager can do everything a POS cashier
      can, and can also approve a cash count that's off.

      Before you go back to an older plugin version, take `customer:update`,
      `customer_address:create` and `customer_address:update` away from both
      roles, and `product:update` away from "POS manager": in Medusa Admin
      under Settings → Roles, open the role and choose "Manage permissions" in
      its menu. On 0.9.0 the POS roles are not limited as they are in this
      version. Go back only for as long as you must, and upgrade again before
      cashiers use the till. If you renamed the two roles, give them their old
      names back too.

      The script marks the two roles, so you may rename them once it has run
      without an error. Don't give their old names to other roles: when the
      script finds the mark on one role and the old name on another, it
      changes nothing, ends with an error and says what to do. Follow its
      steps in their order, because a role without the POS name and the mark
      isn't limited, and neither is a role built on it. If the message tells
      you to choose between two roles, nobody should still have the other one,
      or an open invitation with it, when you rename it or take its mark off,
      and the people you moved must have signed in again. Where the message
      names a `POST` request, send it with the token of an owner's admin
      login.

      A role that gets permissions from a POS role above it has the same
      limits on what it may edit; to allow more, give the login a second
      role. It deletes only what its permissions say, as the POS roles do.
   3. In Medusa Admin, give each person who uses the till one of those
      roles. Super admins keep their access, and `npx medusa user` makes a
      super admin while RBAC is on. Give the right to manage roles only to
      the store's owners.

   Anyone without a POS role sees "This account can't use the POS. Ask the
   store owner for POS access." at sign-in.

## Sign in

Open `https://app.medusapos.com`. Enter your backend URL, admin email and
password, then sign in. If your store has more than one region or
publishable key, you're asked to choose them first — see the
[tester guide](testers.md#set-up-this-till). Let the catalogue load while
you are online before selling offline.

## Open the register

Tap the register's state under the header, choose a register and open it with
the cash in the drawer. You can browse and fill the cart before that, but you
can't take a payment.

## Make a sale

Scan a barcode or search for a product, add items and check the quantities.
Go to payment and choose **Cash** or **Card terminal**. For **Card terminal**,
take the payment on your separate terminal; the POS records that external
payment. Complete the sale, then view the receipt and print it if needed.

Before paying, you can add a discount to a line or the whole order, as a
percentage or a fixed amount. The cart and receipt show each discount and
a Discount total. Medusa receives the order with a "POS discount"
adjustment on each discounted line.

A product's **Discountable** switch in Medusa Admin stops promotions on that
product; a discount a cashier gives by hand still applies to it.

You can keep selling from the loaded catalogue if the connection drops.
The sync bar shows sales waiting to sync and confirms when they have synced.
Reconnect to send queued sales to Medusa.

Open **Orders** to review sales and their sync status. **Needs attention**
means an order was rejected or has a warning, such as stock being short.
Read the order's details: a warning can accompany a successfully synced sale,
while a rejected order needs investigation.

## Close the register

At the end of the day, open the register's panel and choose **Close register**.
Count the cash in the drawer; the till shows what it expected and the
difference. If that difference is too large, a manager has to approve it. See
[What changed since your last round](testers.md#what-changed-since-your-last-round)
in the tester guide for each step.

## Known limits

- A product deleted in Medusa leaves the POS catalogue when you press
  the sync arrow on Products, when the app starts, or within 24 hours while it
  stays open.
- Medusa keeps line tax unrounded, so its reports can differ from receipts by
  fractions of a cent. The payment always equals the POS total.
- Use one stock location per sales channel. With several locations, Medusa
  may reserve stock at another location.
- Stock may go negative when an offline sale oversells it. The order shows a
  warning so you can review the shortfall.
- Multi-factor sign-in is not supported.

## Troubleshooting

- **CORS errors:** check that `STORE_CORS`, `ADMIN_CORS` and `AUTH_CORS` include
  the exact origin you opened, including HTTPS and any port. Restart the
  backend after changing them.
- **Signed in, but "No products yet." and "Website is unreachable":** the
  origin is missing in `STORE_CORS`. Add it as above and restart the backend.
- **Sign-in says "Could not reach the store":** check the backend URL and
  that the backend is running. With a `localhost` backend, Chrome also needs
  the POS's permission to access your local network: allow it from the
  prompt, or from the site settings (the icon left of the address bar).
- **"Missing shipping option":** configure a shipping option at the POS stock
  location, or set `shippingOptionId` in the plugin options and restart.
- **Sign-in says "not supported yet":** multi-factor sign-in is not supported;
  use an admin account with email/password sign-in and no MFA.
- **Sign-in says "This account can't use the POS":** your store has RBAC on
  and this user has no POS role. Give them "POS cashier" or "POS manager"
  (step 7 of [Configure your store](#configure-your-store)). If a till is
  signed out with these words later, the user's POS role was removed.
- **Products stop updating with a notice that access was refused:** the
  user's role can't read something the catalogue needs. Run the roles script
  again (step 7). It adds any missing reads to the existing POS roles.
- **"Storage stopped … Reload":** rare — the device's local storage worker
  died. Reload the tab; sales already saved are kept.
- **"Saving is slow…":** a transient note while a save is taking a moment;
  no action needed.
- **Sales stuck "waiting to sync":** check your internet connection and that
  the backend is reachable. Open **Orders** for each sale's status and any
  rejection or warning details.
