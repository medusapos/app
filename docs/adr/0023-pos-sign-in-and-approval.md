# 0023: Who may use the POS, and a verified manager approval (ADR 0018 follow-up)

Status: Accepted
Date: 2026-10-07

## Context

Two gaps in `docs/V2-PARITY.md` share one design, so the front desk (2026-10-07) asked for one ADR before any spec:

- **Gap 6, roles and capabilities.** Any Medusa admin can sign in to the POS. The plugin's `/tally/v1/*` routes use `authenticate('user', ['bearer', 'session'])` and never read who sent a command.
- **Gap 4, approval.** Since ADR 0018, a close over `VARIANCE_THRESHOLD_MINOR` needs a second Medusa admin login on the till. The plugin stores the till's `approvedBy` string as it arrives: recorded, not verified. The front desk ruled out a "the user exists" check, because it would claim a verification it does not do. It set the shape instead:
  - the manager authenticates against the store with their own credential, verified server side;
  - the store issues a short-lived, single-use proof bound to the register session and the variance;
  - the close carries the proof, and the plugin verifies it.

The till signs in through TallyUI's `medusaAdminUserAuth` connector (`apps/expo/lib/session.ts`, `lib/pos-connector.ts`). The catalogue, store, sales channel and profile reads use that admin `user` token against `/admin/*`, and only commands, changes and the register read go to `/tally/v1/*`. So a POS user has to be a Medusa admin user. A separate actor type would need a second token for `/admin/*`.

**What Medusa 2.21.0 already provides** (read from the published 2.21.0 packages, `@medusajs/medusa`, `framework`, `auth`, `rbac`, `api-key`, `user`):

- **RBAC, behind a feature flag.**
  - The flag is `rbac` (`MEDUSA_FF_RBAC`), off by default. The module is `@medusajs/rbac`, which is self-hosted, not Cloud-only, and has no docs.medusajs.com page yet. Treat it as a beta.
  - **The flag alone does not load the module.** `defineConfig` adds the rbac module only when the flag is already on while `medusa-config` is evaluated, but Medusa registers its own `rbac` flag after reading the config. A store needs both `MEDUSA_FF_RBAC=true` and `{ resolve: '@medusajs/medusa/rbac' }` in `modules`. The env flag is still needed, because the policy check reads it on each request. (Probed under `medusa exec` with `container.hasRegistration('rbac')`: env only, false; module entry, true.)
  - Its tables are roles (`rbac_role`), policies (`rbac_policy`: `resource`, `operation`), role ⇄ policy, role inheritance, and a user ⇄ role link.
  - Its migration seeds `role_super_admin` with `*:*`, and a bundled migration script links every existing user to it.
  - A plugin declares its own policies with `definePolicies({ name, resource, operation })` from `@medusajs/framework/utils`. Custom operations are allowed.
  - A middleware entry guards a route with `policies: [{ resource, operation }]`. `hasPermission({ roles, actions, container })` checks in code.
  - **With the flag off, both allow everything.**
  - The user's role ids are copied into the JWT (`app_metadata.roles`) when the token is issued. A role change reaches a token at its next sign-in or refresh.
- **Checking a credential server side.** `authModuleService.authenticate('emailpass', { body: { email, password } })` returns `{ success, authIdentity, mfaChallenge? }` and mints no token. When the identity has MFA, `success` comes with an `mfaChallenge`, which is not yet a verified sign-in.
- **No PIN provider.** A custom `AbstractAuthModuleProvider` is possible, but this ADR doesn't need one.
- **Tokens can't be revoked.** JWT verification is stateless; `http.jwtExpiresIn` defaults to `1d`.
  - `generateJwtToken` signs with `jwtSecret`, so a proof signed that way could pass as a bearer token.
  - Medusa's own single-use secrets don't use JWTs. Password-reset and invite tokens are random values with an `expires_at`, deleted on use.
- **API keys** are `publishable` or `secret`, with no scopes and no owning user. A secret key authenticates only routes whose actor list is exactly `['user']`, as `actor_type: 'api-key'`.

## Decision

### Who may use the POS

**Medusa RBAC is the one model.** The plugin declares two policies with `definePolicies`, and adds no role table of its own:

| Policy | Means |
|---|---|
| `tally_pos:use` | May sign in to the POS and send its commands. |
| `tally_pos:approve_variance` | May approve a close over the variance threshold. |

