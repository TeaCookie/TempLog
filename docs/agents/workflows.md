# Workflows

Saved Muse workflows live in `.agents/workflows/`, one `.js` file per workflow.
Muse discovers them by filename (without the extension) and launches them by
name with the `workflow` tool — no registry or manifest edit is needed. Adding a
file to that directory is the registration; note it in the table below.

| Name              | File                               | Purpose                                                                 |
| ----------------- | ---------------------------------- | ----------------------------------------------------------------------- |
| `overnight-issues` | `.agents/workflows/overnight-issues.js` | Implement open issues in parallel waves and open stacked PRs |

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
