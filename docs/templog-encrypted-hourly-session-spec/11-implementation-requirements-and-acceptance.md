## 11. Implementation requirements and acceptance criteria

> Part of the TempLog encrypted hourly session lifecycle specification. Index: [README.md](README.md)


### Session creation

-   [ ] Starting a session requires an online server handshake.
-   [ ] Server assigns authoritative session start time, hour slot, and
    deadline.
-   [ ] Previous-hour switch is available only during session creation.
-   [ ] A draft for the same recorder/slot resumes rather than
    duplicating.
-   [ ] A finalized session prevents another session for the same
    recorder/slot.
-   [ ] Different recorders may create independent sessions for the same
    slot.
-   [ ] Uniqueness is enforced atomically per recorder account and hour
    slot by a database unique constraint, not by client-side checks.
-   [ ] Hour slots are stored and compared in UTC; manager views
    convert them to local time for display.

### Local persistence and draft sync

-   [ ] Unsynchronized recorder data is encrypted at rest.
-   [ ] A session survives reloads and application restarts.
-   [ ] Offline recording works after online session creation.
-   [ ] Draft snapshots are complete replacement snapshots of the current encrypted session state.
-   [ ] Snapshot versions prevent stale uploads from overwriting newer snapshots.
-   [ ] Snapshot retries are idempotent.
-   [ ] Draft snapshots synchronize periodically while online; the interval can be lengthened if bandwidth requires it.
-   [ ] Draft acknowledgements do not delete local data.
-   [ ] Retries are idempotent across reloads, tabs, and reconnects.
-   [ ] Managers can see draft progress as snapshots arrive.
-   [ ] No plaintext reading data is stored in browser persistence.

### Finalization and delayed upload

-   [ ] Finish can be queued while offline and prevents further local
    edits.
-   [ ] Server auto-finalizes at two hours after the start of the
    selected hour slot.
-   [ ] Valid in-window readings can be uploaded after finalization at any time during the 90-day session-retention window; there is no fixed 48-hour upload limit.
-   [ ] Delayed post-finalization sync requires a currently valid sign-in with that day's SMS; there is no upload-only permission.
-   [ ] Once post-finalization sync is confirmed, the snapshot is immutable except through a manager revert (Section 8.5).
-   [ ] Readings recorded after the deadline are not retained and are not treated as valid late measurements.
-   [ ] Finalization acknowledgement is distinct from draft-upload
    acknowledgement.
-   [ ] Local data is deleted only after all valid readings are durably
    synchronized and finalization is acknowledged.
-   [ ] A recorder who reconnects after server auto-finalization sees an
    upload confirmation, not a finalized-data viewer.
-   [ ] A recorder who finishes online sees the session disappear after
    acknowledgement.

### Manager access and security

-   [ ] Account authentication and cryptographic unlock are separate.
-   [ ] Email/password and SMS 2FA authenticate the account.
-   [ ] The cryptographic passphrase unlocks the manager's private key.
-   [ ] Manager private-key material is protected using PBKDF2-SHA-256 with 600,000 iterations and AES-256-GCM.
-   [ ] The KDF salt and AES-GCM nonce are generated securely and stored with the encrypted private-key envelope; unlock attempts are rate-limited where applicable.
-   [ ] Both account authentication and SMS second factor are valid; SMS is required every day and on every device registration, and a new day or new device requires SMS again.
-   [ ] Cryptographic unlock expires after 15 minutes of inactivity or 8
    hours absolute.
-   [ ] Tab switching or loss of focus alone does not lock the key.
-   [ ] New device registrations trigger email notifications.
-   [ ] A recorder account holds only one active device session at a time; a new recorder sign-in revokes the prior recorder session server-side, and managers are exempt from this rule.
-   [ ] Device registrations can be reviewed/revoked without confusing
    daily fresh registrations with active sessions.
-   [ ] Multiple managers have independent identities and can access all
    retained records after owner authorization.
-   [ ] Manager removal revokes access across all devices and triggers rewrapping of all retained historical session keys for remaining managers, without re-encrypting payloads.
-   [ ] Rewrapping is atomic/recoverable and verified before old authorization is retired.
-   [ ] Platform administration does not provide routine data-decryption authority; the exceptional owner-recovery capability is explicitly documented.

### Recovery

-   [ ] Each manager receives a high-entropy personal recovery key.
-   [ ] Personal recovery restores the existing identity.
-   [ ] Personal recovery key rotates after successful use.
-   [ ] Company-specific master recovery material is offline and physically held by the operator.
-   [ ] Master recovery is limited to the owner losing both passphrase and personal recovery key.
-   [ ] Owner recovery creates a new owner identity and rewraps retained historical keys before retiring the old identity.
-   [ ] Master recovery use is audited and the operator's technical access capability is disclosed.

### Retention and security events

-   [ ] Session retention is a rolling 90 days with no fixed 50-session cap.
-   [ ] Expired ciphertext, session metadata, and key envelopes are permanently deleted from the live database.
-   [ ] Expired data cannot be recovered through the master recovery key or reintroduced into normal application availability by a database restore.
-   [ ] Restore-time cleanup reapplies the 90-day retention policy before a restored database is made available.
-   [ ] Database backups and disaster recovery are provided by the managed database vendor, not a custom TempLog snapshot/rotation system.
-   [ ] Backup protection is independent of ordinary production database deletion privileges.
-   [ ] A whole-database restore has been tested, and restored data is brought back into compliance with the 90-day retention and company-deletion rules before normal availability.
-   [ ] Routine security records expire after 90 days; significant security events are retained indefinitely.
-   [ ] Security logs contain no secrets or plaintext readings.

### Manager voiding

-   [ ] Draft cells cannot be voided.
-   [ ] Any authorized manager can void/restore cells after
    finalization.
-   [ ] Void state remains separate from encrypted measurement contents.
-   [ ] Delayed readings inherit any existing cell void annotation.
-   [ ] Voided points remain visible but faded and are excluded from
    calculations.
-   [ ] Restoring a cell immediately restores its numerical
    contribution.
-   [ ] Every accepted change is audited.
-   [ ] Concurrent changes use server-authoritative last-write-wins.
-   [ ] Existing exports remain snapshots; new exports use current void
    state.
-   [ ] A manager revert replaces the live session blob with the target
    cells deleted, bumps the snapshot version so delayed recorder
    snapshots cannot resurrect them, and keeps the prior ciphertext
    only for undo until session expiry.
-   [ ] Undoing a revert writes the prior payload back as a new
    snapshot version; bulk reverts use the same per-session mechanism.

### Data export

-   [ ] Admin export runs client-side on the manager device from
    decrypted sessions; no server export endpoint reads plaintext.
-   [ ] Export includes values, recorded times, row numbers and door
    IDs for every reading.
-   [ ] New exports use the current void state; existing exports remain
    unchanged snapshots.

------------------------------------------------------------------------

