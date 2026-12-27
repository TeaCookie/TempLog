# Workflows

Saved Muse workflows live in `.agents/workflows/`, one `.js` file per workflow.
Muse discovers them by filename (without the extension) and launches them by
name with the `workflow` tool — no registry or manifest edit is needed. Adding a
file to that directory is the registration; note it in the table below.

| Name              | File                               | Purpose                                                                 |
| ----------------- | ---------------------------------- | ----------------------------------------------------------------------- |
| `overnight-issues` | `.agents/workflows/overnight-issues.js` | Implement open issues in parallel waves and open stacked PRs |
| `merge-prs-sequentially` | `.agents/workflows/merge-prs-sequentially.js` | Merge open or listed PRs one at a time, waiting for CI and resolving unambiguous conflicts |
| `spin-up-emulator-stack` | `.agents/workflows/spin-up-emulator-stack.js` | Start Docker Desktop if needed, bring up the emulator compose stack (app + db + Firebase Auth emulator), verify every port, and summarize with the email-verification and SMS code endpoints |

## overnight-issues

Flow: inventory and dependency analysis → foundation issues in parallel
worktrees → stacked follow-ups on their base branches → held refactors last →
CI fix rounds on the owning branches → verified merge order. Every child
pushes its branch and opens a PR; merging the stack stays the user's step.

Args (all optional):

- `issues`: number[] — candidate issue numbers (default: all open issues)
- `maxRoots`: number — foundation wave cap (default: 6)
- `testCommand`: string — unit test gate (default: `"npm test"`)

Launch by name; do not paste the script inline:

```
workflow name="overnight-issues" args={"issues":[68,69],"maxRoots":4}
```

This runs the full flow, including pushes and PR creation. Launch it only
when that is the intent.

## merge-prs-sequentially

Flow: discover open PRs (or use `prs` in the given order) → merge strictly
one at a time → per PR, wait for CI, resolve only unambiguous conflicts
(push, then wait for CI again) → verify the merge and post-merge CI on the
base branch → next PR. The run stops at the first PR that needs a user
decision — dirty worktree, semantic conflict, red or stalled CI, missing
reviews, draft, or a branch-protection refusal — and leaves the rest queued.
It never bypasses protections, never force-pushes, and never touches
pre-existing uncommitted work.

Args (all optional):

- `prs`: string[] — PR numbers or URLs in merge order (default: all open
  PRs, stacked PRs bottom-up first, then oldest first)
- `dryRun`: boolean — assess each PR without merging anything (default: `false`)
- `deleteBranch`: boolean — delete the head branch on merge (default: `false`)

Launch by name; do not paste the script inline:

```
workflow name="merge-prs-sequentially" args={"prs":["124","125"]}
```

This merges for real (and pushes conflict resolutions). Launch it only
when that is the intent. With no `prs`, it discovers the currently open PRs.

## spin-up-emulator-stack

Flow: ensure the Docker daemon is up (starts Docker Desktop if needed) →
`docker compose --profile emulator up` (app + Postgres + Firebase Auth
emulator; `compose.override.yaml` supplies the Firebase env and the 5438 db
port) → wait for 5173/3001/9099/4000 → independent verify pass → final summary. The summary table always
includes rows for both code endpoints below (also returned top-level as
`codeEndpoints`, `urls.emailVerificationCodes`/`urls.smsCodes`, `endpointRows`,
and an `endpointTable`; any row the synthesis summary drops is appended
deterministically) so you can open
them directly. The workflow never calls those endpoints, never reads their
output, and triggers no codes:

- Email verification codes: `GET http://localhost:9099/emulator/v1/projects/demo-templog/oobCodes`
  with header `Authorization: Bearer owner`
- SMS codes: `GET http://localhost:9099/emulator/v1/projects/demo-templog/verificationCodes`
  with header `Authorization: Bearer owner`

Codes are triggered by the app flows (`accounts:sendOobCode` with
`requestType=VERIFY_EMAIL`; `accounts:sendVerificationCode` with
`{phoneNumber, recaptchaToken:'dummy'}`). Fallback you can use yourself:
`docker compose --profile emulator logs firebase-emulator` prints verify
links and "use the code ..." SMS/MFA lines to stdout.

Args (all optional):

- `build`: boolean — pass `--build` to `docker compose up` (default: `true`)

Launch by name; do not paste the script inline:

```
workflow name="spin-up-emulator-stack"
```
