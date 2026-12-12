## 6. Manager identities and access

> Part of the TempLog encrypted hourly session lifecycle specification. Index: [README.md](README.md)


### 6.1 Separate account authentication from cryptographic unlock

Manager account authentication and permission to decrypt historical data
are separate.

The intended manager access flow is:

1.  Email and password.
2.  SMS two-factor authentication.
3.  A cryptographic passphrase to unlock the manager's private key and
    historical data.

The cryptographic passphrase is not the account password. It protects or
derives the manager's private-key material.

### 6.2 Manager devices and sessions

Managers may use both a personal phone and a work computer.

-   Account authentication and SMS second factor are separate layers, and both must be valid.
-   SMS verification is required every day and on every device registration. A registration binds the SMS auth time to that registered device. A new day or a new device requires SMS again.
-   The work computer resets all local state daily and must authenticate
    and register again each morning.
-   A reset work computer is treated as a fresh registration. Do not
    claim that IP address or browser fingerprint reliably proves it is
    the same physical device.
-   Device registrations and security activity are stored server-side.
-   A manager can review and revoke device sessions/registrations
    independently.
-   Send an email notification whenever a new device registration
    occurs, including expected daily work-computer registrations. The
    notification should include the time, browser/OS, approximate
    location if available, and a link to review sessions/security
    activity.
-   SMS is reserved for two-factor authentication; do not send
    additional SMS security notifications.

The device-security UI must distinguish active sessions/registrations from historical security events so that daily re-registration does not bury suspicious activity.

Recorder accounts are different from manager accounts here. A recorder
account may hold only one active authenticated device session at a
time. The server enforces this on every recorder request by checking
the active recorder device session server-side, not by trusting the
client. A new recorder sign-in and device registration revokes the
prior recorder device session; requests from the revoked session are
rejected and that device must sign in again. Device registration under
this section replaces the signed-upload device approval tracked in
issue #24 (Section 13): recorder uploads are authorized by the
authenticated account, the active device session, and the
originating-device binding in Section 3.3, not by per-device signing
keys. Take-over does not transfer the prior device's unsynchronized
local data (Section 4.3).

Cryptographic access belongs to the manager identity, not an individual device. Personal phones and company computers use the same manager cryptographic identity. Device registration is an account-security and session-management mechanism; it is not a separate cryptographic recipient identity and does not require device-specific session-key wraps. A manager revocation applies across all of that manager's devices.

### 6.3 Cryptographic unlock timeout

The manager's cryptographic unlock expires after either:

-   15 minutes of inactivity, or
-   8 hours absolute maximum.

The manager must re-enter the cryptographic passphrase after either
limit.

Do not add a separate lock merely because the user switches tabs or the
browser loses focus.

When locked, clear decrypted private-key material from application
memory as far as practical. The account session may remain
authenticated. Decrypted readings must not remain cached in browser
storage.

### 6.4 Multiple managers

-   Multiple managers can decrypt the same company's records.
-   Each manager has an independent cryptographic identity and their own
    passphrase.
-   New managers must be able to decrypt all retained historical data,
    including records created before they joined.
-   The designated company owner is the only person authorized to
    approve new managers.
-   A new manager completes account authentication and creates their own
    cryptographic identity/passphrase.
-   The owner authenticates and uses their own passphrase to authorize
    access to historical records for the new manager.

The existing session payloads must not need to be decrypted and re-encrypted merely to add a manager. Instead, each retained session key is wrapped for the new manager identity and the additional manager-specific wrap is added to the versioned envelope. The owner authorizes this access. Future sessions are also wrapped for the new manager.

### 6.5 Manager removal

When a manager leaves or is removed after a reported compromise:

-   Disable/delete their account and remove their company membership immediately.
-   Revoke their authorization across all registered devices.
-   Exclude them from encryption of future sessions.
-   Rewrap every retained historical session key for the remaining authorized managers. Do not decrypt and re-encrypt the underlying session payloads.
-   Complete and verify every required replacement wrap before treating the revocation operation as complete. The process must be atomic or recoverable so a partial failure cannot strand records.
-   Treat the removal as a significant security event and retain its audit record indefinitely.

Rewrapping existing session keys for remaining managers can prevent the
removed manager from accessing the server's current records using their
old authorization. It cannot claw back screenshots, exports, plaintext,
or key material they already downloaded or retained.

### 6.6 Owner recovery and platform administration

Ordinary platform administration does not provide routine data-decryption authority. The exceptional owner-recovery procedure in Section 7.2 is the sole agreed case in which the platform operator may use the company-specific master recovery key to obtain the cryptographic capability needed to restore the owner's access.

Ownership/administrative control and cryptographic access are distinct. Outside the explicitly consented emergency recovery procedure, the operator must not independently grant themselves cryptographic access or retrieve manager private keys through ordinary administration.

------------------------------------------------------------------------