- **The check is server side, on every `/tally/v1/*` route.** Each middleware entry adds `policies: [{ resource: 'tally_pos', operation: 'use' }]`, and the route keeps `authenticate('user', ['bearer', 'session'])`. Medusa's router then refuses a token whose roles don't grant it, with 403. That includes `/tally/v1/info`, which the connector reads at sign-in (ADR-062).
- **At sign-in.** When `/info` answers 403, the app says "This account can't use the POS. Ask the store owner for POS access." and keeps no session. A 403 later, on an order command, a register command or the store-settings read, signs the till out like a 401, with the same words. A 403 on a product pull does not: TallyUI holds the pull with its `forbidden` notice, because the role lacks a read, which the store fixes, and the cashier keeps selling from the cached catalogue.
- **A secret API key** has no roles, so with RBAC on it is refused on every `/tally/v1/*` route. With RBAC off it is accepted, as today.
- **With RBAC off,** the policies are inert and every admin may use the POS, as today. The plugin adds no fallback list. A store that wants POS-only staff turns RBAC on. That is Medusa's own switch, and it also confines those staff in Medusa Admin. A plugin-side list would gate only `/tally/v1/*`, while the same token stays a full admin token for `/admin/*`.
- **Two roles to start from.** A plugin script, `tally-pos-roles`, creates them idempotently. A store edits or replaces them in Medusa Admin.
  - **"POS cashier"** has `tally_pos:use` plus the read policies the connector's `/admin/*` reads need (products, variants, inventory, store, sales channels, customers, the user's own profile). The sign-in spec pins the exact list with an e2e against a store with the flag on. Since 31 December 2026 it also has `order:read`, so the till lists the store's orders. Since 1 January 2027 both POS roles may also edit a customer: the email, name, phone, company and addresses, and nothing else on that edit. The role script puts a mark on both roles (`tally_pos_role` in the role's metadata), and the plugin knows a POS role by this mark or by its original name; the name covers roles made by plugin 0.9.0 until the script runs again. The script looks for the mark first and then for the original name. When the two point to different roles, or a role has the name of one POS role and the mark of the other, it writes nothing and ends with an error that names the roles. A role that gets permissions from a POS role above it has the same limits on edits as a whole; like a POS role, it deletes only what its permissions say. A role the store makes itself is the store's own, and the limits don't apply to it.
  - **"POS manager"** has the cashier's policies plus `tally_pos:approve_variance`, as one flat list rather than role inheritance, so editing one role never changes the other.
  - `role_super_admin` (`*:*`) already grants both policies, so a store's existing admins keep working.
- **Revoking access.** Roles live in the token, so removing a role from a signed-in cashier takes effect at their next sign-in or token refresh. That is within a day (ADR 0002: tokens live about a day, and the app refreshes within six hours of expiry). Medusa tokens can't be revoked, so an immediate stop means rotating `jwtSecret`. testers.md says so. The approval below reads roles live, not from a token.

### Who counts as a manager

A manager is a Medusa user whose roles grant `tally_pos:approve_variance`, read live from the database at the moment of approval: `query.graph` of the user's role ids, then `hasPermission`. With RBAC off, every admin counts, as in ADR 0018. The difference from today is that the store now verifies the credential, not the till.

- **Self-approval stays allowed.** A cashier who is also a manager approves their own close, as a solo owner does today. With RBAC on, a cashier who is only "POS cashier" can't.
- **Managers with MFA are refused for now.** An approval whose `authenticate` returns an `mfaChallenge` is refused `approval_mfa_unsupported`, and the dialog says "This manager's login needs a second step, which the POS can't do yet." An MFA step in the dialog is a follow-up.

### Issuing the proof

A new route: **`POST /tally/v1/register-approvals`**, behind the same `authenticate` and `tally_pos:use`. The caller is the signed-in cashier's till.

