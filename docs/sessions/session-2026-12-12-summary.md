# Session summary — 2026-12-12 overnight parallel implementation

## What happened, in one paragraph

The master session inventoried all open GitHub issues, worked out which were
unblocked, and ran nine implementation sub-agents concurrently — five
foundation issues in parallel, then four stacked follow-ups, then the
ReadingForm refactor on top. Every agent worked in its own git worktree on
its own branch, pushed its commits, and opened a stacked PR (#78–#86, plus
#87 for the biometric agent that stalled after pushing). CI e2e failures on
eight PRs were then fixed branch by branch (spec drift, a React StrictMode
voice bug, and a Vercel cron-plan rejection). The user merged the stack in
order (#78, #79, #80, #81, #87, then #82/#83 into their stack branches, then
#84/#85/#86 likewise), and each landing created small conflicts in the
remaining branches, which were resolved the same day. The last two landings
were created as branch-to-main PRs (#88 recorder stack, #89 unlock timeout).
At the end of the session every PR #78–#89 is merged, `main` is green, and
no PRs remain open.

## Starting point and method

- Repo: `TeaCookie/TempLog`, PWA with a Vite/React recorder client
  (`src/readings/`), an Express API (`server/`), Postgres, Firebase Auth,
  Vercel hosting (`vercel.json`), Playwright e2e (`tests/e2e/`), and node:test
  unit tests run by `npm test`.
- The user asked the master session to spawn sub-agents for as many
  concurrently-safe issues as possible, each on a new branch attached to its
  issue, each pushing commits and opening a PR, and to work overnight.
- Runtime worktree isolation was unavailable (`worktree_isolation_unavailable`),
  so the master created manual worktrees under `.worktrees/<branch>` and
  pinned each agent to one absolute path. Parallel writers never shared a
  checkout.
- File-ownership seams were frozen by the master before spawning:
  session-lifecycle server API contract for #76/#67, envelope/wrap ownership
  for #69 vs #76, security-event API for #71 vs #74, voice hook interface for
  #19 vs #67/#68.

## Issue inventory and dependency analysis

Open issues at session start spanned three families: the encrypted hourly
session lifecycle (spec #2 children), graphs/layouts (#25–#35), and account
lifecycle (#70, #30). Reading every `Blocked by` section against closed
issues gave nine unblocked issues:

- No blockers listed: #74, #72, #71, #69, #68, #67.
- Blockers all closed: #21 (blocked by #20), #19 (blocked by #3/#17/#18),
  #11 (blocked by #9).
- #76 says "blocked by #21", but #21's own text defers the server lifecycle
  model to #76 and the device key to #67, so the trio was treated as one
  seam with #76 as the foundation.

Everything downstream stayed blocked: #70/#30 on #69, #22/#23 on #76,
#35/#32 on #22, #25 on #21, #26/#28 on #25, #27/#29 on #26/#28, #34 on #28,
#33 on #11/#29, #31 on #30.

## Wave plan

| Wave | Issues | Branches | Base |
|---|---|---|---|
| 1 (parallel roots) | #76, #69, #71, #19, #11 | `issue-76-server-lifecycle`, `issue-69-envelope-v2`, `issue-71-device-registration`, `issue-19-voice-entry`, `issue-11-biometric-unlock` | `main` |
| 2 (stacked) | #67 on #76, #72 on #76, #74 on #69, #21 on #67 | `issue-67-hourly-hardening`, `issue-72-voiding`, `issue-74-unlock-timeout`, `issue-21-offline-sync` | stack branches |
| 3 (last) | #68 on #21 | `issue-68-readingform-refactor` | `#21` branch |

#68 was deliberately held until the recorder seam (#67/#21/#19) settled,
because all of them touch `src/readings/ReadingForm.tsx`.

## What each agent built

| PR | Issue | Branch | Delivered | Tests at merge |
|---|---|---|---|---|
| #78 | #76 Server lifecycle | `issue-76-server-lifecycle` | Atomic server-side creation per recorder+UTC slot, independent recording vs sync states, versioned snapshots with stale/equal rules, distinct draft/finalize/sync-complete acks, lazy finalization on the test clock, protected sweep endpoint, manager replacement hook | 44/44 |
| #79 | #19 Voice entry | `issue-19-voice-entry` | `src/readings/voice-entry.ts` continuous on-device Vosk listening, temp → product → next-row auto-advance honoring negative/skip-product, rejection sound+flash, typed-word test seam (`window.__templogVoiceTest`) | 49/49 |
| #80 | #69 Envelope v2 | `issue-69-envelope-v2` | Envelope v2 `{version, iv, ciphertext, wraps[]}` with per-manager keyIds, per-manager identity records replacing the singleton vault, designated-owner authorization, atomic rewrap operations (prepared → verified → committed), v1 rows still readable | 58/58 |
| #81 | #71 Device registration | `issue-71-device-registration` | Daily/per-device SMS binding, generalized manager SMS enrollment, device registrations + revocation UI, routine (90-day) vs significant (indefinite) security events with no-secrets rule, registration email via Resend-shaped `server/mail.ts` (failures recorded, never swallowed) | 68/68 |
| #87 | #11 Biometric unlock | `issue-11-biometric-unlock` | Opt-in per-device passkey unlock (`src/readings/biometric-unlock.ts`) releasing the admin private-key copy through the same funnel as passphrase; unsupported devices fall back to passphrase. The agent pushed its commit then stalled; the master verified tests and opened the PR | 48/48 |
| #82 | #72 Voiding | `issue-72-voiding` (on #76) | Manager void/restore of finalized cells only, unencrypted `cell_voids` + `cell_void_audit` tables, server-authoritative last-write-wins, delayed readings inherit annotations, single `src/readings/voiding.ts` filter future graphs must use | 53/53 |
| #84 | #67 Client hardening | `issue-67-hourly-hardening` (on #76) | Non-exportable AES-GCM device key in IndexedDB, encrypted versioned local snapshots (no plaintext fallbacks), frozen-contract two-step finalize, durable queued Finish, deletion only after finalize + sync-complete acks, deadline exclusion. Voice commit cherry-picked in to preserve the #19 seam | 69/69 |
| #83 | #74 Unlock timeout | `issue-74-unlock-timeout` (on #69) | 15-min idle / 8-hour absolute crypto lock clearing key material (tab switch does not lock), recovery-key rotation on use, envelope-fetch throttling+audit (10/min/account), client exponential backoff | 70/70 |
| #85 | #21 Offline close-out | `issue-21-offline-sync` (on #67) | Verification-only: no product gaps found; +7 explicit acceptance tests (offline reload survival, 64 KiB padding invariance at 0/1/25/50 rows, encryption at rest, replacement/idempotency/stale rules, wipe gating negatives) | 76/76 |
| #86 | #68 Refactor | `issue-68-readingform-refactor` (on #21) | `ReadingForm.tsx` 861 → 286 lines; presentation in `reading-form-view.tsx`, lifecycle/persistence in `use-recorder-session.ts`, trust in `use-admin-key-trust.ts`, pure cell logic in `reading-cells.ts` | 90/90 |

## CI round 1: eight PRs red, three root causes

Vercel passed on #79/#80/#81/#87 and failed on the whole #76 stack.
Browser tests failed on #78, #79, #80, #82, #83, #84, #85, #86. Reading the
CI logs (`gh run view --log-failed`) reduced everything to three causes:

1. **Spec drift after intentional behavior changes.** #76 split the old
   combined finalize response into distinct finalize and sync-complete acks,
   but `tests/e2e/readings.spec.ts` still expected `syncCompleteAck: true`
   from finalize alone, and its DB column list missed the new
   `sync_completed_at`. #69 replaced the single `wrapped_key` column with
   v2 `key_wraps` JSONB, but the spec still asserted the v1 column (and
   lowercase hex keyIds; fingerprints are uppercase).
2. **Voice entry could not start under `vite dev`.** The e2e assertion
   `Stop voice entry` timed out. Root cause: React StrictMode remounts
   effects without re-rendering, and `useVoiceEntry`'s cleanup called
   `controller.dispose()`, permanently poisoning the ref-held controller —
   `start()` then no-opped forever in dev. Production builds were
   unaffected, which is why unit tests passed. Fix: hook cleanup now calls
   `stop()` (reversible, releases mic/recognizer) instead of `dispose()`.
   The spec also had to turn skip-product back on before voice injection
   (its own manual steps had toggled it off at line 80) and scope the final
   product-history assertion with `.first()` (voice added per-cell histories).
3. **Vercel cron plan rejection** on the #76 stack — see next section.

Fixes were made on the root branches (#76, #19, #69), cherry-picked or
merged up each stack, and re-verified. After this round all ten PRs were
green. Local reproduction used a throwaway Postgres 16 cluster
(`initdb` in `$env:TEMP`, port 55432) because Docker was unavailable and the
installed local Postgres rejected the `templog/templog` credentials the
Playwright webServer expects.

## The cron problem on #78, and the move to Vercel Schedules

Where it was implemented:

- Schedule config: `crons` in `vercel.json` on the #76 branch —
  `{ "path": "/api/readings/sessions/sweep", "schedule": "*/5 * * * *" }`.
- Endpoint: `handleSweep` in `server/sessions/router.ts` (GET and POST,
  `CRON_SECRET` bearer auth, fail-closed when unset), plus lazy finalization
  on access as the precision backstop.

Why it failed: legacy Vercel Cron Jobs on the Hobby (free) plan run at most
once per day, so `*/5` was rejected at deploy time and every PR carrying
that `vercel.json` (#78, #82, #84, #85, #86) failed its Vercel check.

What "schedules" means: Vercel's replacement scheduler (public beta at the
time), documented in
[Migrating from Cron Jobs to Schedules](https://vercel.com/docs/schedules/migrate-from-cron-jobs).
Config changes from a `crons` array to a `schedules` object keyed by name;
Hobby allows one schedule every 15 minutes (Pro: every minute), optionally
with jitter instead of exact cron times. Triggering keeps the same
`Authorization: Bearer $CRON_SECRET` instance header, so the sweep endpoint
needed no auth change — only `requestMethod: "GET"` had to be stated
explicitly because schedules default to POST.

Fix applied: `vercel.json` now declares

```json
"schedules": {
  "session-finalize-sweep": {
    "schedule": "*/15 * * * *",
    "path": "/api/readings/sessions/sweep",
    "requestMethod": "GET"
  }
}
```

15 minutes is the Hobby floor; the sweep is idempotent and lazy
finalization on access covers precision. Vercel deploys have passed since.
Static schedules are created when a deployment becomes production, so the
sweep only starts running once this code is live on the production
deployment.

## Merge rounds after CI went green

The user merged in stack order. Each landing surfaced conflicts in the
next branches; each round was resolved on the branch, tested, pushed, and
re-verified in CI:

1. **#78 + #79 → main.** No action needed after the CI fixes; both were
   `MERGEABLE`/`CLEAN`.
2. **#80, #81, #87 vs new main.** #69 had rewritten the sessions router
   (wraps), manager provisioning (owner flag), readings router (identity
   endpoints), and `AdminKeySetup` (per-manager identities). Resolutions:
   union `SESSION_COLUMNS`/schema, wraps-aware snapshot storage with
   explicit `::int`/`::text` casts (Postgres could not infer CASE parameter
   types — a real 503 bug the fake-DB unit tests had hidden), dual-signature
   `provisionManager` (owner option and/or security-event recorder),
   envelope-fetch audit moved to the identity endpoint, biometric UI kept
   alongside `managerIdentityId` plumbing. A latent schema clash also
   surfaced here and was fixed in both surviving branches: #71's
   `security_events` (BIGSERIAL, outcome CHECK `success|failure`) rejected
   #74 throttle writes (`allowed`/`throttled`) depending on which schema
   ran first, returning 503s from `GET /api/readings/manager-identity`.
   Both branches now create one unified table (UUID default id, union
   columns) plus convergence ALTERs, and `writeSecurityEvent` no longer
   supplies an explicit id. #83 needed the same base merge (cascade).
3. **#82 + #83 merged into their stack branches; #84 conflicted.** #72's
   voiding had landed in `issue-76-server-lifecycle`, #84's base. Resolution
   was a test-script union in `package.json`, then clean merges up through
   #85 and #86 (one more script union). All three green again.
4. **#84 + #85 + #86 merged into their stack branches.** The master created
   the final two landings as branch-to-main PRs after resolving main into
   both heads and dry-running `git merge-tree` to prove clean merges:
   - #88 `issue-68-readingform-refactor` → main: lands #82/#84/#85/#86 in
     one PR (the stack top contains all four; the `issue-76` branch alone
     lacks the #85/#86 commits). Recorder client ported to envelope-v2
     recipients (`getUploadRecipients`, nested-envelope uploads) inside the
     #68 split; server unions lifecycle + wraps + voiding with
     `storedEnvelope` manager filtering.
   - #89 `issue-69-envelope-v2` → main: lands #83. One async
     `acceptUnlockedPrivateKey` funnel serves passphrase, recovery, and
     biometric proofs (pair verification + #74 session clock + #11 UI).
   - After #88 merged, #89 had one last tiny conflict (`package.json` test
     script union again); resolved and pushed, then merged.

## Verification performed during the session

- Unit tests after every merge round, growing with the stack: 44 (#76) →
  156 (merged recorder stack) → 168 (full union after #89's last merge).
- `npx tsc -b` clean on merged trees.
- Playwright `tests/e2e/readings.spec.ts` (2 tests) and, where relevant, the
  full e2e suite run locally against a throwaway Postgres cluster after
  the voice, recovery, schema, and final merge fixes.
- CI (`browser-test` + Vercel) re-run and confirmed green on every PR after
  every fix round; final state: no open PRs, `main` tip is the #89 merge
  (`fab8bf3` at time of writing, before this summary commit).
- `git merge-tree --write-tree` dry-runs proved both final branch landings
  conflict-free before #88/#89 were opened.

## Final state and loose ends

Merged to `main` during the session: #78 (#76), #79 (#19), #80 (#69),
#81 (#71), #82 voiding + #84 (#67) + #85 (#21) + #86 (#68) via #88, #83 (#74)
via #89, #87 (#11).

Still open (correctly blocked, now with foundations in place): #70, #30,
#22, #23, #35, #32, #25, #26, #28, #27, #29, #34, #33, #31, plus parent #2.

Loose ends worth knowing about:

- Issues #21, #67, #68, #72, #74 still show OPEN even though their code is
  on `main`: their PRs merged into stack branches, so the `Closes` keywords
  fired there instead of on `main`, and #88/#89 used "References" wording.
  They only need manual closing.
- Superseded branches can be deleted: `issue-76-server-lifecycle`,
  `issue-67-hourly-hardening`, `issue-21-offline-sync`, `issue-72-voiding`,
  `issue-74-unlock-timeout` (their content landed via #88/#89). The local
  `.worktrees/` directory (16 worktrees, including stale pre-session ones)
  is untracked local state only.
- The finalization sweep schedule takes effect on the production
  deployment; until then, lazy finalization on access is the only
  finalizer for abandoned drafts.
- Real-microphone voice input and passkey biometric unlock were verified
  by unit tests and the typed-word/authenticator test seams, not on
  physical devices in this session.
- Playwright `test-results/` artifacts are intentionally not tracked
  (one accidental commit of `test-results/.last-run.json` during a merge
  was removed in the same session).



