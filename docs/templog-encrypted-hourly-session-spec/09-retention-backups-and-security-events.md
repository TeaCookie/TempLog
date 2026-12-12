## 9. Retention, backups, and security-event records

> Part of the TempLog encrypted hourly session lifecycle specification. Index: [README.md](README.md)


### 9.1 Session retention

-   Retain session records for a rolling **90-day window**, measured from the beginning of the hour slot. There is no fixed 50-session cap; the number of sessions retained is determined by the 90-day window and actual session creation volume. The 50 in this project is the row count per session, not a session cap.
-   Once a session expires from the rolling window, permanently delete its ciphertext, session-specific metadata, and session-key envelopes/wraps from the live application database.
-   Expired sessions are unrecoverable through the company master recovery key and must not be returned to normal application availability after a database restore. The restore procedure must reapply the 90-day retention policy before the restored database is made available.
-   Provider-managed backup media may be immutable and cannot necessarily support per-record deletion. The selected provider's backup-retention behavior must be documented, and restore-time cleanup must prevent expired records from being reintroduced into the live application dataset.
-   Manager revocation and owner recovery apply to retained sessions only; they do not restore expired data.
-   Company deletion triggers deletion of that company's session data and recovery material rather than waiting for the normal retention period.

### 9.2 Provider-managed database backups and disaster recovery

TempLog will not implement its own database snapshot, backup-copy rotation, or 2 GB backup-allocation system. Database backup and disaster recovery are an infrastructure responsibility delegated to the managed database provider.

The purpose of backups is to restore the historical record if production data is lost or maliciously deleted, including a scenario where an attacker deletes the entire production database.

The selected database service and its configuration must provide:

-   Automated provider-managed backups and a documented database restoration capability.
-   Backup protection that is independent of ordinary production database access, so an attacker or compromised application credential that can delete production data cannot automatically delete every recoverable backup.
-   A recovery mechanism appropriate for whole-database loss, such as protected backups and/or point-in-time recovery.
-   A documented recovery point objective and recovery time objective suitable for the business. The application does not impose a custom 24-hour snapshot schedule.
-   Periodic verification that backups can actually be restored, with restoration procedures documented and access restricted to authorized operators.
-   Backup retention and restoration behavior that respect TempLog's 90-day session-retention policy and company-deletion requirements. Provider-managed backup media may not support immediate per-record deletion; after a restore, expired sessions and data belonging to deleted companies must be purged before the database is returned to normal application availability.

The application remains responsible for its own rolling 90-day session-retention behavior in the live database. It must not build a second backup system or assume a fixed backup count, fixed backup storage allocation, or fixed snapshot interval.

The database provider, service tier, exact backup settings, recovery objectives, and restore-test cadence are deployment decisions and must be verified when the production database service is selected/configured. Do not claim that disaster recovery is covered until the deployed provider configuration and a successful restore test have been verified.

### 9.3 Security-event retention

-   **Routine security records** (for example, ordinary authentication activity, session refreshes, and device registration/expiration records) are retained for the same 90-day period as session records.
-   **Significant security events** are retained indefinitely. Examples include manager removal/revocation, reported compromise, owner master recovery, key rewrapping/rotation, and other major security or ownership events.
-   Security-event logs must contain event metadata sufficient for audit (such as actor, timestamp, target, action, and outcome) and must not store passphrases, private keys, recovery keys, plaintext readings, or other secrets.

------------------------------------------------------------------------

