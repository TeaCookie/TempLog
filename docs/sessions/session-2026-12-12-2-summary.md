# Session summary — 2026-12-12 (2) overnight workflow run

## What happened, in one paragraph

The user asked the master session to run the overnight workflow. The session
launched the saved `overnight-issues` workflow
(`.agents/workflows/overnight-issues.js`, documented in
`docs/agents/workflows.md`) with its defaults: all open issues as candidates,
a foundation-wave cap of six, and `npm test` as the unit gate. Nineteen
agents ran: one inventory agent, five foundation (root) agents in parallel
isolated worktrees, two stacked follow-ups, one held refactor, eight CI
agents, one verifier, and one synthesis agent. The run opened eight PRs
(#91–#98). One root agent (#30) hung twice on a spinning test worker and was
woken by killing that worker; it then fixed its own fake-database bug and
finished. No CI failure reproduced on any branch, so the CI wave made no
edits. The user then merged the stack; merging `main` at each step created
conflicts on #95 and #92, which the master session resolved, tested, and
pushed. At the end of the session every PR #91–#98 is merged, no PRs remain
open, and `main` is green.

## Starting point and method

- Repo: `TeaCookie/TempLog`. This session follows
  `docs/sessions/session-2026-12-12-summary.md` (session 12-12 (1)): the foundations
  from that session (#76 server lifecycle, #69 envelope v2, #71 device
  registration, #19 voice, #11 biometric) are already on `main`, as are the
  first implementations of #67, #72, #74, #21, and #68 via the #88/#89 stack
  landings. Those issues stayed OPEN because their `Closes` keywords fired on
  stack branches, not on `main`.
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

- Roots (unblocked foundations): #67 (no Blocked-by section; parent #20 and
  #76 closed — the client half of the #76 seam), #22 (blocked only by closed
  #76), #30 (blocked only by closed #69), #72 (no Blocked-by section), #74
  (no Blocked-by section; #69 closed).
- Stacked: #21 on #67 (blocked only by closed #20; defers encrypted
  persistence and versioned sync to #67), #70 on #74 (blocker named as text,
  inferred as closed #69).
- Held: #68, the broad `ReadingForm.tsx` refactor, run last because #67 and
  #21 also touch that file.
- Not run (still blocked at inventory time): #23, #32, #35 on #22; #31 on
  #30; #25 on #21, then #26/#28 on #25, #27 on #26, #29 on #28, #33 on #29,
  #34 on #28; parent spec #2 not classified. No PRs were open at inventory
  time.

Most root contracts were marked REVERIFY-ON-MAIN: #67, #72, #74, #21, and
#68 implementations already existed on `main` from session 12-12 (1), so each
agent first diffed the remaining acceptance criteria against `main` and
closed only the genuine gaps. Unresolved inventory notes included the
#76↔#21/#67 circular seam (resolved as: #76 server half frozen, #67 root
client half, #21 stacked), missing Blocked-by sections on #67/#68/#72/#74,
and the non-numeric #70 blocker.

## Wave plan

| Wave | Issues | Branches | Base |
|---|---|---|---|
| 1 (parallel roots) | #72, #22, #74, #67, #30 | `issue-72-manager-voiding-of-finalized-measurements`, `issue-22-finalize-sessions-at-the-deadline`, `issue-74-crypto-unlock-timeout-and-recovery-rotation`, `issue-67-harden-hourly-session-recovery`, `issue-30-reversible-reverts-of-session-row-or-cell` | `main` |
| 2 (stacked) | #21 on #67, #70 on #74 | `issue-21-offline-use-encrypted-queue-and-padded-draft-sync`, `issue-70-exceptional-owner-recovery-master-key` | their root branches |
| 3 (last) | #68 held refactor | `issue-68-refactor` | `#70` branch (stack top) |

## What each agent built

| PR | Issue | Branch | Delivered | Tests |
|---|---|---|---|---|
| #91 | #72 Manager voiding | base `main` | Re-verification on `main` (feature landed in session 1 via #82/#88) plus one fix: no-op void writes no longer upsert `cell_voids`, so `updated_by` attribution stays with the last actual changer; voiding tests for attribution, draft/recorder/404/400 cases | 168 pass |
| #92 | #22 Deadline finalization | base `main` | Exact-deadline boundary test for the existing sweep (not finalized 1 ms before, finalized at `hour_slot + 2h` UTC, idempotent, client deadline ignored, future slot rejected); client deadline helpers (`deadlineFromHourSlot`, `isEntryClosedAtDeadline`, `serverFinalized`, `entryAllowed`, `reconnectFinalizationAction`) wired into the recorder hook | 173 pass |
| #93 | #74 Unlock timeout | base `main` | Re-verification on `main` (landed in session 1 via #83/#89) plus fixes: `event_class` now populated for envelope-fetch (routine) and recovery rotation (significant), 90-day purge treats legacy NULL-class rows as routine, `AdminKeySetup` first-setup stale-key bug fixed, biometric unlock shares the exponential backoff | 168 pass |
| #94 | #67 Session recovery hardening | base `main` | Remaining gaps after #88: server records the active recorder sign-in stamp (`active_recorder_auth_time`) and `requireUser` re-checks it per request, so a Firebase take-over actually revokes the prior device (401, managers exempt, NULL grandfathered); client reload reconciliation, stale/conflict sync pause, cross-tab commit guard | 175 pass |
| #95 | #30 Reversible reverts | base `main` | Full revert semantics on the existing manager-replacement endpoint: finalized-only, scoped to session/row/cell, atomic ciphertext/iv/wraps swap in one transaction, prior envelope retained in `session_reverts` for LIFO undo as a new bumped version, rejected attempts audited, `GET /:id/reverts` audit without ciphertext; client re-encrypts v2 wraps for all managers; admin UI controls | 175 pass |
| #96 | #21 Offline sync | base `issue-67…` branch | Behavior-preserving seam extraction on top of #67: pure offline queue transitions and sync debounce/heartbeat constants, wipe still gated on finalize + sync-complete acks | 179 pass |
| #97 | #70 Owner recovery | base `issue-74…` branch | Exceptional owner recovery: exact retained-session scope and agreement gate, successor identity with promote-and-retire at verified commit, company deletion with tombstone and restore-time purge, offline master-recovery wrap builder | 180 pass |
| #98 | #68 ReadingForm refactor | base `issue-70…` branch | `ReadingForm.tsx` 290 → 135 lines (composition only); entry state/handlers and voice queue extracted into focused hooks; no behavior, markup, or status-string changes | 185 pass |

## The hanging #30 agent: diagnosis and recovery

The #30 root agent (workflow agent 4 of 6 at that point) stalled while the
other four roots finished. Investigation from the master session showed:

- The agent was parked in `running` state with no log writes for ~20
  minutes. Its last action was a backgrounded `npm test` in the #30 worktree
  (started 18:04). Its turn had already completed; it was waiting for that
  background result, and workflow children have no wall-clock deadline.
- The test tree was still alive: a `server/sessions.test.ts` worker process
  had burned 1449 CPU-seconds and was spinning at one full core (8.0 CPU
  seconds in an 8-second sample). No literal `while` loop exists in the new
  router code, so the spin sat in the new revert tests or their fake
  database. The worktree held five uncommitted files (+1038/−32), no commit,
  no pushed branch, and no PR.
- With the user's approval (`Yes go ahead`), the master killed the worker
  tree (verified command lines first). The agent woke at once and reran a
  focused two-file test — and the same worker spun again (~74 CPU-seconds in
  ~71 wall seconds). Killing it a second time woke the agent again.
- The agent then found the fault itself: fake-database row aliasing (rows
  handed out by reference, so a snapshot mutated the stored prior envelope).
  It fixed this by snapshotting the prior envelope before the UPDATE in the
  router and copying on lock in the fake, after which the touched files pass
  20/20 and the full suite passes 175/175.

Lesson recorded: a child foreground/background shell command with no timeout
can park a workflow agent indefinitely when the command itself spins. The
master could not message the workflow child (`subagent_send_message` was
rejected); killing the spinning worker was the wake mechanism, and the
agent's own tool output showed it the failure.

## CI wave: no failures reproduced

All eight CI agents found their PRs already green at current HEADs — both
the push and pull-request `browser-test` runs passing, plus Vercel — and
made no edits, commits, or pushes. Classifications recorded: #91 and #96
stale dispatches (#91 likely fixed by its own `2bad00e` commit), #93's prior
failure already addressed by its `2af4e0c` fix commit, #94's fix already
pushed before its CI agent ran (or transient), and #92/#95/#97/#98 green
with nothing to classify (#98 finished during inspection). No descendant
propagation was needed anywhere.

## Verification and merge order (verifier wave)

The verifier checked GitHub live, not child summaries:

- All eight PRs `MERGEABLE`/`CLEAN` with all checks passing; every branch
  merges clean against `main` (`46fe69c`) individually via `git merge-tree`.
- Foundations are **not** any-order clean sequentially: #92↔#94 conflict in
  the three recorder files, #92↔#95 and #94↔#95 in `server/sessions.test.ts`,
  #97/#98 against #94 in `server/app.ts` and against #95 in
  `rewrap-client.ts`.
- Recommended landing order (merge commits, retargeting each stacked PR to
  `main` at its step): #91 → #93 → #97 → #98 → #92 (simulation-verified
  clean), then update/resolve #94, merge resolved #94 into #96's branch and
  resolve, then update/resolve #95. Under merge-commit landings no branch is
  top-only. Squash caveat: if squash-merged, #70/#74 content must land via
  #98 (the stack top) merged directly to `main`.

## Merge rounds after the run

The user merged the stack in stages: #91, #93, and #94 landed on `main`
(merge commits `d3e49c7`, `137da1e`, `81bdcd5`); #96 merged into the #67
branch, #98 into the #70 branch, and #97 into the #74 branch
(`a563aa4`), their content reaching `main` through those bases. Two landings
then needed conflict work by the master session:

1. **#95 (#30) vs new `main`.** Merging `main` (then containing #91/#93/#94)
   into `issue-30-reversible-reverts-of-session-row-or-cell` conflicted in
   one place: the fake database in `server/sessions.test.ts`. Resolution was
   a union — the #30 side counts `security_events` inserts, the `main` side
   records recorder sign-in stamps (`active_recorder_auth_time`); dropping
   either breaks the other's tests. Local gates on the merged tree: 182
   tests pass, `tsc -b` clean, build passes. Committed as `a3c186b`, pushed;
   GitHub reported `MERGEABLE`/`CLEAN` with all checks green. The user
   merged it (`081700e`).
2. **#92 (#22) vs new `main`.** Merging `main` (then also containing #95)
   into `issue-22-finalize-sessions-at-the-deadline` conflicted in four
   files. Resolutions, all unions: `recorder-session-state.ts` import union;
   `use-recorder-session.ts` keeps the `main` side's `reconcileLoadedSession`
   on the load path (it subsumes #22's reconnect-finalization cases and adds
   the 401-revoked and 403-other-device cases), and the sync path pauses a
   sync-blocked version first, then still runs #22's nothing-pending
   finalization reconciliation; `session-sync.test.ts` and
   `server/sessions.test.ts` keep both sides' appended tests (#22 deadline
   tests alongside #67 conflict-code and #30 revert tests). Local gates:
   focused files 39/39, full suite 187/187, `tsc -b` clean, build passes.
   Committed as `cd8dcc2`, pushed; GitHub reported `MERGEABLE`/`CLEAN` with
   all checks green. The user merged it (`3820317`, `main` tip at the time
   of writing, before this summary commit).

## Verification performed during the session

- Per-agent gates in each worktree: `npm test` counts in the table above
  (168 → 185 as the stacks grow), `npx tsc -b` clean, and `npm run build`
  passing where run (#22's local build was skipped for its Vosk prebuild
  download; remote CI built it).
- Remote CI on every PR: `browser-test` (npm ci, npm test, build, Playwright
  e2e) passed twice per PR (push and pull-request events), plus both Vercel
  checks. This includes the merged trees for #95 (182 tests) and #92 (187
  tests) after conflict resolution.
- Local Playwright e2e was not run for most PRs (needs the full DB stack);
  #68's local attempt failed on local Postgres credentials
  (`/api/health` 503), documented in #98. Remote CI e2e passed regardless.
- No live Postgres/Firebase integration ran for #30's transaction path or
  #70's recovery flow; both used the repo's fake-DB suites. A disposable
  database run remains advisable for #30 before relying on it in production.
- The verifier's `git merge-tree` simulations and pairwise conflict matrix
  (above) decided the merge order before any landing.

## Final state and loose ends

Merged to `main` during the session: #91 (#72), #93 (#74), #94 (#67),
#95 (#30), #92 (#22), and via their stack bases #96 (#21), #97 (#70),
#98 (#68). No PRs remain open.

Still open, correctly blocked at session start but now unblocked by these
landings: #23, #32, #35 (were blocked by #22), #31 (was blocked by #30), and
the graph chain #25 → #26 → #27, #25 → #28 → #29 → #33, #28 → #34, plus
parent spec #2. #25's blocker #21 is in the next bullet.

Loose ends worth knowing about:

- Issues #21, #68, and #70 still show OPEN even though their code is on
  `main`: their PRs merged into stack branches, so the `Closes` keywords
  fired there instead of on `main` — the same loose end as session 12-12 (1).
  They need manual closing after an acceptance check. #21 staying open also
  keeps #25 (#26/#28 chain) formally blocked.
- Superseded branches can be deleted: the eight `issue-…` branches for
  #91–#98. The local `.worktrees/` directory is untracked local state only.
- #22 deviation retained: the manager list endpoint is not eagerly
  lazy-finalized, so it can lag the sweep by up to 15 minutes.
- #67 residual: the recorder sign-in stamp is SMS `auth_time` in seconds, so
  two sign-ins within the same second on different devices share a stamp.
- #70 deviation retained: physical destruction of the offline master key is
  operator-attested only; the server cannot destroy an offline key itself.
- Playwright e2e results here are remote-CI only; no physical-device or
  live-Postgres verification happened in this session.

