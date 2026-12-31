# Session summary — 2026-12-31 #203 admitted manager identities, emulator + recorder-device verification, prod backfill

## What happened, in one paragraph

The user asked to implement #203 (admission at directory publish, so
creating a manager identity no longer breaks recorder key trust — the
#202 incident) per the issue body and its three comments, branching as
usual: `issue-203-admitted-manager-identities` off `main`, PR #204.
The comments amended the proposal twice — first a one-session owner
flow with additive rewraps (then explicitly superseded), then a
publish-before-rewrap gate, owner-always-admitted invariant, and
genesis auto-publish of {owner}. Implementation (`9eee2c6`) added the
`manager_identities.admitted` column with an idempotent startup
backfill (owner or listed in latest directory), subset publish
validation with transactional admission flips and `manager.admission`
audit events, an owner-only full-set listing at
`GET /api/readings/public-key/all`, and the 409 onboarding gate. CI
failed first on the readings e2e (its plain-manager identity was
correctly unadmitted) — the fixture now admits it directly
(`2897c61`) — then went green. The user had the changes loaded onto
the emulator stack and tested with the (then untracked, from the #202
session) `scripts/mock-issue202.ts`: the spectator-provisioning step
that used to break recorder trust now passes. The mock itself was
then rewritten for #203 semantics with a `publish` mode and run
through its full lifecycle on the emulator (`172869f`). A gap the
user probed — recorder-device state across an admission publish —
was closed with an e2e segment in `tests/e2e/readings.spec.ts`
(`9180c82`): a real browser recorder pins the signing root at
directory v1, records, then reloads after v2 admits a second manager
straight to trusted and re-records to both wraps. A pre-merge audit
found and fixed one narrow defect (the manager CLI never ran the
identity schema, so its identity reads would fail on a
freshly-deployed database) in `4dba83c`. The user merged PR #204
(merge commit `9c1b505`). Checking prod afterwards showed the new
column absent — the backfill runs lazily on the first authenticated
readings request and none had hit the new deployment yet — so at the
user's direction the identical ALTER + backfill statements were run
directly against the production Neon database: owner and main
manager `admitted=true`, spectator `false`, exactly matching
directory v1.

## Starting point and method

- Repo: `TeaCookie/TempLog`. `main` stood at `21ecf4c` (merge of PR
  #201, #200) at session start. The master checkout carried two
  pre-existing uncommitted items from the #202 session — a
  `package.json` line (`mock:issue202`) and the untracked
  `scripts/mock-issue202.ts` mock. Both were preserved untouched
  through the initial implementation commit (explicit path staging)
  and were only committed later, rewritten, as `172869f`.
- Spec synthesis before coding: the issue body proposed admission at
  publish, an owner-only full-set listing, a backfill from the latest
  directory, and recycling the offered set. Comment 1 added a
  one-session owner flow + additive rewrap commit; comment 2 added
  the publish-before-rewrap 409 gate for onboarding (other kinds
  ungated) and confirmed main-manager rights are unchanged; comment 3
  superseded comment 1 entirely (no one-session flow, no additive
  merge — full-set replace stays) and decided genesis: owner always
  admitted, bootstrap auto-publishes v1 = {owner}, no admit-all
  fallback. The implementation follows body + comments 2–3.
- Method: branch `issue-203-admitted-manager-identities` from `main`
  in the master checkout (not a worktree), implement, gate on
  `npm test` + `tsc -b`, push, open PR with `Closes #203`, watch CI
  to green before handoff at each user step. The emulator stack
  (app :5173/:3001 volume-mounting this checkout, db :5438, Firebase
  Auth emulator :9099) was already running from earlier sessions and
  was never rebuilt against a different tree than this checkout.

## Implementation (9eee2c6)

Server (`server/manager-identities.ts`, `server/owner-recovery.ts`,
`server/readings/router.ts`, `server/security-events.ts`):

- `manager_identities.admitted BOOLEAN NOT NULL DEFAULT FALSE`
  (in the CREATE TABLE, an `ADD COLUMN IF NOT EXISTS` for existing
  databases, and `ManagerIdentityRecord.admitted`). Rows without the
  column (test fakes) fall back to the owner invariant.
- `createManagerIdentity` admits only the designated owner;
  `reconcileLegacyOwnerIdentity` now also sets `admitted=TRUE`;
  the recovery successor is inserted admitted and its promotion at
  rewrap commit sets it too; the legacy vault migration insert in
  the router sets it TRUE.
- `offerableManagers()` filters `current ∩ active ∩ admitted`;
  new `fullSetManagers()` is the owner-view opposite.
  `GET /api/readings/public-key/all` serves the full set with an
  `admitted` flag each, owner-only (403 otherwise). The
  recorder-facing `/public-key` response shape is unchanged.
- Directory publish (`PUT /api/readings/manager-directory`):
  validation changed from equality with the offered set to subset
  validation — every entry must be a current identity of an active
  manager with matching keyId, duplicates rejected, publish must
  include the publishing owner's identity; signature and monotonic
  version checks unchanged. The directory insert, admission flips
  via `applyDirectoryAdmission` (listed → TRUE, other current →
  FALSE, owner-flagged never unadmitted), and one
  `manager.admission` security event per actual flip (new
  significant action in the taxonomy) commit in one transaction.
- Startup backfill in the readings router's `ensureSchema` (after
  the `manager_directories` CREATE): `admitted := is_owner OR
  account is designated owner OR id ∈ latest directory`, for
  `status='current'` rows. Idempotent, so re-running on later cold
  starts is a no-op in effect.
