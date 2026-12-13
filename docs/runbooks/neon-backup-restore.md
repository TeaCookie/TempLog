# Neon backup and restore runbook

Provider-managed backup and disaster recovery for the TempLog Neon Postgres
database on Vercel. TempLog builds no custom snapshot, backup-copy rotation,
or backup-allocation subsystem. Policy source: spec Sections 9.2 and 12.1
(`docs/templog-encrypted-hourly-session-spec/`), issue #73.

Status: restore procedure verified by test on 2026-12-12. Disaster recovery
is covered only within the limits recorded below.

## Neon plan settings (verified 2026-12-12)

| Setting | Value |
|---|---|
| Plan | Free (organization plan) |
| Project | `templog` (`green-glade-07682799`), `aws-us-east-1`, Postgres 17 |
| Production branch | `main` (`br-rough-wave-bcqmc1ry`), default branch |
| PITR (history) window | 6 hours (`history_retention_seconds` = 21600), Free plan maximum, 1 GB change-history cap |
| Backup retention | The PITR history window only. No point-in-time restore exists for points older than 6 hours on this plan |
| Branch protection | Off. Protected branches require a paid plan; not available on Free |
| IP allow list | Empty (any IP with valid credentials) |
| Organization MFA | Not required (`require_mfa: false`) — accepted solo-operator risk, revisit if operators are added |
| Authorized operator | The sole organization/project admin (the operator). Restore actions are restricted to this operator |
| Production table size | About 31 MB logical size on `main` |

Access-control notes:

- The application `DATABASE_URL` Postgres credential cannot call the Neon
  API, so it cannot delete the branch or its PITR history through Neon. It
  can destroy live data with SQL; recovery from that is a restore to a point
  before the loss, inside the 6-hour window.
- The agent/operator Neon API key is account-wide admin. It can delete
  branches and projects. Never commit it. On this machine it is stored only
  in the user environment variable `NEON_API_KEY`. Branch protection on a
  paid plan is the mitigation to adopt at upgrade time.
- If compromise is suspected, rotate the Neon role password and the Vercel
  `DATABASE_URL` secret, not only the restored branch.

## Recovery objectives

- RPO: 6 hours, accepted for now on 2026-12-12. The spec target of 24 hours
  is still pending and needs a paid plan (Launch default history is 1 day).
- RTO: 4-hour target. Measured branch-create + purge + verify time in the
  2026-12-12 test was about 71 seconds, excluding human decision time and
  the production cutover.

## Restore procedure

1. Pick a restore timestamp inside the 6-hour PITR window, before the loss
   event. Points older than 6 hours cannot be restored on the Free plan.
2. Create the recovered branch (direct, non-pooled connection for admin work):

   ```bash
   neon branches create --name restore-YYYYMMDD-HHMM --parent <ISO_TIMESTAMP> --no-secrets
   neon connection-string --branch restore-YYYYMMDD-HHMM
   ```

3. Record baseline counts per table on the restored branch.
4. Purge before the restored database serves traffic:
   - Expired sessions (90-day retention, measured from the hour slot):

     ```sql
     DELETE FROM sessions WHERE hour_slot < NOW() - INTERVAL '90 days';
     ```

     Run only if the `sessions` table exists. This is the same statement the
     app runs in `enforceRetention` (`server/sessions/router.ts`).
   - Deleted companies (issue #70): if the `company_tombstones` table exists
     and contains the single-company tombstone (`templog-single-company`),
     the restored backup predates company deletion. Purge before serving
     traffic by running `purgeTombstonedCompanyData` from
     `server/owner-recovery.ts`, or equivalently:

     ```sql
     DELETE FROM sessions WHERE EXISTS (
       SELECT 1 FROM company_tombstones WHERE company_id = 'templog-single-company'
     );
     ```

     Company deletion also clears and retires identity recovery material;
     the purge reapplies that too. Recovery material destroyed offline by
     the operator cannot be restored from the database backup.
5. Verify: expired-session count is 0, remaining counts match expectations,
   and fresh sessions remain.
6. Cut over: point Vercel Production `DATABASE_URL` at the restored
   branch's pooled URL (`neon env pull` writes `DATABASE_URL` and
   `DATABASE_URL_UNPOOLED`), redeploy, and smoke-test sign-in and record
   storage. Keep the old branch until the restored branch is verified.
   Writes diverge after cutover, so reverting means switching the env var
   back before new writes accumulate.
7. Clean up: delete the faulty branch after a stable period. Rotate
   credentials if compromise caused the loss.

## Quarterly restore test

- Cadence: quarterly. First test 2026-12-12, next due 2027-03-12.
- Owner: the sole authorized operator.
- Procedure: steps 2–5 above on a disposable branch (use `--expires-at`
  as a safety expiry), then delete the branch and confirm only `main`
  remains. The restore point must be inside the current 6-hour window.
- Evidence: one file per test in `docs/runbooks/restore-tests/`.

## Test evidence

- [2026-12-12 restore test](restore-tests/2026-12-12.md) — passed, with the
  synthetic-fixture and tombstone caveats recorded there.

## Limits and decisions log

- 2026-12-12: 6-hour RPO accepted for now; 24-hour target deferred to a
  paid-plan decision.
- 2026-12-12: Branch protection deferred; it requires a paid plan.
  Protection would block branch/project deletion but would not block SQL
  data destruction through `DATABASE_URL`.
- 2026-12-12: Production stores records per row (`readings` table). The
  app `sessions` table is created lazily by `ensureSchema` and did not
  exist in production at test time, so the purge was exercised with
  synthetic rows on the restored test branch.
- 2026-12-12: The operator confirmed by testing the app that production
  auth and database connections work. The Vercel `DATABASE_URL` secret
  value itself is not pullable by the agent (`[SENSITIVE]` placeholders).
