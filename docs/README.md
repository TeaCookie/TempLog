# Documentation

This directory contains engineering and operational documentation for the TempLog project. It is not a customer-facing product manual or a self-hosting guide.

For the product overview and capabilities, start with the [repository README](../README.md).

## Engineering reference

- [Encrypted hourly session lifecycle specification](templog-encrypted-hourly-session-spec/README.md) — canonical design for session recording, encryption, synchronization, manager identities, recovery, retention, and security decisions.
- [Agent and repository workflow guidance](agents/) — conventions and context for contributors and automated engineering workflows.

## Operations

- [Runbooks](runbooks/) — provider-operated procedures for owner bootstrap, manager device registration, push validation, and database backup/restore.
- [Neon backup and restore](runbooks/neon-backup-restore.md) — backup configuration, restore procedure, and restore-test evidence.
- [Owner bootstrap](runbooks/owner-bootstrap-runbook.md) — initial owner provisioning and manager-admission procedures.
- [Device registration and security events](runbooks/device-registration-security-events.md) — manager device registration, SMS enrollment, and security-event taxonomy.
- [Push proof](runbooks/push-proof.md) — closed-app push validation and new-upload alert operations.

## Development history and research

- [Session summaries](sessions/README.md) — archived engineering-session records. These are historical notes, not release notes.
- [Speech recognition proof](../proofs/README.md) — internal device-validation checklist and current limitations.
- [Speech model benchmark](../proofs/speech-bench/README.md) — internal synthetic benchmark and research notes.

## Specification maintenance

The [encrypted hourly session specification](templog-encrypted-hourly-session-spec/README.md) is the canonical source for its domain decisions. Edit the category file that owns a section and preserve the established section numbering. The old single-file path, `templog-encrypted-hourly-session-spec-updated.md`, is retained only as a redirect stub.
