# Documentation

| Location | Contents |
| --- | --- |
| [templog-encrypted-hourly-session-spec/](templog-encrypted-hourly-session-spec/README.md) | Canonical encrypted hourly session lifecycle specification, Sections 1–13. Start at its README. |
| [runbooks/](runbooks/) | Operator procedures and operational references (see below). |
| [sessions/](sessions/README.md) | Archived overnight agent session summaries, oldest first. |
| [agents/](agents/) | Agent-facing docs: issue tracker, triage labels, domain docs, workflows. Referenced from `AGENTS.md`. |

Runbooks:

- [runbooks/neon-backup-restore.md](runbooks/neon-backup-restore.md) — Neon backup and restore procedure. Dated restore evidence lives in `runbooks/restore-tests/`.
- [runbooks/owner-bootstrap-runbook.md](runbooks/owner-bootstrap-runbook.md) — First-owner bootstrap procedure (#123).
- [runbooks/push-proof.md](runbooks/push-proof.md) — Closed-app push proof and new-upload alerts (#33): configuration and real-device validation.
- [runbooks/device-registration-security-events.md](runbooks/device-registration-security-events.md) — Manager device registration, SMS enrollment, and the security-event taxonomy (#71).

`templog-encrypted-hourly-session-spec-updated.md` at this level is a
redirect stub kept at the old single-file spec path. It holds no
requirements; start at the spec folder instead.
