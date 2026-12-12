## 3. Session identity, creation, and hour slots

> Part of the TempLog encrypted hourly session lifecycle specification. Index: [README.md](README.md)


### 3.1 Starting a session requires connectivity

A recorder cannot start a new session offline. Starting requires an
online server authorization/handshake.

The server creates the session and assigns its authoritative start time
and hour slot. The device clock is not authoritative for session
creation or the finalization deadline.

Once the server has authorized and created the session, the recorder may
continue entering measurements while offline.

### 3.2 Hour slot

A session is associated with an hour slot. The default slot is the
current hour when the recorder starts the session.

The recorder may use the one-tap previous-hour switch **only when
starting a session**. The hour slot cannot be changed after recording
has begun.

The two-hour finalization deadline is based on the beginning of the
selected hour slot, not on the time the recorder actually starts the
session.

Example: a session for the 3:00 PM slot has a 5:00 PM deadline, even if
it was created at 3:45 PM.

Hour slots are stored and compared in UTC. The server deadline
calculation uses UTC only. Manager views convert UTC hour slots to the
manager's local time for display. Recorder views likewise show the
slot converted to the recorder device's local time.

### 3.3 Duplicate prevention and resumption

Because session creation is online, the server enforces uniqueness
atomically for a given recorder account and hour slot, with a database
unique constraint on (recorder account, hour slot):

-   If that recorder already has a draft session for the slot, return
    that session for resumption.
-   If that recorder already has a finalized session for the slot,
    reject creation of another session for the same slot.
-   A different recorder may create its own independent session for the
    same hour slot.

The device is not part of the uniqueness key. Recorder accounts may
hold only one active authenticated device session at a time (Section
6.2), so resumption after a take-over sign-in happens under the same
recorder account. Draft updates and finalization remain bound to the
originating device while that device session is active. A take-over
device that cannot decrypt the prior device's local snapshot must not
silently replace the existing server draft for the slot; it reports
the slot as already in progress. Unsynchronized data on the prior
device is lost under Section 4.3.

The server must enforce this rule rather than relying on client-side
checks.

------------------------------------------------------------------------

