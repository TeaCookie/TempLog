# First-owner bootstrap runbook (issue #123)

Repeatable, auditable setup for the single designated company owner of a
one-company TempLog deployment (spec Sections 6.4, 6.6, 7.2 and 12.1). This
replaces ad hoc database/console edits. There is no public self-service owner
signup: the platform operator provisions the owner through the CLI below,
the owner completes normal sign-in, and only the resulting ciphertext
envelopes are stored. The raw per-company master recovery key never enters
the database, server configuration, browser bundles, or ordinary APIs; it is
generated and handed off through the operator procedure and kept offline.

## Fresh company: one-time operator steps

Prerequisites: Firebase Auth project configured, `DATABASE_URL` reachable,
the owner Firebase account exists (email/password plus phone for SMS MFA).

1. Provision the designated owner (exactly one owner may exist; a second
   owner is rejected). This also records the versioned advance recovery
   agreement (`master-recovery-v1`) and the significant `manager.onboarded`
   and `owner.bootstrapped` security events:

   ```bash
   npm run manager:access -- provision <owner-firebase-uid> owner
   ```

   Use the bare word `owner`, not `--owner`, when running through npm in
   PowerShell: PowerShell drops the `--` separator before npm.ps1 runs, so
   npm treats `--owner` as its own unknown config flag and discards it
   (the command then provisions a plain manager with no warning beyond an
   easily missed npm notice). Both forms are accepted by the CLI; `--owner`
   works in cmd/POSIX shells and via direct `npx tsx` invocation.

2. The owner signs in with email/password and completes SMS MFA, then opens
   the admin key page and creates their cryptographic identity: they choose
   a separate cryptographic passphrase (at least 12 characters), the browser
   creates the RSA-2048 identity plus passphrase and personal recovery
   envelopes, and the owner prints and stores the personal recovery key.
   The setup form shows the advance recovery agreement disclosure to the
   designated owner before creation.

3. Master recovery handoff (operator present): the operator generates the
   per-company master recovery key offline and keeps it in offline custody.
   While the owner is unlocked on the key page, the owner enters that key
   into the owner-only "Company owner setup" panel. The browser uses it
   locally to derive the ciphertext master-recovery envelope from the
   unlocked private key and downloads `master-recovery-envelope.json`. The
   raw key is not sent anywhere. The owner gives the envelope file (never
   the key) to the operator.

4. Attach the envelope and verify completion. Setup is marked complete only
   after the owner designation, current owner-flagged identity, passphrase
   envelope, personal recovery envelope, master recovery envelope, and
   recorded agreement are all present; `verify-owner` fails closed listing
   anything missing:

   ```bash
   npm run manager:access -- attach-master <owner-firebase-uid> ./master-recovery-envelope.json
   npm run manager:access -- verify-owner <owner-firebase-uid>
   ```

5. Confirm the recorder account is untouched (still an active recorder). It
   keeps its ordinary flow: sign in with SMS MFA, fetch
   `GET /api/readings/public-key` (Bearer token, `Cache-Control: no-store`,
   complete current manager set including the designated owner), and
   verify/pin the manager fingerprints through its separate trusted channel:

   ```bash
   npm run manager:access -- verify-recorder <recorder-firebase-uid>
   ```

The master recovery key is only for exceptional owner recovery after loss
of both the cryptographic passphrase and the personal recovery key (spec
7.2). It is not used to onboard managers, reset passwords, or perform
routine administration, and ordinary platform administration gives the
operator no routine decryption authority (spec 6.6). Additional managers
are approved only by the owner through the normal owner-authorized rewrap
flow; managers cannot appoint managers.

## Legacy test company: reconcile the existing manager

For a company whose manager account and identity predate the owner model:

1. Flag the existing manager account as the designated owner (the same
   provisioning command; re-provisioning keeps existing assignments):

   ```bash
   npm run manager:access -- provision <existing-manager-firebase-uid> owner
   ```

2. Reconcile the existing identity with that designation. This fixes a
   stale `is_owner` flag on the existing current identity in place and
   captures the advance agreement if missing. It never creates a duplicate
   identity and never decrypts, re-encrypts, or rewraps session payloads,
   so retained session access is preserved; any wrap changes later go
   through the owner-authorized rewrap flow after verifying every retained
   session key. If more than one current identity exists for the account,
   reconciliation stops with an error instead of guessing.

   ```bash
   npm run manager:access -- reconcile-owner <existing-manager-firebase-uid>
   ```

3. If the identity predates owner setup, complete steps 2-4 of the fresh
   flow above (personal recovery key if absent, operator-present master
   envelope attach, verify-owner), then verify the recorder as in step 5.

## Verifying the resulting state

- `verify-owner` prints the bootstrap status (booleans, key fingerprint,
  agreement version, and any missing pieces) and records a significant
  `owner.bootstrapped` completion event only when everything is present.
- `GET /api/readings/public-key` with any authenticated Bearer token returns
  the complete current manager set with `isOwner: true` on exactly the
  designated owner, and no envelope material.
- `GET /api/auth/me` for the owner returns `isOwner: true`; for the
  recorder it returns the recorder role unchanged.
- Security events (`owner.bootstrapped`, `owner.master-recovery`,
  `owner.recovery-agreement`, `manager.onboarded`) are retained
  indefinitely as significant events and contain actor, target, action,
  outcome, and timestamp only — never secrets or plaintext.

## Tests

`npm test` covers fresh owner provisioning (completion gate, agreement
gating, master envelope attach), legacy reconciliation (stale flag fix, no
duplicates, sessions untouched, duplicate-current blocking), recorder
state preservation, security-event classification, and the client-side
initial-owner/master-envelope key material.
