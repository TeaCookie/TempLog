# TempLog

**A clearer, more dependable way to keep track of cooler and freezer temperatures.**

TempLog is an installable temperature-logging application built for teams that need a consistent record of routine cold-storage checks. It brings recording, review, and historical visibility into one focused workflow.

Rather than relying on disconnected paper sheets or scattered spreadsheets, teams can record readings against a structured location layout, see what has and has not been recorded, and review the history when they need it.

## What TempLog does

- **Structured temperature checks** — record unit and product temperatures against configured housings, sections, and doors, organized into hourly sessions.
- **A focused recorder experience** — enter readings through a touch-friendly table and keypad, with voice-assisted entry available where supported.
- **Resilient recording** — continue working through temporary connectivity loss. Encrypted drafts are stored locally and synchronized when a connection is available.
- **Manager oversight** — assign recorders to hourly work, review submitted sessions, and identify missing or exceptional readings.
- **Historical visibility** — explore readings over time with hourly views, day graphs, and longer-range history.
- **Accountable corrections** — void and revert actions preserve an auditable history rather than silently erasing previous entries.
- **Useful records outside the app** — export historical readings to Excel or print-ready reports.

## Privacy and security

Readings are encrypted in the browser before they are uploaded. The application server and database handle encrypted session records rather than temperature values in plaintext. Manager access is role-controlled, and the encryption-key design supports multiple managers, protected key storage, and recovery workflows.

TempLog also separates recording from synchronization: a locally saved draft is not treated as fully synchronized until the server confirms it. This helps make interrupted connections visible and recoverable instead of silently losing work.

## Built for operational use

TempLog is designed around recurring cooler and freezer checks: hourly recording, clear responsibility, historical review, and reliable records. Its workflows are intended for teams operating a shared set of monitored locations, rather than as a generic spreadsheet or an unrestricted multi-tenant platform.

## About this repository

This repository contains the TempLog application source and its engineering documentation. It is not a turnkey self-hosting package. The production deployment uses managed application infrastructure and separately provisioned identity, database, messaging, and operational services; cloning the repository alone does not create a working deployment.

The documentation under [docs/](docs/README.md) is primarily for engineering and operations. It includes the canonical lifecycle/security specification, operator runbooks, and development history. It is not a step-by-step guide for setting up an independent production environment.

## License

TempLog is distributed under the [PolyForm Noncommercial License 1.0.0](LICENSE.md). Commercial use is not granted by this license.
