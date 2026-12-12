## 7. Manager key recovery

> Part of the TempLog encrypted hourly session lifecycle specification. Index: [README.md](README.md)


### 7.1 Personal recovery key

Each manager receives a high-entropy personal recovery key during
cryptographic identity setup.

-   It is separate from the account password and cryptographic
    passphrase.
-   It recovers the manager's existing cryptographic identity, rather
    than creating a new identity.
-   Successful recovery allows the manager to set a new passphrase and
    protect the same private key again.
-   Historical and future access remains unchanged.
-   After each successful use, the personal recovery key is rotated: the
    previous key is invalidated and a replacement is issued.

Manager private-key protection uses **PBKDF2-SHA-256 with 600,000 iterations** to derive an AES-256-GCM key from the manager's cryptographic passphrase. Retain this construction for compatibility; do not migrate to Argon2id as part of this specification. The KDF salt and AES-GCM nonce must be generated securely and retained with the encrypted private-key envelope. This passphrase protection is separate from account authentication and the personal recovery key.

### 7.2 Exceptional owner recovery after loss of both credentials

The company-specific master recovery key is reserved for one exceptional case: the company owner has forgotten their cryptographic passphrase and misplaced/lost their personal recovery key, and contacts the platform operator to request recovery under the advance agreement made during provisioning.

The agreed procedure is:

1. The owner requests recovery from the platform operator. This is not a general manager-recovery path.
2. The operator uses the company's offline, physically held master recovery key. The owner has been informed in advance that this key technically gives the operator the capability to access historical company data during this exceptional recovery.
3. Create a new owner cryptographic identity rather than attempting to restore the lost identity.
4. Rewrap **all retained historical session keys** for the new owner identity and the remaining authorized managers. Do not decrypt/re-encrypt the underlying session payloads.
5. Verify that every required new wrap is durably stored and usable before retiring the old owner identity.
6. Retire the old owner cryptographic identity and invalidate its server-side authorization.
7. The owner establishes a new passphrase and receives a new personal recovery key.
8. Record and audit the recovery operation, including its scope and outcome.

The master recovery key is per company, not global, and is kept offline and physically held by the platform operator (not stored in the database or server configuration). Advance consent is captured during company provisioning. The user accepts that the operator technically can use this exceptional capability; the specification must not claim that the operator is cryptographically incapable of viewing historical data under this procedure.

This procedure is not used for routine manager recovery, manager onboarding, or ordinary account administration. Personal recovery keys continue to restore the same manager identity as described in Section 7.1.

### 7.3 Company deletion

On company deletion, destroy that company's master recovery key and associated recovery material, and delete the company's session data from the live application database. Provider-managed backup media may not support immediate per-company deletion; the provider's backup-retention behavior and restore procedure must ensure deleted-company data is not reintroduced into normal application availability. Destruction of recovery material and deletion of live encrypted records must be coordinated so deleted data cannot be recovered through the application or master recovery key.

------------------------------------------------------------------------