- Publish-before-rewrap gate in `prepareRewrapOperation`:
  `kind='onboarding'` with any unadmitted target → 409 naming the
  targets and directing the owner to publish first. Recovery
  (successor is `pending`, cannot be published first), reset-key
  (gap-safe either order), removal, and migration are ungated.

UI (`src/readings/AdminKeySetup.tsx`): `fetchOfferableManagers`
(directory builder) and `fetchOfferableManagersWithKeys` (reset-key
rewrap targets) read `/public-key/all`; `maybePublishDirectory`
now publishes the full set, except that with no directory yet it
publishes exactly {owner} (genesis). The migration rewrap in
`AdminReadings` deliberately stays on the admitted `/public-key`
per comment 2's "the UI targets the admitted offerable set";
`AdminLayouts` and `ManagerBackfillForm` likewise stay admitted-only.
No recorder client code changed.

Docs: `docs/runbooks/owner-bootstrap-runbook.md` gained an
"Admitting a new manager (issue #203)" section (create → publish →
rewrap sequence, gate, removal, no recorder action) and updated
verification wording.

## Tests written/updated, and the first CI failure

- `server/readings-router.test.ts`: fake gains `admitted` handling
  (insert from `is_owner`, per-identity flips, backfill no-op) and a
  third manager account. The public-key test now asserts identity
  creation leaves the offered set at {owner}; the directory test's
  exact-match expectations were rewritten to subset semantics
  (v1={owner} valid, wrong-key/owner-excluding/duplicate/bad-signature
  rejected, v2 admits with one audit event, monotonic 409 kept); a
  new end-to-end test walks a joiner through create (offered set
  unchanged) → 409 gate → publish v3 → onboarding prepare succeeds.
  The shared signing keypair moved to module scope for reuse.
- `server/manager-identities.test.ts`: fake `admitted` plumbing
  (insert value index 17, flip handler); owner-admitted /
  joiner-unadmitted assertions; the onboarding test admits via
  `applyDirectoryAdmission` before preparing; new test for flips +
  audit events + owner invariant + idempotence + gate (and that
  migration stays ungated).
- `server/onboarding-rewrap.mock.test.ts`: publish (admission)
  before the onboarding rewrap, per the new sequence.
- `server/security-events.test.ts`: `manager.admission` added to the
  significant list. `server/device-security.test.ts`: fake no-ops
  the backfill UPDATE (its absence initially failed that suite with
  503s from `ensureSchema`).
