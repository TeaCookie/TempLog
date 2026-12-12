## 5. Finalization

> Part of the TempLog encrypted hourly session lifecycle specification. Index: [README.md](README.md)


### 5.1 Finalization triggers

A session becomes finalized when either:

1.  The recorder presses **Finish**, or
2.  The server reaches the session's two-hour deadline, measured from
    the beginning of the selected hour slot.

The server is authoritative for automatic finalization. Changing the
device clock must not change the server's deadline.

### 5.2 Finish while online

When the recorder presses Finish while online:

-   The client submits any outstanding valid readings and requests
    finalization.
-   The server durably persists the valid synchronized contents and
    acknowledges finalization.
-   Only after the required acknowledgement may the client clear its
    local session data and remove the session from the recorder
    interface.

### 5.3 Finish while offline

When the recorder presses Finish while offline:

-   The client records the finished state locally.
-   The client prevents further edits.
-   The finalization request is persisted locally and queued for retry.
-   On reconnection, the client synchronizes outstanding valid readings
    and retries finalization.
-   The client retains the local encrypted session until the server
    confirms durable synchronization and finalization.

### 5.4 Automatic finalization while recorder is offline

The server may automatically finalize a session while the recorder is
offline.

Finalization closes the recording window; it does **not** close the
delivery/synchronization window. Valid readings recorded within the
session's allowed recording window may still be uploaded after the
session has been finalized.

When the recorder reconnects:

-   It uploads any remaining valid in-window readings.
-   The server accepts delayed synchronization of those readings,
    including after the two-hour deadline.
-   The client retains its local copy until all valid readings are
    durably synchronized and the server confirms
    finalization/synchronization.
-   Once confirmed, the client clears the local copy and removes the
    session from its active interface.

This includes a device that reconnects weeks after the deadline for
its first post-finalization synchronization, provided the session is
still within its 90-day retention window (Section 9.1).

Later synchronization requires a currently valid authenticated
session satisfying the daily SMS requirement in Section 6.2. If the
sign-in has expired, the recorder must sign in again with SMS before
uploading. There is no separate upload-only permission and no fixed
48-hour upload limit.

Once the server has confirmed that post-finalization synchronization
is complete, the confirmed snapshot is immutable, except through a
manager revert under Section 8.5.

A draft-upload acknowledgement and a finalization acknowledgement are
distinct. Local deletion requires the latter and confirmation that all
valid readings have been durably synchronized.

### 5.5 Readings outside the recording window

A reading made after the two-hour session deadline is effectively
unusable. Do not create a separate late-measurement exception record or
treat delayed internet connectivity as a late measurement.

A valid reading recorded within the session window remains valid even if
its upload is delayed until after finalization.

Device clock manipulation cannot be fully prevented while offline
recording is supported. The system should use server-authoritative
session boundaries and allow managers to void suspicious sections.

### 5.6 Recorder interface after finalization

Recorders do not need to inspect finalized data because they can no
longer change it.

-   If the recorder presses Finish and finalization is acknowledged, the
    session disappears immediately from the recorder interface and its
    local copy is cleared.
-   If the server finalized the session while the recorder was offline,
    the app synchronizes the remaining valid readings on reconnection.
    Once upload and finalization are confirmed, it shows a simple
    confirmation message that the measurements were uploaded, then
    clears the local copy.
-   Do not provide a read-only finalized-session history to recorders.

If synchronization remains pending, the client must retain the local
encrypted data even though the session is finalized; it must not discard
the data merely to hide the session from the interface.

------------------------------------------------------------------------