- **Body:** `{ sessionId, variance, email, password }`. `variance` is the per-tender map `counted − tillExpected` in minor units (`{ cash: -720 }`), the same keys and integers as the closure's `counted` and `tillExpected`.
- **In order:**
  1. **The session.** `sessionId` resolves through an alias (ADR 0022), under the session's lock, to one of:
     - a session that is `open` or `counting`;
     - a `closed` session with no closure yet. That is ADR 0018's "Close not finished", where a re-approval happens.

     A superseded session, or one with a closure, is 409 `approval_session_closed`. An id the store doesn't know is 409 `approval_session_unknown`. The till asks for approval only after the store has applied the session's open or resume (TallyUI ask, below), so an approval never overtakes the open that creates its session or alias.
  2. **Rate limit,** keyed by who asks and who is asked, not by session, because a cashier can open sessions at will. In 15 minutes the store allows:
     - 5 failed credential checks per requesting actor (the cashier token's `actor_id`);
     - 10 per target email, across all tills.

     Past either limit the answer is 429 `approval_rate_limited`. Admission is atomic. The attempt's row is inserted before the credential check, in a transaction holding `pg_advisory_xact_lock` on the requesting actor, and pending rows count. So parallel requests can't slip past the limit. The endpoint is a password oracle behind a cashier token, and the plugin can't count on a rate limit in front of the store. The rows live in the plugin's approval table, not the cache module, so the limit survives a restart.

     Device-clear approvals (`POST /tally/v1/device-clear-approvals`, #495) count against the same per-actor and per-email budget, and both routes decide admission under the same two advisory locks, on the actor and then the email. Their failures are held in the server process's memory, because a device clear has no register session to store a row against. Known limit: that half resets when the server restarts and is per server instance.
     2026-12-25: `POST /tally/v1/release-approvals` checks `tally_pos:approve_variance` for a parked refund or a reader payment the till can't check or cancel. It shares the device-clear attempt budget and returns the manager's id and display name.
     2027-01-01: For device clears, closure recounts and release approvals, a running manager password check counts for 60 seconds, a wrong answer counts for 15 minutes from the answer and a check that throws stops counting immediately, while approvals for register differences keep the earlier rule.
  3. **The credential.** `authModuleService.authenticate('emailpass', …)`, server side. Failure is 401 `approval_invalid_credentials`. An `mfaChallenge` is 401 `approval_mfa_unsupported`.
  4. **The permission.** The identity's `app_metadata.user_id` must be a user whose live roles grant `tally_pos:approve_variance`. Otherwise 403 `approval_forbidden`.
  5. **Issue.** 32 random bytes, base64url, are the proof. The store keeps only their sha256.
- **The answer:** `{ approval, approvedBy: user.id, approvedByName, expiresAt }`. `approvedByName` is the user's "first last", else their email, as in ADR 0018.
- **No manager token is ever minted.** Today's second login gives the till a day-long admin JWT for the manager, which can't be revoked. This route never does.
- **The proof is opaque, not a JWT.** A random value and a stored hash make single use natural. It can never verify as a bearer token, which a JWT signed with `jwtSecret` could. This is the same pattern as Medusa's password-reset tokens.
- **The proof ledger is `tally_register_approval`:**
  - `id`, `token_hash` (unique), `session_id` (the canonical session, not the alias), `variance` (jsonb), `approved_by`, `approved_by_name`;
  - `requested_by` (the cashier token's `actor_id`), `created_at`, `expires_at`;
  - `used_at`, `used_by_command_id`, `closure_id`.
  - Failed attempts are rows with no `token_hash`.
- **Short-lived:** `APPROVAL_TTL_MS`, 15 minutes, a constant in the plugin with a comment. The till asks only while it is online, and the close commands follow at once.

### Verifying it in the close

**`register.closure.submit` carries the proof**, as a new optional `approval` field from **register contract 3**. The closing transition doesn't carry it: the closure is the only command with both `counted` and `tillExpected`, so it is the only one whose variance the plugin can check exactly. It is also the record that freezes the approver on the Z.

In the closure's own transaction, after the replay check, the plugin does the following:

0. **An existing closure comes first.** If a closure with this `closureId` already exists, `submitClosure` answers for it as today, before any proof check. A crash after the closure committed but before the ledger completed (`execute.ts` commits the closure, then calls `ledger.complete`) is re-run after the lease. That re-run finds its own closure and answers `applied`, even after the proof's expiry, and never `used` or `expired`.
1. **The variance and the threshold.** The plugin computes the variance from the payload (`counted − tillExpected` per tender). The threshold is the store's `approvalThresholdMinor`, a plugin option with a default of 500. `/info` advertises it as `registerApproval: { thresholdMinor }`, so the till's gate and the store's agree. It replaces the app's `VARIANCE_THRESHOLD_MINOR` constant, as ADR 0018 foresaw. The plugin applies it exactly as TallyUI's `varianceThreshold` gate does; the approval spec pins that rule from `@tallyui/core`'s source.
2. **Over the threshold with no `approval`:** refused `register_approval_required`, `data: { sessionId, thresholdMinor, variance }`.
3. **With an `approval`.** The plugin locks the row by `token_hash` (`for update`) and refuses `register_approval_invalid` with `data.reason` set to one of the reasons below (since the 2026-11-22 amendment, `data` also carries `variance`):
   - `unknown`;
   - `expired`: `expires_at` has passed when the command arrives;
   - `used`: it was used by another command id;
   - `session_mismatch`: its session is not this closure's session after aliases;
   - `variance_mismatch`: its `variance` is not this closure's computed variance.

   Otherwise the plugin marks the row used by this command and closure. The closure's `approved_by` is the row's `approved_by`, whatever the payload's `approvedBy` said. The session's `approved_by` is set to match, and `tally_register_closure.approval_id` records which proof it was.
4. **A replay** of the same command id returns its stored result before any of this (ADR 0019), so a retried closure never trips `used`.

Refusals are stored in the ledger like the other `register_*` conflicts. Under the threshold, an `approval` is still verified and recorded if present, because the cashier asked a manager anyway.

**Contracts 1 and 2 are unchanged.** `approvedBy` stays recorded, not verified, and no threshold is enforced, because a till at those contracts can't send a proof. The register read gains `approvalVerified` per closure (`approval_id is not null`), so the owner can tell a verified approval from a recorded one. A store that wants every close verified can set the plugin option `minRegisterContract: 3`, which refuses older tills' register commands with the existing `unsupported_version`. It defaults to off, so updating the plugin never strands a till.

**A refused proof, recovered.** A closure that reaches the store more than 15 minutes after its approval is refused `expired`. A proof can also be refused `used` or `variance_mismatch`, or missing (`register_approval_required`). In each case the closure already exists on the till: it was written locally and queued. So recovery is not ADR 0018's Finish closing card, which is for a closure that was never written. It is a server refusal of a queued command. TallyUI's ask (below) defines it:
1. The refused `register.closure.submit` is marked rejected in the outbox. The stored rejection replays for its command id (ADR 0019), so it is never resent as is.
2. The register shows a "Manager approval needed again" card for the stored closure, with the same count and the same `closureId`. It runs the approval dialog against the route; the session is `closed` with no closure at the store, which step 1 of the route allows.
3. The till queues a replacement `register.closure.submit` under a new command id, with the same `closureId` and payload plus the new `approval`.

Only the closure command waits on this. The register's other queued commands are not blocked by it, the same rule ADR 0022 set for `register_session_superseded`. This is the price of "short-lived". It only bites a till that lost the network between the approval and the closure.

### What the till stores

- **The cashier's token, as ADR 0002 says.** Nothing new.
- **The manager's password, never,** with the same rules and tests as ADR 0018: cleared on Approve and never logged, stored or put in a URL. It is now sent only to `/tally/v1/register-approvals` in a POST body, over HTTPS.
- **No manager token.** None is minted.
- **The proof** goes from the dialog through `closeSession` into the closure command, so it is in the outbox until the closure is delivered, and stays in the stored payload after. That is acceptable: it is single use, bound to one session and one variance, and dead after 15 minutes or its first use. The till keeps no other copy.
- **The approver map** (`medusapos.approvers.<baseUrl>`, ADR 0018) is unchanged: ids and names only.

### Migration for existing installs

- **The plugin migration** creates `tally_register_approval` and adds `approval_id` (nullable) to `tally_register_closure`. Its `down` drops both. Existing closures keep `approval_id` null, so they read as recorded, not verified, which is true.
- **The `/info` contract becomes `register: [1, 2, 3]`.** A till at 1 or 2 sees no change.
- **With RBAC off,** which is every store today, nothing changes for sign-in: every admin may use the POS and approve. Approvals from a contract-3 till are now verified server side. QUICKSTART.md and testers.md say how to turn RBAC on.
- **Turning RBAC on** is the store owner's step, with Medusa's own flag:
  1. Set `MEDUSA_FF_RBAC=true`, add `{ resolve: '@medusajs/medusa/rbac' }` to `modules` in `medusa-config`, and run `db:migrate`. That seeds `role_super_admin` and links every existing user to it, so nobody is locked out.
  2. Run `medusa exec tally-pos-roles` to create the two roles.
  3. Move cashiers from super admin to "POS cashier" in Medusa Admin.

  The sign-in spec proves the order with an e2e: a "POS cashier" signs in and sells, a user with no POS role is refused at sign-in, and a super admin still works.
- **The app**, once it sees `registerApproval` in `/info`, replaces ADR 0018's second login with the approval route, and sends `approval` on the closure at contract 3. A store whose plugin predates this keeps the second-login dialog and contract 2.

### What vendurepos can copy

The wire contract is TallyUI's, so register contract 3 is the same on both stores: the `approval` field, the two refusals and their `data`, `registerApproval` in `/info`, and the approval route's body and answer. What differs is only how each store checks a user:

- **The two permissions.** Vendure has core custom permissions: a `PermissionDefinition` in the plugin's configuration, assigned to Vendure roles. vendurepos declares `UseTallyPos` and `ApproveTallyPosVariance`, the same two capabilities, and needs no feature flag or "with RBAC off" branch. Its roles row in its own parity list can close on that.
- **The manager check.** It uses Vendure's own authentication strategy, server side (the native strategy's credential check), with the same MFA-style refusal if the strategy asks for more.
- **The rest copies as is:** the opaque proof, its hash and its ledger table, the 15-minute TTL, the failure limits per requesting actor (5 in 15 minutes) and per target email (10 in 15 minutes), the closure-time verification and its order, and the contract-1/2 "recorded" rule.

Nothing here reads or depends on vendurepos code. Its worker takes this section as a reference.

## Consequences

- **Two one-way PRs, in this order:**
  1. **Sign-in:** the policies, middleware `policies`, the `/info` 403 handling in the app, `tally-pos-roles`, and the RBAC-on e2e.
  2. **Approval:** the migration, the route, register contract 3 in the plugin, the app's approval dialog against the route, and its e2e.
- **A cross-track ask for TallyUI blocks PR 2.** The front desk files it, as with ADR-078. TallyUI must:
  - carry `approval` through `closeSession` into the closure payload at register contract 3;
  - take the threshold from the connector (`registerApproval.thresholdMinor`);
  - expose whether the session's open or resume has been applied at the store, so the app asks for approval only then;
  - recover from `register_approval_required` and `register_approval_invalid` as above: re-approval for the stored closure, a replacement command with the same `closureId`, and no block on the register's other commands.

  PR 1 needs nothing from TallyUI.
- **RBAC is a Medusa beta with no docs page.** If Medusa changes its policy API before it leaves beta, only the `definePolicies` declarations, the middleware entries and the one `hasPermission` call change. With the flag off, none of it runs.
- **With RBAC off, "manager" means "any admin".** The approval is now verified (a real credential, checked by the store, for this session and this variance), but it is no stronger than admin passwords are secret, as ADR 0018 said. The Z can say so: `approvalVerified` is true, and the role check is as strong as the store's RBAC setting.
- **A closure that crosses the threshold with a stale proof stays unclosed at the store** until the till re-approves. The register read shows the session `closed` without a closure, as for any "Close not finished".
- **Not built:**
  - a PIN credential, which would need a custom auth provider;
  - an MFA step in the approval dialog;
  - a per-store threshold UI (the threshold is a plugin option);
  - recording the sending user on every command (`openedBy`, `closedBy` and `createdBy` stay till data).
- **Known limit:** a large burst of approvals queues on the advisory locks and holds a pool connection for each one while it waits.

## Questions for the front desk (with recommendations)

1. **No plugin-side POS-access list with RBAC off**: every admin may use the POS until the store turns RBAC on. *Recommend yes.* A list would gate only the plugin's `/tally/v1/*` routes. The same user keeps full Medusa Admin and `/admin/*` access, so it would look like confinement without being it. RBAC confines both, and it is Medusa's own switch. Codex's review disagrees: a list is still a real gate on POS operations. That is true, but it is a second permission model to maintain beside RBAC.
2. **The proof rides on `register.closure.submit`, not the closing transition.** *Recommend yes.* It is the only command whose variance the plugin can check exactly.
3. **TTL of 15 minutes, with an expired proof refused and the till re-approving.** *Recommend yes,* with the recovery above. The alternative is a long TTL, which isn't short-lived. The binding to one session, one variance and one use already makes a leaked proof worth nothing beyond that close.
4. **Managers with MFA are refused until an MFA step lands.** *Recommend yes.* MFA in 2.21 is enrolled per identity (factors and challenges in the auth module), so this refuses only managers who enrolled a factor. The MFA step is the first follow-up.

## Amendment: the gate decides on the server's figures (2026-11-22)

Desk ruling, 22 Nov: the approval gate decides on the server's own figures (as TallyUI arch 1b). This supersedes decision 1's "computes the variance from the payload" for the case below.

- At register contract 3 with `unsyncedCount === 0`, the variance is `counted − serverExpected` per counted tender. `serverExpected` is the register read's own expected figures for the session (its synced, counted orders and non-voided movements plus the counted float), computed before the close. (Since 2026-12-26 they are computed from the closure's own lists; see the last amendment.) The gate is `|counted.cash − serverExpected.cash| > thresholdMinor`; a missing `counted.cash` counts as 0.
- `register_approval_required`'s `data.variance` carries that server variance, and a proof's `variance_mismatch` check compares against it, so a manager approves the drawer's real shortfall, not the till's own arithmetic.
- With `unsyncedCount > 0` the server lacks those sales and its figures are incomplete, so the till's `counted − tillExpected` and its gate decide, exactly as before. The limit: the till's own count of unsynced sales is trusted.
- **2026-11-23 (desk ruling):** that count is now cross-checked. From TallyUI 3.13.0, the first contract-3 release, `orderIds` lists every sale bound to the session, pending ones included, so an honest till's unsynced sales are ids the server lacks. When `unsyncedCount > 0` but the server's figures have accounted for every `orderIds` id (a counted order or a refused one), the claim is false and the gate decides on `serverExpected`, as for `unsyncedCount === 0`. An in-flight or stuck draft is not held, so the till's figures decide. The limit: this catches only a naive false claim. Leaving ids out of `orderIds` hides nothing, since `serverExpected` is computed by `tally_session_id` (replaced on 2026-12-26, see the last amendment), but a till that adds one id the server will never hold fails the check, and its own figures decide again. The full count by `tally_session_id` waits for register contract 4 (`docs/backlog.md`).
- **2026-11-24 (#544):** the same holds-every-sale condition now also decides the closure's stored refunds figure and the closure history's `tillPeriodRefundsTotalMinor` field (ADR 0026, decision 6).
- No new error code. `register_approval_invalid` now also carries `data.variance` (the server's variance, the same one the gate and the `variance_mismatch` check use), so a till re-requests approval for the right figure after an expired, used or mismatched proof. TallyUI 4.1.0 requests approval for the `data.variance` it is refused with, for both approval codes. A missing `counted.cash` counts as 0, so leaving cash out of `counted` never skips the gate. Contracts 1 and 2 still have no gate.

## Amendment to payment attribution (2026-12-25)

An open session counts payments from any counted order when the payment names that session or one of its aliases. A payment with no session uses the order’s session. The approval gate includes the held payments submitted with the close.

The approval gate and the stored `expected` still take every order of the session. A late sale that reaches the store before its closure is therefore counted there, although `orderIds` leaves it out: a known limit, older than this amendment and removed on 2026-12-26 (next amendment).

In figures computed after the close, only orders in `orderIds` contribute payments. A payment on a listed order counts if it names this session or an alias, or if it has no session. This preserves the figures for older tills even when the listed order belongs to another session. The closure also counts its stored `heldPayments`. If both sources name a payment, the closure’s method and amount apply (since 2026-12-28 only when they cover what the store recorded: see the last amendment). Once a closure has claimed a held payment, another closure can count it from neither source.

## Amendment to closure figures (2026-12-26)

This replaces “Leaving ids out of `orderIds` hides nothing” (2026-11-23) and the known limit about a late sale (2026-12-25). When the store's figures decide, the gate and stored `expected` use the same lists as a later reading: `orderIds` for sales and `movementIds` for movements, with every void applied. The held-payment and refund rules also apply at the close. When the till's figures decide, what decides and what is stored don't change; the `expected` in the answer does follow the new rules.

**A resumed session (ADR 0022).** A till that lost its local data and opened again lists only what it did since. A closure of such a session therefore counts what it lists and, besides that, every finished sale, payment, movement and applied refund of the session that the store had received before the last resume. A refund a closure stored earlier names stays out. A session can't be resumed once its closure is stored, so the moment that decides is fixed; the set can still change in the case below. A sale, payment or movement made before the data was lost that reaches the store only after the resume, and that the till doesn't list, counts as omitted.

What the store had received for a session before its last resume belongs to that session's closure, as if the closure had listed it (medusapos/app#1993). The closure whose storing began first and that has a sale or a refund, by either way, is the only one that counts it, in a later reading and, where the store's figures decide, at the close (two stored at the same moment: see below). Where the till's own figures decide (contracts 1 and 2, or work the store doesn't have yet), the close isn't checked for this. The check looks at the closure of the session the sale or refund itself belongs to, so another closure that lists the sale or names the refund counts it only when it was stored first. As of 6.57.0 a TallyUI till doesn't list another session's sales. It can name another session's refund: when the opening cashier says an earlier refund is not paid out yet, the next closure names it.

This includes a sale that was unfinished at the resumed session's close (desk, 2026-12-26). Its cash went through that drawer, and that session's later reading already counts it; counting it in a later drawer would show a shortage that isn't there. A refund that was unfinished can't finish on a session with a stored closure: `resume` and `apply` refuse, and `move` gives it to an open session first, whose closure then counts it, unless it sends a list of refunds without it (medusapos/app#2006). Once Medusa's refund is recorded on it, `move` refuses too and no command can finish it (medusapos/app#1494); neither closure counts it then.

Accepted limit of a resumed session (desk, 2026-12-26), with a float of 11.00 and one cash sale of 10.00 made before the data was lost: the sale was received before the resume but is unfinished at the close, for example parked for a manager. It doesn't count, so with its cash in the drawer the close stops at +10.00, without a hint in the answer or the log. Approved, the closure stores 11.00; once the sale is finished a later reading shows 21.00 and variance 0. An unfinished refund lets the close pass at 21.00, and the closure keeps that figure when the refund is moved and finished on another session. This can happen with an honest till; the stored figure is right for what the store knew at the close.

A second limit: a refund that was finished before the resume, but whose cash was paid out only after the resumed session closed, from the next drawer. The refund belongs to the resumed session. With a cash refund of 10.00 that session has 21.00 in the drawer and stops at +10.00; the next closure names the refund, has 1.00 and stops at -10.00. The store can't tell this from a refund paid out twice. Desk, 2026-12-26: accepted, because a stop a manager looks at is better than a second payment that passes unseen. An honest cashier can be the one who is stopped. A manager who approves the next close stores a shortage of 10.00 there that doesn't exist, and the reopened session, read later, keeps the matching +10.00. To recognise the pair: the same refund, +X on the reopened session and -X on the next closure, which names a refund of an earlier session. Use a later reading of the reopened session, after its unfinished sales are settled, not the difference stored at its close. If it shows the matching +X, nothing is missing. If it doesn't, the refund may have been paid out twice. No screen links the two differences (#2003).

**A sale two closures list.** Its payments that name no session count in the closure stored first. A payment that names a session still follows that session. Two closures stored at the same moment can still both count it at the close; a later reading then counts it only in the one whose storing began first, or in both when they began at exactly the same time. The same goes for what a resumed session's closure holds.

**What is given up.** A till that leaves a sale, a cash movement or a payment it took on another session's sale out of its closure no longer sees that omission as a variance. On the first successful close using the store's figures, the log names the session and, for each of the three, how many were omitted and up to 20 ids. When the till's figures decide there is no warning.

Besides these, the stored figure and a later reading can differ when a listed sale arrives after the close, or while the close is being stored, when the store refuses, after the close, a sale the closure counted, and when a later closure claims a held payment that this closure counted through its listed sale.

A sale finished as its register closed is in no closure: not in the one that closed, and not in the next session's. Once the closure is stored, its cash is not in any expected figure. If it was in the drawer when the drawer was counted, it shows as a surplus there; if it stays in the drawer, it is part of the float counted at the next opening. The till's Orders list marks the sale.

## Amendment to closure figures: card payments left out (2026-12-27)

From register version 8 a closure can carry two lists, `leftOut` and `latePayments`. The contract is TallyUI's `payment-outcomes-v1.md`.

**What a closure leaves out.** A card payment on the store's reader can be failed or unconfirmed at the close. The till names it in `leftOut.paymentIds`, and that closure then doesn't count it, neither at the close nor in a later reading. The store accepts only a payment that isn't cash and that a sale recorded as a payment on the store's own reader; a lookup or a failed attempt on the reader isn't enough. Any other id is ignored and its payment still counts, so the difference shows as a variance when the till counts that method. Without that rule a till could name a cash payment and lower the cash it must account for.

An order in `leftOut.orderIds` leaves only the sales count. It stays in the closure's `orderIds`, so its cash still counts, and so does a payment of it that isn't left out.

**Lists that contradict each other.** The store doesn't look at another closure's `leftOut`. When one closure leaves a payment out and another names it in `heldPayments`, the other one counts it. So does a closure that lists the order of a payment without a session of its own, when the closure that left the payment out didn't list that order. The store can't tell which of two such lists is right, and no till sends them, so it compares nothing.

**What arrives later.** `latePayments` lists card payments of earlier sessions that were decided since. The store keeps the list and returns it. It changes no figure, neither in this closure nor in the session a line names: a store that also changed that session would count the payment twice.

**What stays.** A closure below version 8 counts an unconfirmed or failed card payment as before. No stored closure is computed again. A payment that counted at the close and failed afterwards stays in that session's figures; the late list of a later closure takes it off.

### What a closure doesn't count (2026-12-27, medusapos/app#1986)

`GET /tally/v1/closures/{id}` answers with `unlisted`: the session's sales, refunds and cash movements that its closure doesn't count (plugin contract 40). Before, the only sign was a warning in the store's log.

The list is worked out when it is read, with the same rules that choose what a closure counts. Nothing is stored, and no figure, close or refusal changes. So a sale that arrives after the close appears in it, and one that the closure would count now leaves it: a sale that was unfinished at the close and is finished later, when the closure names it or it was received before a reopening, and a named sale that arrives late. The stored figures keep the amount they had. When they are the store's own, they lack that sale while the list no longer shows it. The till's own figures have a sale the closure names already.

A sale or refund that another closure names, or received before a reopening, is shown with that closure's number (when several do, the one stored first has it), but not added to the totals: its money belongs to that closure, so no sale is totalled in two lists. A payment that names a session stays with that session. A closure that stored the till's own figures has the unfinished sales and refunds it names in them, so those aren't listed. (An unfinished sale or refund that an earlier closure names too is still totalled in that closure's list.) For a reopened session such figures start from the cash counted at the reopening, while the list takes everything received before it as counted; there it is only a hint. Lists that contradict each other aren't sorted out here either (see above): a payment that another closure both holds and leaves out appears in no list. The read is bounded: at most the newest 1,000 of each kind are totalled and 50 are shown. A failure while reading the list never hides the closure.

## Amendment to closure figures: a held payment the store has recorded (2026-12-28)

This replaces “the closure’s method and amount apply” (2026-12-25). A closure states a held payment as the till saw it. When the store has recorded that payment, a wrong or changed statement would change the expected cash: 0.01 stated for a cash payment of 10.00 took 9.99 off it and hid the shortage.

At the close the store looks up each held payment on the orders it has:

- Nothing is recorded: the stated method and amount stand.
- The recorded payment has the same method and isn't larger: the stated amount stands. The drawer held that money before the sale was finished for less, and the change was given later.
- Otherwise the recorded payment counts, with its own method and amount. When two orders carry the same payment id, each one counts.

An order the store refused, that is a draft or that the store has not finished creating, records nothing: the till's amount then stands. This is a known limit, accepted for the plugin version after 0.9.0: a client that states too small an amount for such an order hides a shortage, while a till that states what it took can't get a wrong figure this way. Showing the difference once the sale is finished is a later piece of work (#2058). The result is stored with the closure in place of what the till stated. The figures at the close, a later reading and a reopened register use it. When the till's own figures decide the close, the stored `expected` is the till's, and only the stored list follows the store. A recount compares with the stored `expected`, so it then differs from a later reading. `leftOut` is applied to the result, so cash is never left out.

The lookup happens once, at the close. A sale that reaches the store afterwards isn't compared, and it never changes the closure. A closure stored earlier keeps what it stated. A stated amount above the recorded one can make the expected cash too high, which asks for a manager too early but hides nothing. Lists of two closures that contradict each other are still not compared.