- Full suite at handoff: 503/503, `tsc -b` clean, `vite build` OK.
- Real-Postgres verification (ephemeral PG 17 container, script in
  $TEMP/muse-issue203-check): the full schema SQL applies cleanly on
  an empty database; the exact backfill statement extracted from the
  router source yields owner+main admitted / spectator / joiner
  not, in the prod shape, and exactly {owner} with no directory;
  transactional `applyDirectoryAdmission` flips and writes audit
  rows. This was a manual check, not a committed test (see gaps).
- First CI run failed only in e2e: `readings.spec.ts` expected
  `/public-key` to return `managers` but got `{error}` (503). The
  e2e manager is a plain manager, not the designated owner, so its
  UI-created identity is now correctly unadmitted. Fix (`2897c61`):
  the fixture UPDATEs that one identity to `admitted=TRUE` after
  creation (the publish-equivalent for a fixture with no owner).
  Both `browser-test` runs then passed.

## Emulator stack: loaded, incident sequence passes

The user asked to load the changes onto the emulator stack and test.
The app service volume-mounts the checkout, so
`docker compose --profile emulator up -d --build` (image rebuild +
recreate; db and Auth emulator untouched) put the #203 code live:
health OK on :5173, and `/api/readings/public-key/all`
unauthenticated returned 401 (route exists; old code would 404).

