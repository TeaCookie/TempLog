## 4. Draft recording and synchronization

> Part of the TempLog encrypted hourly session lifecycle specification. Index: [README.md](README.md)


### 4.1 Recording while offline

After a session has been started online:

-   The recorder may continue recording while offline.
-   New readings and changes are persisted locally in encrypted form.
-   Local persistence must survive reloads and application restarts.
-   The recorder must be able to resume an unfinished session without reauthentication while the app remains registered on that device.
-   The registered device retains the ability to decrypt its locally persisted session data for that unfinished session.
-   The local session must be durable enough to retry synchronization after connectivity returns.
-   A session cannot continue recording beyond its two-hour deadline, measured from the beginning of the selected hour slot.

Recorder devices are expected to retain registration state while registered. If the app is unregistered or its local state is reset, the local decryption capability may no longer be available; unsynchronized data remains the responsibility of the original device and is not account-recoverable.

The device clock may be manipulated while offline. This risk is accepted; server-authoritative session boundaries remain in force, and managers may use discretion to review and void suspicious readings. Measurements made after the recording deadline are not retained at all.

### 4.2 Draft synchronization

While connectivity is available, the recorder should continuously or
periodically synchronize draft progress.

-   Draft synchronization uploads encrypted session snapshots.
-   A successful draft-upload acknowledgement does **not** authorize
    deletion of the local session.
-   The local copy remains available because additional readings may
    still be entered and the session is not yet finalized.
-   Retries must be idempotent and must not create duplicate sessions or
    duplicate readings.
-   Managers may view draft sessions, with readings becoming visible as
    encrypted updates synchronize and are decrypted in the manager's
    browser.

Use complete replacement snapshots: each upload represents the entire current encrypted session state, not only the changes since the previous upload. Each snapshot must carry a monotonically increasing version or equivalent ordering token. The server must reject or ignore a stale snapshot so a delayed older upload cannot overwrite a newer accepted state. Retries of the same version must be idempotent.

Snapshots should synchronize periodically while online. If bandwidth becomes a concern, lengthen the synchronization interval rather than switching to incremental updates. The exact interval can be tuned operationally.

### 4.3 Recorder data loss

Unsynchronized recorder data is local to the original device. If that
device is lost or destroyed before synchronization, the unsynchronized
data is permanently lost.

There is no account-based recovery or transfer of unsynchronized
recorder data to a replacement device. This is an explicitly accepted
limitation.

Once synchronized, encrypted records are durably stored on the server
and can be retrieved by authorized managers.

------------------------------------------------------------------------

