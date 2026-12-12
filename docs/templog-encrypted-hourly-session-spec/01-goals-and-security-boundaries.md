## 1. Goals and security boundaries

> Part of the TempLog encrypted hourly session lifecycle specification. Index: [README.md](README.md)


TempLog records temperature measurements in hourly sessions. Recorders
enter readings; authorized managers review the records and perform
administrative actions.

The system must:

-   Keep reading contents, values, timestamps, and reading history
    encrypted from the server. The one exception is the manager void
    annotation in Section 8, which the server stores unencrypted
    against session, row, and field identifiers so it can apply the
    annotation to readings that arrive later.
-   Allow recorders to keep working through temporary connectivity loss
    after a session has been started online.
-   Make draft progress available to managers as encrypted snapshots
    synchronize.
-   Ensure finalization closes the recording window without discarding
    valid readings that have not yet synchronized.
-   Allow authorized managers to decrypt records in their own browsers.
-   Support multiple managers, manager onboarding, recovery, and
    revocation without giving the platform operator routine access to
    company readings.
-   Avoid storing decrypted readings in browser storage. The plaintext
    `localStorage` approach identified in PR #66 is unacceptable.

TempLog is a single-company deployment. References to "the company" in
this specification mean that one company. There is no multi-company
tenancy and no multi-store support in this specification. The
per-company master recovery key in Section 7.2 is the master recovery
key for this single-company deployment.

### 1.1 Server trust boundary

The server is responsible for authentication, authorization, session
lifecycle, encrypted-payload validation, durable storage,
synchronization coordination, retention, and shared administrative
state.

The server must not decrypt session contents and must not receive
manager private keys or cryptographic passphrases. Managers decrypt
records locally in their browsers.

The server may retain only the permitted operational metadata needed to
route and manage sessions, such as account/recorder identity, upload
time, hour slot, draft/finalized status, session identifiers, and
synchronization/finalization state. It must not parse or index encrypted
reading contents.

### 1.2 Security priorities and limits

The design addresses two distinct protection goals:

1. **Recorder-device theft:** protect unsynchronized local data on a stolen recorder device.
2. **Historical confidentiality:** limit access to retained records through manager identity, authorization, key wrapping, and revocation.

The user has chosen to address manager-key compromise through access management rather than requiring cryptographic forward secrecy. There is no requirement for automatic private-key compromise detection; a compromise must be reported by someone who becomes aware of it. Removing a manager is the response to a reported compromise or departure and triggers rewrapping of retained historical session keys for the remaining authorized managers.

Revocation cannot claw back plaintext, screenshots, exports, session keys, or other material a manager already downloaded or retained. The system must not imply otherwise.

------------------------------------------------------------------------