The pre-existing mock database was already in the #202 incident
shape (owner + main identities, directory v1 listing both, a
spectator identity from earlier runs, its account inactive). Running
the untracked `npm run mock:issue202` as-is: baseline TRUST OK, and
the incident step — spectator provisioned, identity present,
directory stale — **TRUST OK** (pre-#203: BROKEN). `deactivate` and
`reactivate` also TRUST OK. A direct SQL check confirmed the
mechanism: owner/main `admitted=true` (main via the backfill from
the pre-existing v1 — the migration scenario, on real data),
spectator `admitted=false`, and no `manager.admission` events (no
publish occurred). Two caveats recorded at the time: the script's
publish step built directories from the offered set (pre-#203
semantics), and the run left mock-DB state changed (spectator
toggled).

## Rewriting mock-issue202 for #203 (172869f)

The user agreed the test itself needed rewriting. Same sign-in/MFA
plumbing and recorder-check algorithm; the semantics around them
changed:

- Setup publishes from the owner full set via a shared
  `publishFullSet` helper (built on `/public-key/all`), so the main
  manager's fresh identity is admitted by the publish, not by
  creation. Header documents modes + expected verdicts; status and
  identity logs print `admitted=`.
- New `publish` mode: owner publishes the current full set
  (admits listed, unadmits the rest).
- Lifecycle demonstrated live on the emulator stack, in order:
  `setup` (TRUST OK; spectator `admitted=false`, offered set
  unchanged) → `publish` (v2 admits spectator, TRUST OK with 3) →
  `deactivate` (BROKEN as expected: stale v2 lists the inactive
  spectator, offered set excludes them — removal needs a republish)
  → `publish` (v3 excludes and unadmits, TRUST OK) → `reactivate`
  (TRUST OK, still unadmitted) → `publish` (v4 re-admits, TRUST OK).
  `security_events` shows the matching audit trail: `admitted` →
  `unadmitted` → `admitted` for the spectator uid. Mock DB left at
  v4, spectator active and admitted.
- Committed with the pre-existing `package.json` `mock:issue202`
  entry (`172869f`, +437 lines). CI green on the push.

## Recorder-device state: the gap, and the e2e segment (9180c82)

Asked whether recorder state was tested, the honest answer was
partially: pure trust decisions are unit-tested
(`key-trust-state.test.ts`, incl. #138 directory/set equality and
#135 pin persistence), crypto/canonical forms are tested, the e2e
recorder flow covers legacy full-set pinning — but no test drove a
*loaded* recorder device (pinned signing root + directory version in
localStorage, `use-admin-key-trust.ts:162`) through a publish bump.
The mock's `recorderCheck` is stateless (re-fetches the signing key
per check) and the e2e setup has no directory at all.

Fix, inside the existing heavyweight readings test (a separate test
in the same file would race its shared-DB identity assertions and
cleanup): designate the existing manager as owner in the DB, create
the signing key and directories v1/v2 entirely through the real API
(node-crypto PSS signing in the test; second manager identity
inserted in the DB, `admitted=false` asserted before v2), then a
fresh browser context as a new recorder (`recorder3@example.test`,
created via `/api/recorders`): pin the signing fingerprint at v1
(owner-root entry), record a session (wraps = {owner} only), publish
v2 admitting the second manager (DB asserts the flip), reload the
same page — "Resume session", trusted message, no fingerprint
input, version pin `2` in localStorage — edit the resumed draft and
re-record: wraps now cover owner + second manager. Segment cleanup
removes its directories/signing keys/users and resets `is_owner`;
the outer finally also gains those deletes. Local verification ran
both readings tests against an ephemeral Postgres with Playwright
spawning its own dev servers (the app container was stopped briefly
to free 5173/3001 and restarted healthy afterwards; ephemeral
container and `test-results/` removed). 27.2s for the big test.
Pushed as `9180c82`; CI green on both browser-test runs. PR body
updated to list the recorder-device e2e and the mock lifecycle.

## Pre-merge audit: existing managers, and one defect fixed (4dba83c)

Asked if it was good to merge and whether the existing manager's
flag gets set, the session audited every identity-creation site and
the acceptance list:

- Existing managers: no manual SQL needed. The startup backfill
  admits the designated owner and anyone listed in the latest
  directory (prod main manager included); it runs on the first
  readings request after deploy and is idempotent. A manager
  created after the last pre-deploy publish stays unadmitted until
  the next publish — intended. Rollback is schema-safe (additive
  column, ignored by old code).
- Defect found: `server/provision-manager.ts` (the operator CLI)
  reads identities through `IDENTITY_COLUMNS` — which now includes
  `admitted` — but never ran the identity schema (its
  `ensureOwnerRecoverySchema` only covers agreements/tombstones),
  so CLI actions (`verify-owner`, `attach-master`,
  `reconcile-owner`) would fail on a freshly deployed database
  until the web app's first readings request applied the ALTER.
  The window was created by this change widening a pre-existing
  pattern. Fixed by running `MANAGER_IDENTITY_SCHEMA_SQL` in the
  CLI startup (`4dba83c`, +4 lines); `tsc` clean, provisioning and
  owner-recovery tests pass, CI green, PR `MERGEABLE`.
- Residual gaps recorded (none blocking): (1) the backfill SQL has
  no durable automated test — fakes no-op it and a fresh-DB e2e
  cannot simulate pre-migration rows; verified manually on PG 17
  and on the emulator DB instead. (2) The UI genesis/auto-publish
  path (`maybePublishDirectory`'s {owner} filter) is untested — no
  component harness in the repo; the publish API it calls is
  tested. (3) Concurrent duplicate publishes can still race to 503
  instead of 409 (pre-existing read-then-insert pattern, now
  rollback-safe). (4) HTTP-level unadmit-on-publish is covered by
  unit tests and the emulator mock, not by a router test.

## Landing and prod flag check

The user merged PR #204 themselves: **MERGED 2026-12-31T09:57:49Z,
merge commit `9c1b505`**, checks green. Vercel production deployment
`dpl_5SkGaiUJCZCQWgYMLX1w5vUeLY2j` was created 03:57:51 MT (seconds
after the merge) and reached Ready; `/api/health` OK.

Checking prod (Neon project `green-glade-07682799` from `.neon`,
branch `main` = `br-rough-wave-bcqmc1ry`, database `neondb`, via
read-only MCP SQL — the local `.env.production.local` dump's
`DATABASE_URL` is empty, a pulled-secret artifact): the `admitted`
column **did not exist yet**. Corroboration: the deployment was
live, but no authenticated readings request had hit it — the two
`login.success` events at 09:58:00/09:58:04Z fell inside the
deployment window and were served by the old alias; health checks
don't run the readings schema; unauthenticated readings calls 401
before `ensureSchema`. Baseline prod rows at check time: owner
`nitinchincholi@gmail.com` (current, active), main manager
`ashleymwong@hotmail.com` (current, active), spectator
`shikha.kumar96@gmail.com` (current, account **inactive**); latest
directory is v1 listing exactly owner + main manager.

At the user's direction ("Run it now"), the identical statements
the app would run were executed against prod via Neon:
`ALTER TABLE ... ADD COLUMN IF NOT EXISTS admitted ...` followed by
the router's backfill UPDATE verbatim. Result, verified by two
queries: owner `admitted=true`, main manager `true`, spectator
`false`; admitted-current count 2 = directory v1 count 2, with zero
mismatches in either direction, so the recorder offered set matches
the signed directory. Side effect: the backfill's `updated_at =
NOW()` touched the 3 current identity rows. The app re-running the
same statements on its first readings request is a harmless no-op.

## Verification performed during the session

- Implementation gates at each commit: targeted suites
  (`manager-identities`, `readings-router`, onboarding mock,
  device-security, security-events, provisioning/owner-recovery),
  full `npm test` 503/503, `tsc -b` clean, `vite build` succeeds.
- Real-Postgres ephemeral checks: schema application on an empty
  DB, both backfill scenarios, transactional admission + audit
  events; later the full readings e2e (both tests) against an
  ephemeral PG with Playwright-spawned dev servers.
- Remote CI watched to green at every push (browser-test ×2 incl.
  e2e, Vercel), including after the e2e fixture fix, the recorder
  segment, and the CLI fix; final PR state `MERGEABLE`.
- Emulator stack: rebuild + health, route probe (401 not 404),
  the full rewritten mock lifecycle with TRUST OK/BROKEN verdicts
  as designed, DB flag/event inspection, app-log error scan,
  stack left healthy.
- Prod (read-only until the directed write): merge status,
  deployment identity/timing, health, table/column catalog,
  identity rows, directory membership, recent security events;
  post-write flag table plus set-equality consistency query.

## Final state and loose ends

- `main` stands at `9c1b505` (PR #204 merged) plus this summary
  commit, pushed directly per the user's instruction. The merged
  branch `issue-203-admitted-manager-identities` still exists
  locally/remotely; the master checkout was switched to `main`
  (fast-forwarded) for this summary. Working tree clean apart
  from this file.
- Prod flags are landed as above; no container/process changes
  were made to prod beyond the directed ALTER + backfill. The
  emulator stack was left running the #203 code (app restarted
  once during local e2e verification, healthy after), with the
  mock DB at directory v4 (spectator active + admitted).
- Scratch verification scripts live outside the repo in
  `$TEMP/muse-issue203-check/` (`check.mts` real-PG schema/backfill
  check, `prodcheck.mts` abandoned env-file attempt, `pr-body.md`).
- Open follow-ups, all test-coverage grade: a durable automated
  backfill test (needs a real-PG harness or a restart-style e2e);
  UI genesis/auto-publish coverage if a component harness is ever
  added; concurrent-publish 503-vs-409 (pre-existing); router-level
  unadmit-on-publish assertion. Delegated administration (#202
  Phase 2) remains explicitly out of scope, as does the
  offline-stale-recorder-device limitation noted in the issue.
- Process notes: two self-inflicted edits were caught by gates —
  literal `\n` sequences landed in three `router.ts` replacements
  (one whole endpoint commented out), caught by `tsc` and repaired
  before any test run against them; and a fake-DB off-by-one
  (`admitted` is insert value index 17, not 18), caught by the
  focused suite. The e2e lesson recurs: any test creating
  identities shares one database, so new identity-creating flows
  belong inside the existing heavyweight test or behind cleanup
  discipline, not in a parallel file.
