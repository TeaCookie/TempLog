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
   designated owner before creation. The owner's identity is admitted
   immediately (the #203 owner invariant), and creating the owner signing
   key during this setup automatically publishes directory v1 containing
   only the owner — recorders can encrypt to {owner} from this point, even
   before v1 exists.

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
   the admitted manager set including the designated owner), and
   verify/pin the manager fingerprints through its separate trusted channel:

   ```bash
   npm run manager:access -- verify-recorder <recorder-firebase-uid>
   ```

## Admitting a new manager (issue #203)

Identity creation alone never changes what recorders encrypt to: a new
manager's identity starts **unadmitted**, so recorders keep recording
against the last signed directory while onboarding completes. Admission
happens only at the owner's signed-directory publish:

1. The joiner is provisioned and completes identity setup. Their identity
   exists and unlocks normally; `GET /api/readings/public-key` is unchanged.
2. The owner publishes a signed manager directory listing the joiner
   (automatically on owner unlock when the manager set changed, or via
   the **Publish signed manager directory** button). In the same
   transaction the joiner becomes admitted — sessions recorded from then
   on wrap to them — and each admission/unadmission flip is recorded as a
   significant `manager.admission` security event. The publish must list
   the publishing owner (the owner is always admitted), and every listed
   entry must be a current identity of an active manager with a matching
   key fingerprint.
3. The owner runs the onboarding rewrap to give the joiner retained
   history. The server enforces this order: preparing an onboarding
   rewrap for an unadmitted identity is rejected with 409 (publish first),
   so no session can fall between the rewrap snapshot and post-admission
   encryption. Other rewrap kinds are unaffected (a reset manager's new
   identity is rewrapped while still unadmitted).

Removal still fails closed: deactivating the account drops the identity
from the offered set immediately, and a later publish excluding them
clears `admitted`. Multiple joiners can be batched into one publish or
admitted incrementally — neither blocks recorders. Existing recorders
need no action after a publish: the signing root is unchanged and they
pick up the new directory version automatically at their next key load.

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
   stale `is_owner` flag on the existing current identity in place (and
   marks it admitted, per the #203 owner invariant) and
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
  the admitted manager set with `isOwner: true` on exactly the designated
  owner, and no envelope material. The owner-only
  `GET /api/readings/public-key/all` returns the full current-of-active
  set (including unadmitted identities, each flagged `admitted`);
  non-owners receive 403.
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
state preservation, security-event classification, #203 admission
(directory-publish subset validation and atomic admission flips, the
owner-only full-set listing, and the publish-before-rewrap gate), and the
client-side initial-owner/master-envelope key material.
