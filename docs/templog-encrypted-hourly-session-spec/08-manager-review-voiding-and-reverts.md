## 8. Manager review: voiding measurements

> Part of the TempLog encrypted hourly session lifecycle specification. Index: [README.md](README.md)


### 8.1 When voiding is allowed

Managers cannot void cells while a session is still a draft.

After server finalization, any authorized manager may change the void
state of any cell at any time.

Voiding is a reversible review annotation, not deletion of the
underlying encrypted measurement.

### 8.2 Shared void state

Void state is separate from encrypted reading data and is shared across
managers. It may be stored unencrypted in the server-side administrative
layer.

If a cell is marked void before a delayed valid reading synchronizes,
the void annotation remains associated with that cell. When the reading
arrives, it is displayed as void rather than being included numerically.

### 8.3 Display and calculation behavior

-   Voided measurements remain visible as faded points on the per-cooler
    graph.
-   Missing measurements appear as graph gaps.
-   Voided measurements are excluded from all numerical calculations and
    summaries.
-   Restoring a voided cell immediately returns its reading to all
    calculations and summaries.
-   The live dashboard and newly generated reports/exports use the
    current void state.
-   Reports/exports already generated remain unchanged snapshots.

### 8.4 Audit history

Every accepted void-state change records:

-   Manager identity.
-   Timestamp.
-   Cell affected.
-   Previous state.
-   New state.

Managers can inspect a cell's audit history.

For concurrent edits, use server-authoritative last-write-wins behavior.
Every accepted change remains in the audit log; the most recent accepted
change determines the current state.

Retain ordinary void-state audit history for as long as the associated session exists. Security-event retention is governed separately by Section 9: routine security records expire with the 90-day session-retention period, while significant security events are retained indefinitely.

### 8.5 Reverts replace the session blob

A revert is distinct from a void annotation. Voiding (Sections 8.1 to
8.4) is reversible and leaves the encrypted measurement in place. A
revert rewrites the live session blob so the reverted content is
deleted from it.

-   Any authorized manager may revert a finalized session, a row, or a
    cell. Sessions that are still drafts cannot be reverted.
-   The manager's browser decrypts the current session, deletes the
    target cells so they return to not-recorded with their values and
    history removed from the live payload, and re-encrypts the result
    as a new snapshot for all currently authorized managers.
-   The server atomically replaces the live ciphertext and session-key
    wraps with the reverted snapshot and increments the snapshot
    version. Recorder snapshots at or below the pre-revert version are
    stale and rejected, so a delayed recorder upload cannot resurrect
    reverted cells.
-   The prior ciphertext is retained server-side only to support undo,
    until the session expires under Section 9.1, and is then deleted
    with the session. Undo writes the prior payload back as a new
    snapshot version. Bulk reverts of an account's uploads since a
    chosen time use this same per-session mechanism and are likewise
    undoable until expiry.
-   Every revert records manager identity, timestamp, scope, and
    outcome in a revert audit record retained with the session. Revert
    records are not security events under Section 9.3.
-   Existing void annotations are unaffected. A void annotation on a
    cell that has been reverted remains attached to that cell, which
    now has no reading.

### 8.6 Data export

-   An authorized manager exports decrypted data from their own device.
    The export is generated client-side from sessions already decrypted
    in memory; there is no server export endpoint and the server never
    reads plaintext readings to build one.
-   Every exported reading includes its value, recorded time, row
    number and door ID. Door IDs come from layout versions (issue #28);
    until a layout maps a row, the door ID is the row
    number itself.
-   New exports use the current void state (Section 8.3): voided
    readings remain in the file, flagged as voided and excluded from
    counted values. Exports already generated are unchanged snapshots.
-   An export is a snapshot of the decrypted data at generation time.
    Revoking manager access later cannot claw back an export a manager
    already downloaded (Section 1).

------------------------------------------------------------------------

