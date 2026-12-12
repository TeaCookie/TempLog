## 2. Encrypted session storage

> Part of the TempLog encrypted hourly session lifecycle specification. Index: [README.md](README.md)


### 2.1 One encrypted record per hourly session

An hourly session is one first-class server record. Its contents are
represented by one encrypted session payload, rather than individually
encrypted reading rows.

The encrypted payload contains the session's row/cell data, values,
current state, and timestamped cell-change history. The server stores
and returns the opaque encrypted envelope.

### 2.2 Payload size and encryption

-   Preserve the accepted **64 KiB fixed-size padded plaintext session
    payload**.
-   The existing implementation uses AES-256-GCM with a randomly
    generated session key and RSA-OAEP wrapping of that key for the
    manager.
-   The corresponding fixed ciphertext size in the existing
    implementation is 65,552 bytes.
-   Do not introduce per-reading encrypted records or a data backfill as
    part of this lifecycle work.

AES-256-GCM remains the session-payload encryption algorithm. Each uploaded snapshot uses a randomly generated AES-256 session key. The session key is wrapped independently for every manager identity authorized to access the company's records.

The manager key-wrapping construction is **RSA-2048 with RSA-OAEP using SHA-256**. Keep the existing 2048-bit RSA key size; do not introduce an unnecessary key-size migration. The OAEP hash must be explicitly set to SHA-256 rather than relying on library defaults. The multi-manager envelope must be versioned and must represent the separate manager-specific wraps of the same session key.

Adding or removing manager access changes the session-key wraps, not the encrypted session payload. Existing session payloads must not be decrypted and re-encrypted merely to change manager access. Preserve compatibility through an explicit versioned migration; do not silently reinterpret existing envelopes.

Forward secrecy is not a requirement. Manager access is controlled through identity lifecycle and rewrapping. Significant cryptographic-access changesâ€”including manager removal and exceptional owner recoveryâ€”must trigger rewrapping of **all retained historical session keys** for the resulting set of authorized managers. The operation must be atomic or recoverable: a partial rewrap must not leave records inaccessible, and old authorization or identity material must not be retired until replacement wraps have been durably created and verified.

### 2.3 Local plaintext handling

Decrypted readings must not be persisted in `localStorage`, IndexedDB,
caches, or other browser storage. Plaintext should exist only in
application memory while the manager is unlocked and viewing records,
and should be cleared from memory as far as practical when the
cryptographic session locks.

Recorder-side unsynchronized data must be encrypted at rest locally. An unfinished session can be reopened without reauthentication while the app remains registered on that device. The registered device must retain the ability to decrypt its locally persisted session data during that registration.

The precise local key implementation remains an engineering detail: device-bound, non-exportable keys and browser/platform compatibility should be evaluated. This does not change the requirement that local readings are encrypted at rest or that an unregistered/replaced device cannot simply inherit the old device's local decryption capability.

------------------------------------------------------------------------

