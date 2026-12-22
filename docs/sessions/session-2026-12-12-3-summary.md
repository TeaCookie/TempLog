# Session summary — 2026-12-12 (3) overnight workflow run

## What happened, in one paragraph

The user asked the master session to run the overnight workflow. The session
launched the saved `overnight-issues` workflow
(`.agents/workflows/overnight-issues.js`, documented in
`docs/agents/workflows.md`) with its defaults: all open issues as candidates,
a foundation-wave cap of six, and `npm test` as the unit gate. Thirty-one
agents ran: one inventory agent, six foundation (root) agents in parallel
isolated worktrees, seven stacked follow-ups on the #21 base branch, one held
refactor, fourteen CI agents, one verifier, and one synthesis agent. The run
opened fourteen PRs (#99–#112). No CI failure reproduced on any branch, so
the CI wave made no edits. The user landed the foundations on `main` first
(#99, #100, #102, #104, #103, #101), then merged the stacked PRs one by one
into their stack base branches (#105–#111 into the #21 branch, #112 into the
#34 branch). Almost every landing created conflicts in the next branches;
the master session resolved each round on the owning branch, tested, and
pushed. At the end of the session `main` was merged into the stack branch
and the final branch-to-main landing was opened as #113 (mergeable, browser
tests green; Vercel preview builds rate-limited). This summary rides that
PR.

## Starting point and method

- Repo: `TeaCookie/TempLog`. This session follows
  `docs/sessions/session-2026-12-12-2-summary.md` (session 12-12 (2)): the foundations
  from sessions (1) and (2) are already on `main`, including #67, #22, #30,
  #72, #74, #76, #69, #71, #19, and #11. Still open at session start: #23,
  #32, #35 (blocked by #22 in session (2), now unblocked), #31 (on #30), the
  graph chain #25 → #26/#28 → #27/#29/#34 and #33 on #29, #68, #70, and
  parent spec #2. Issue #21 also still showed OPEN even though session (2)
  had landed a first implementation via #96.
- The saved workflow pattern is: inventory and dependency analysis →
  foundation issues in parallel worktrees → stacked follow-ups on their base
  branches → held refactors last → CI fix rounds on the owning branches →
  verified merge order. Every child pushes its branch and opens a PR;
  merging stays the user's step.
- Each implementation agent worked only in its assigned worktree under
  `.worktrees/<branch>`, pushed its branch, and opened a PR with summary,
  contract adherence, exact test results, honest deviations, and a
  `Closes #<issue>` line.

## Issue inventory and dependency analysis

The inventory agent read every open issue body and blocker state:

- Roots (unblocked foundations): #21 (blocked only by closed #20), #23
  (#76 and #22 closed), #31 (#15 and #30 closed), #32 (#4/#14/#15/#22
  closed), #35 (#22 closed), #70 (blocker named as text, matched to closed
  #69).
- Stacked on the #21 root: #25 (on #21), #26 (on #25), #27 (on #26), #28
  (on #25), #29 (on #28), #33 (on #29 plus closed #5/#11), #34 (on #28).
- Held: #68, the `ReadingForm.tsx` refactor, run last because it also
  touches files owned by root #21.
- Not run: parent spec #2 (a spec, not an implementation slice).

One discovery shaped the run: the #21 root agent found that session (2)'s
#96 extraction had merged into the #67 branch *after* #67 reached `main`, so
it never landed on `main` and #21 stayed open. The new #21 branch re-landed
the same extraction adapted to the current hook shape.

## Wave plan

| Wave | Issues | Branches | Base |
|---|---|---|---|
| 1 (parallel roots) | #21, #23, #31, #32, #35, #70 | `issue-21-offline-use-encrypted-queue-draft-sync`, `issue-23-late-uploads-fresh-sms-sign-in`, `issue-31-disable-reset-account-bulk-revert-uploads`, `issue-32-daily-assignment-hourly-reminder-follow-up`, `issue-35-delete-data-after-90-days`, `issue-70-exceptional-owner-recovery-master-recovery-key` | `main` |
| 2 (stacked) | #25, #26, #27, #28, #29, #33, #34 | `issue-25-day-graph-chosen-row-exact-view`, `issue-26-hourly-view-and-gaps`, `issue-27-history-graph-up-to-90-days`, `issue-28-versioned-layouts-door-ids-housing`, `issue-29-unit-types-highlighted-limits`, `issue-33-new-upload-alert-out-of-range-counts`, `issue-34-data-export` | `#21` branch |
| 3 (last) | #68 held refactor | `issue-68-refactor` | `#34` branch |

Note on #32/#33: the #32 root branch (`issue-32-…`) also implemented the
#33 new-upload alert and its PR (#104) closes #33, so #33 was implemented
twice — once on the #32 branch and once as the stacked #33 (#107). The
final landing deduplicates them (see Merge rounds).

## What each agent built

| PR | Issue | Branch | Delivered | Tests |
|---|---|---|---|---|
| #99 | #21 Offline queue and draft sync | base `main` | Encrypted offline queue (`commitLocalCells`/`queueLocalFinish`), 2 s debounce + 60 s heartbeat sync, wipe only after finalize and sync-complete acks; 64 KiB padding untouched | 191 pass |
| #100 | #70 Owner recovery | base `main` | Offline operator seam, successor promote/retire only at verified recovery commit, agreement-gated provisioning, company-deletion tombstone purge seam | 194 pass |
| #101 | #35 Retention 90 days | base `main` | Single `server/retention.ts` (90 days from hour slot), restore-purge gate (`npm run admin:restore-purge`) failing closed | 195 pass |
| #102 | #23 Late uploads, fresh SMS | base `main` | Same retention constant consumed by the sessions router guards; delayed sync accepted until purge, disabled recorders rejected, immutability after sync-complete | 194 pass |
| #103 | #31 Disable/reset, bulk revert | base `main` | Disable ends all sessions and resets password/phone; per-session bulk revert since a chosen time with undo | 192 pass |
| #104 | #32 assignment + #33 alert | base `main` | Daily assignment + hourly/follow-up reminders; generic new-upload push to managers, background bundle, device-local out-of-range counts for opted-in managers | 204 pass |
| #105 | #26 Hourly view and gaps | base `#21` | Latest-per-slot hourly series (two recorders + corrections), gap vs empty distinguished, voided faded | 200 pass |
| #106 | #29 Unit types and limits | base `#21` | Encrypted unit-types config with temp/product limits per door, out-of-range highlighting and counts behind a door-resolver seam | 203 pass |
| #107 | #33 New-upload alert (stack copy) | base `#21` | Second #33 implementation: owner-scoped subscriptions, background bundle gating, device-local counting | 212 pass |
| #108 | #28 Layouts, door IDs, housing | base `#21` | Versioned encrypted layouts with permanent door/housing IDs, effective-date row→door resolution, manager-only append-only store | 206 pass |
| #109 | #27 History graph 90 days | base `#21` | Ranged manager session list clamped to the retention window, history graph over up to 90 days | 205 pass |
| #110 | #25 Day graph, exact view | base `#21` | One row, one UTC day: every temp/product reading from both recorders merged and attributed, voided flagged uncounted | 198 pass |
| #111 | #34 Data export | base `#21` | Client-side CSV/JSON export from decrypted payloads (value, time, row, door, voided/counted); nothing sent to the server | 201 pass |
| #112 | #68 ReadingForm refactor | base `#34` | `ReadingForm.tsx` 269 → 135 lines; entry and voice extracted into focused hooks; no behavior change | 206 pass |

## CI wave: no failures reproduced

All fourteen CI agents found their PRs green at current HEADs — both the
push and pull-request `browser-test` runs passing, plus Vercel at that time
— and made no edits. Two local-only flakes were classified, not fixed then:
a one-off 202-pass/1-fail on #106 (later root-caused, see Merge rounds) and
a local Windows fetch failure on #112 in an untouched file. Local Playwright
e2e was not run for most branches (needs the full DB stack); remote CI ran
it and passed everywhere.

## Verification and merge order (verifier wave)

The verifier checked GitHub live and simulated sequential landings:

- All fourteen PRs `MERGEABLE`/`CLEAN` with all checks passing at run end;
  nothing was merged by the workflow itself.
- Foundations land clean in this order, merge commits: #99 → #100 → #102 →
  #104 → #103 → #101 (simulation-verified, no branch is top-only).
- Predicted sequential conflicts (all later observed): retention
  add/add across #23/#27/#35 (`server/retention.ts` written three times),
  `package.json` test-list conflicts on nearly every later PR, appended
  tests in `server/sessions.test.ts` (#23/#25/#27/#31/#35), and the
  #32/#33 push deduplication between #104 and #107.
- Stacked PRs: after #99 lands, retarget each to `main` and merge in any
  order (each is one commit on #21), then #112 last. The user instead
  merged them sequentially into their stack base branches, which is equally
  valid and integrates siblings incrementally; each landing then created
  conflicts in the remaining siblings, resolved round by round below.

## Merge rounds after the run

The user merged #99, #100, and #102 to `main`, then reported conflicts on
#104, #103, and #101. Each round below was: merge the new base into the
branch, resolve, `npm test` + `npx tsc -b`, push, verify on GitHub.

1. **#104 (#32/#33) vs new `main`.** Only `package.json`: union of the
   master-recovery test (from #100) and the push tests. 222 tests pass.
2. **#103 (#31) vs new `main`.** Only `server/sessions.test.ts`: both
   appended test sets kept, plus one semantic fix — the #23
   disabled-account test expected 403, but #31 disable now ends sessions,
   so the correct result is 401 (five assertions updated). 210 tests pass.
3. **#101 (#35) vs new `main`.** Six files including the retention
   add/add. The two `retention.ts` copies were identical apart from
   comments, so the #35 copy (and its 7-test superset) won; the sessions
   router kept the #23 version (expired-slot guards are stronger; purge
   middleware and sweep already matched); both appended test sets, the
   `admin:restore-purge` script, and both deleted-company sections of the
   restore runbook were unioned. 211 tests pass.
4. **#104 lands → #103 conflicts again.** Only `src/main.tsx`: both the
   disable-recorder form (#31) and the daily-assignment form (#32) kept.
   227 tests pass. One `browser-test` run failed on a readings e2e sync
   timeout; the same commit passed in the other run, and a rerun of the
   failed job passed — classified as a flake.
5. **#105 and #106 into the #21 base.** #106 conflicted in `package.json`
   (hourly-view + unit-types tests) and the `AdminReadings.tsx` imports
   (both kept). Testing exposed the #106 flake's root cause: the
   unit-types secrecy test searched random base64url ciphertext for the
   short strings `-25`/`-18`, which appear by chance in about half of
   87 KB ciphertexts. The check now uses the JSON-number forms `:-25` /
   `:-18`, which cannot occur inside base64url text. 212 tests pass.
6. **#107 into the #21 base.** `package.json` union (push + hourly +
   unit-types tests); `AdminKeySetup.tsx` keeps the background-decryption
   panel, the unit-types admin, and the readings list with its limits
   config. 233 tests pass.
7. **#108 into the #21 base.** Test-list and import unions, both admin
   panels mounted, layout annotation/housing groups kept alongside
   out-of-range counts, and #29 highlighting wired to the #28 layouts
   (`resolveRowDoor`) inside `AdminReadings`, so door resolution works
   without a caller-supplied resolver. 227 tests pass; a second round
   after #107 landed re-unioned `package.json` and the panels (248 tests).
8. **#109, #110, #111 rounds.** #109: test/import unions only; the ranged
   list auto-merged with the push arrival hook (262 tests). #110: day
   graph unioned with hourly view, layouts, and highlighting in
   `AdminReadings.tsx` and `style.css` (255 tests), then a second round
   after #109 landed unioned `package.json` and `server/sessions.test.ts`
   (both appended tests kept; 269 tests). #111: import/test unions
   (258 tests), second round kept export buttons beside `HistoryGraph`
   (272 tests), third round after #110 landed touched only
   `package.json` (279 tests). Export door IDs keep the documented
   row-number fallback: the export door map is row-only while layouts are
   effective-dated, so per-session wiring would need a wider export API.
9. **#112 into the #34 base.** Only `package.json`: `reading-entry.test.ts`
   kept with the full stack list. 284 tests pass.
10. **#101 round two.** After #103 and #104 landed on `main`, #101
    conflicted again in `package.json` (push tests + restore-purge script)
    and `server/sessions.test.ts` (#35 retention test beside #31/#23
    tests, 401 expectations intact). 233 tests pass.
11. **Final stack-to-`main` merge (#113).** With every PR merged into its
    base, `main` still lacked the stack (the #34 branch was 26 commits
    ahead). `main` was merged into `issue-34-data-export` (`4362c74`) and
    resolved: retention keeps the `main` (#35) implementation and its
    restore gate, with #27's ranged-list clamp kept on
    `sessionRetentionWindow`; the duplicated #33 push files keep the
    `main` (#104) implementation — the #107 copies of the service worker,
    push router, push-proof UI, and background-decryption modules were
    dropped, while the #107-only `server/push-new-upload.test.ts` was
    kept and passes 9/9 against the `main` router after exporting the
    `PushSubscription` type; one duplicated background-enrollment helper
    pair was removed from `AdminKeySetup.tsx`; admin views union
    everything (bulk revert beside day/history/hourly views and export).
    Gates on the merged tree: 311 tests pass, `tsc -b` clean, build
    passes. Opened as #113; GitHub reports `MERGEABLE` with both
    `browser-test` runs passing (including Playwright e2e on the fully
    merged tree).

From #105 onward, Vercel preview checks fail only with "Deployment rate
limited — retry in 24 hours" (build-rate-limit). The session's many preview
builds exhausted the quota; `browser-test` is unaffected and green. PRs
show `MERGEABLE`/`UNSTABLE` for that check alone.

## Verification performed during the session

- Per-agent gates in each worktree: `npm test` counts in the table above
  (191–212 at open, growing as stacks merged), `npx tsc -b` clean, and
  `npm run build` passing where run.
- Remote CI on every PR: `browser-test` (npm ci, npm test, build,
  Playwright e2e) passed twice per PR (push and pull-request events),
  including every merged tree in the rounds above (222 → 311 tests as the
  union grows). Vercel passed until the rate limit in round 8 above.
- Local Playwright e2e was not run (needs the full DB stack); remote CI
  e2e passed on every PR, including the final merged tree in #113.
- No live Postgres/Firebase verification ran for the retention purge,
  owner recovery, or push delivery paths; all used the repo's fake-DB and
  harness suites. A disposable-database run remains advisable for the
  restore-purge gate before relying on it in production.
- The verifier's `git merge-tree` simulations and pairwise conflict
  matrix decided the merge order before any landing; every later round
  re-verified with `git merge-tree` against the then-current base.

## Final state and loose ends

Merged to `main` during the session: foundations #99 (#21), #100 (#70),
#102 (#23), #104 (#32/#33), #103 (#31), #101 (#35). Merged into stack
bases: #105 (#26), #106 (#29), #107 (#33 stack copy), #108 (#28), #109
(#27), #110 (#25), #111 (#34) into the #21 branch, and #112 (#68) into the
#34 branch. The complete stack then sat on `issue-34-data-export`, landed
toward `main` by #113 (open at the time of writing, mergeable, browser
tests green). No other PRs remain open.

Still open at the time of writing: #25, #26, #27, #28, #29, #34, #68 (their
code reaches `main` with #113; their `Closes` keywords fired on stack
branches, so they need manual closing after an acceptance check, or
closing keywords added to #113 before it merges), #32 (implemented by
#104 on `main`, which closed #33 only — needs a manual close), and parent
spec #2 (open by design).

Loose ends worth knowing about:

- #33 was implemented twice (#104 on `main`, #107 on the stack). The final
  merge keeps the #104 implementation; #107-only behavior (owner-scoped
  subscription targeting via `owner_uid`/`background_opt_in`) was dropped
  in favor of #104's assignment/enrollment model. Both implementations'
  acceptance tests pass against the survivor (the #107 test file was kept
  and adapted only by exporting a type).
- #27's retention subset (DB-NOW() delete in the sessions router) was
  superseded by #35's `purgeExpiredSessions` with the injected clock; only
  the ranged-list clamp was ported.
- Vercel preview builds are rate-limited until the quota resets (retry in
  24 hours per Vercel, or upgrade). This blocks only the Vercel check.
- Superseded branches can be deleted after #113 merges: the fourteen
  `issue-…` branches for #99–#112 plus `issue-34-data-export`. The local
  `.worktrees/` directory is untracked local state only.
- Playwright e2e results here are remote-CI only; no physical-device,
  live-Postgres, or real push-provider verification happened in this
  session.


