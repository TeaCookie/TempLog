# Internal engineering specification: encrypted hourly session lifecycle

**Status:** Canonical internal design and implementation specification (Section 12 decisions consolidated)\
**Scope:** Issue #20, parent specification #2, encrypted session storage
from #64, and the recovery/synchronization work tracked by #67\
**Purpose:** Consolidate the agreed TempLog architecture and lifecycle decisions, including the December 11, 2026 decisions on RSA key wrapping, passphrase protection, significant-event rewrapping, and provider-managed disaster recovery. Confirmed decisions are requirements; remaining implementation-level details are explicitly identified.

This folder is the canonical specification. It replaces the former
single file `docs/templog-encrypted-hourly-session-spec-updated.md`,
which now holds only a redirect stub to this folder. Content was
split by top-level section with no wording changes; section numbers
below are unchanged, so existing references such as "Section 8.5" or
"Section 12.1" in issues and code comments still resolve.

## How to navigate

Start here, then read only the category file for your task. Find a
topic by searching headings, for example with
`rg "^## |^### " docs/templog-encrypted-hourly-session-spec/`, or find
the owning section in the map below. Cross-references inside the spec
use section numbers, not file names, so they stay valid if files move.

If two statements seem to conflict, Section 12 and Section 12.1 record
the confirmed and decided design and take precedence over earlier
exploratory wording in Sections 1 to 11. Section 13 records which
older issues and decisions this specification supersedes.

## Category map

| File | Sections | Covers |
| --- | --- | --- |
| [01-goals-and-security-boundaries.md](01-goals-and-security-boundaries.md) | 1, 1.1, 1.2 | Goals, server trust boundary, security priorities and limits |
| [02-encrypted-session-storage.md](02-encrypted-session-storage.md) | 2, 2.1–2.3 | One encrypted payload per session, 64 KiB padding, AES-256-GCM, RSA-OAEP wraps, local plaintext handling |
| [03-session-creation-and-hour-slots.md](03-session-creation-and-hour-slots.md) | 3, 3.1–3.3 | Online start, UTC hour slots, previous-hour switch, recorder+slot uniqueness |
| [04-draft-recording-and-sync.md](04-draft-recording-and-sync.md) | 4, 4.1–4.3 | Offline recording, encrypted local persistence, draft snapshots and versions, recorder data loss |
| [05-finalization-and-late-upload.md](05-finalization-and-late-upload.md) | 5, 5.1–5.6 | Finish online/offline, server auto-finalization, delayed sync within retention, recorder UI after finalization |
| [06-manager-identities-and-access.md](06-manager-identities-and-access.md) | 6, 6.1–6.6 | Account vs crypto unlock, SMS and device registration, recorder single sign-in, unlock timeout, multiple managers, removal, owner vs operator |
| [07-manager-key-recovery.md](07-manager-key-recovery.md) | 7, 7.1–7.3 | Personal recovery key and rotation, PBKDF2 passphrase protection, exceptional owner master recovery, company deletion |
| [08-manager-review-voiding-and-reverts.md](08-manager-review-voiding-and-reverts.md) | 8, 8.1–8.5 | Void annotations, shared void state and audit, reverts that replace the session blob, client-side data export |
| [09-retention-backups-and-security-events.md](09-retention-backups-and-security-events.md) | 9, 9.1–9.3 | 90-day rolling retention, provider-managed backups and restore, routine vs significant security events |
| [10-lifecycle-states-and-acknowledgements.md](10-lifecycle-states-and-acknowledgements.md) | 10 | Draft, finalized, sync pending, fully synchronized, and acknowledgement meanings |
| [11-implementation-requirements-and-acceptance.md](11-implementation-requirements-and-acceptance.md) | 11 | Acceptance checklist by area |
| [12-decisions-and-implementation-design.md](12-decisions-and-implementation-design.md) | 12, 12.1 | The 12 confirmed decisions and the decided implementation designs (envelope v2, local device key, rewrapping operation, snapshot protocol, Neon recovery, event taxonomy) |
| [13-source-alignment-and-reconciliation.md](13-source-alignment-and-reconciliation.md) | 13 | Source issues and merged PRs, superseded items (#2 in part, #61, #24, narrowed #35, #30/#31 via 8.5), and out-of-scope list |

## Reading order for common tasks

- **Recorder lifecycle work** (#20, #66, #67): read 03, 04, 05, then
  10 and the matching checklist in 11.
- **Manager keys and multi-manager work** (#69, #70, #74): read 02,
  06, 07, then the envelope, rewrapping, and onboarding bullets in 12.1.
- **Review actions** (#30, #31, #72): read 08 together with the
  relevant parts of 05 and 09.
- **Operations and retention** (#35, #73): read 09, then 12.1 on
  disaster recovery and the event taxonomy.

## Maintenance rules

- Edit the category file that owns the section. Do not duplicate a
  decision in two files; state it once and cross-reference by section
  number.
- Keep existing section numbers stable. Add new material as a new
  numbered subsection in the owning file, and add it to the map above.
- When a decision changes, update Section 12 or 12.1 and the owning
  section together, and note superseded issue decisions in Section 13.
- The single-file stub at
  `docs/templog-encrypted-hourly-session-spec-updated.md` is not
  maintained and holds no requirements. Do not edit it beyond keeping
  the redirect accurate.
