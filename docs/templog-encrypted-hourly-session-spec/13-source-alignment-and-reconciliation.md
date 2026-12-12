## 13. Source alignment

> Part of the TempLog encrypted hourly session lifecycle specification. Index: [README.md](README.md)


This specification consolidates the following project decisions and
existing work:

-   **Issue #2:** parent product/security specification and
    retention/session requirements.
-   **Issue #20:** hourly session, previous-hour selection, resume, and
    Finish behavior.
-   **Issue #64:** one encrypted session payload, server-side opaque
    storage, and manager-side decryption.
-   **Issue #67:** hardening hourly session recovery, finalization, and
    offline persistence.
-   **PR #66:** identified plaintext `localStorage` persistence as
    unacceptable.

Section 12 records the user's confirmed choices. Section 12.1
records the implementation and deployment decisions for those choices.
Each decision must be verified in the implementation and, for database
disaster recovery, by a successful restore test before dependent work
is treated as complete.

Reconciliation decisions recorded after the merged work in PR #65 and
the open issues were compared against this specification:

-   **Issue #2 is superseded in part.** Its single-admin model,
    multiple-admins out-of-scope statement, 48-hour upload-only
    permission, and libraries choice no longer apply. Multi-manager
    access (Section 6.4), late uploads within retention with fresh SMS
    sign-in (Section 5.4), and the WebCrypto constructions in Sections
    2 and 7 replace them. Its 90-day and 50-row corrections stand.
-   **Issue #61 is superseded.** PR #65 already implemented session
    envelope encryption with a random AES-256-GCM session key wrapped
    by RSA-OAEP. The remaining envelope work is the version 2
    multi-manager wrap and rewrapping operation in Section 12.1.
-   **Issue #24 is superseded.** Per-device signing keys and admin
    approval of signing keys are replaced by authenticated device
    registration, the single active recorder session, and the
    originating-device binding (Sections 3.3 and 6.2).
-   **Issue #35 is narrowed.** Live 90-day deletion merged in PR #65.
    What remains is measuring retention from the hour slot and purging
    expired and deleted-company data after a restore (Sections 9.1 and
    9.2).
-   **Issues #30 and #31 are governed by Section 8.5.** A revert
    replaces the live session blob with the target cells deleted and
    keeps the prior ciphertext only for undo until expiry. This is
    distinct from the void annotation in Sections 8.1 to 8.4.

Out of scope for this specification, and still tracked by their own
open issues: continuous voice entry (#19), graphs, layouts, and limits
(#25 to #29), daily assignment and reminders (#32), new-upload alerts
(#33), data export (#34), biometric unlock (#11), and the ReadingForm
refactor (#68). Sections 8.3 and 8.5 describe how this specification's
void and revert behavior applies when graphs and exports exist; they
do not implement those issues.
