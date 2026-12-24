// Overnight parallel issue implementation (distilled from the 2026-12-12 session).
//
// Pattern: inventory + dependency analysis -> parallel foundation agents in
// isolated worktrees -> stacked follow-ups -> held refactors last -> CI fix
// rounds on owning branches, propagated up each stack -> verified merge
// order. Every child must push commits and open a PR (stacked PRs keep their
// branch base until the user merges the stack).
//
// Args (all optional):
//   issues:      number[]  candidate issue numbers (default: all open issues)
//   maxRoots:    number    foundation wave cap (default 6)
//   testCommand: string    unit test gate (default "npm test")
//   repo:        string    "owner/repo" for gh prompts (default: gh default repo)
//
// Launch with muse.workflow name="overnight-issues" and args as above.

export default async function workflow(host) {
  const rootArgs = host.args && typeof host.args === "object" ? host.args : {};
  const maxRoots = Number.isInteger(rootArgs.maxRoots) ? rootArgs.maxRoots : 6;
  const testCommand = typeof rootArgs.testCommand === "string" ? rootArgs.testCommand : "npm test";
  const onlyIssues = Array.isArray(rootArgs.issues) ? rootArgs.issues : null;

  const evidenceSchema = {
    type: "object",
    required: ["complete", "evidence", "unresolved"],
    properties: {
      complete: { type: "boolean" },
      evidence: { type: "array", items: { type: "string" } },
      unresolved: { type: "array", items: { type: "string" } },
    },
  };
  const itemSchema = {
    type: "object",
    required: ["issue", "branch"],
    properties: {
      issue: { type: "number" },
      branch: { type: "string" },
      baseIssue: { type: "number" },
      contract: { type: "string" },
    },
  };
  const planSchema = {
    type: "object",
    required: ["complete", "evidence", "unresolved", "roots", "stacked", "held"],
    properties: {
      complete: { type: "boolean" },
      evidence: { type: "array", items: { type: "string" } },
      unresolved: { type: "array", items: { type: "string" } },
      roots: { type: "array", items: itemSchema },
      stacked: { type: "array", items: itemSchema },
      held: { type: "array", items: { type: "number" } },
    },
  };
  const implSchema = {
    type: "object",
    required: ["complete", "evidence", "unresolved", "branch", "prUrl"],
    properties: {
      complete: { type: "boolean" },
      evidence: { type: "array", items: { type: "string" } },
      unresolved: { type: "array", items: { type: "string" } },
      branch: { type: "string" },
      prUrl: { type: "string" },
      tests: { type: "string" },
    },
  };

  const notesFor = (result, scope) =>
    typeof result?.notes === "string" && result.notes.trim()
      ? [{ source: scope, ref: result.ref, value: result.notes }]
      : [];
  const synthesisNotes = [];
  const spilledResults = [];
  const recordSpill = (result, scope) => {
    if (result?.data_spilled_for_size !== true) return false;
    spilledResults.push({
      scope, ref: result.ref, error_kind: result.error_kind,
      data_spilled_for_size: result.data_spilled_for_size,
      submitted_payload_bytes: result.submitted_payload_bytes,
      submitted_payload_chars: result.submitted_payload_chars,
    });
    synthesisNotes.push(`${scope}: large submission retained at ${result.ref}; contents uninspected inline.`);
    return !result.error_kind;
  };
  function readCompleted(ref) {
    const parts = [];
    let offset = 0;
    do {
      const part = readResult(ref, offset);
      parts.push(part.text);
      offset = part.nextOffset;
      if (part.done) break;
    } while (true);
    return JSON.parse(parts.join(""));
  }
  const dataOf = (result) => {
    if (result === null || result.error_kind) return null;
    if (result.data && typeof result.data === "object") return result.data;
    if (result.data_spilled_for_size === true && result.ref) {
      try { const full = readCompleted(result.ref); return full && typeof full === "object" ? (full.data ?? full) : null; }
      catch { return null; }
    }
    return null;
  };
  const compact = (result, scope, missing = null) => {
    const spilled = recordSpill(result, scope);
    const data = dataOf(result);
    const evidence = Array.isArray(data?.evidence) ? data.evidence.filter(Boolean) : [];
    const declared = Array.isArray(data?.unresolved) ? data.unresolved.filter(Boolean) : [];
    const complete = data?.complete === true && evidence.length > 0 && declared.length === 0;
    return {
      scope,
      ref: result?.ref ?? null,
      complete,
      evidence,
      notes: notesFor(result, scope),
      branch: typeof data?.branch === "string" ? data.branch : null,
      prUrl: typeof data?.prUrl === "string" ? data.prUrl : null,
      tests: typeof data?.tests === "string" ? data.tests : null,
      unresolved: complete ? [] : (spilled ? (missing ? [missing] : []) : (declared.length ? declared : [missing ?? `${scope}: missing complete evidence result`])),
    };
  };

  const worktreeRules = [
    "Work ONLY in your assigned worktree (absolute path given below); never edit the master checkout at the repo root or any other worktree.",
    "Create it first if missing: git fetch origin, then git worktree add -b <branch> <path> <base-ref>. Run npm install in the worktree if node_modules is absent.",
    "Use the worktree absolute path as workdir for every shell command.",
  ].join("\n");

  const implPrompt = (item, baseRef, baseDescription, prBase = "main") => [
    `Implement GitHub issue #${item.issue} on branch ${item.branch} (base: ${baseDescription} ${baseRef}).`,
    `Worktree: .worktrees/${item.branch} (absolute path derived from the repo root).`,
    worktreeRules,
    `Read the issue first: gh issue view ${item.issue} --json title,body. Read any spec sections it names. Inspect the implementation and test files it touches before editing.`,
    item.contract ? `Frozen contract / seam notes from inventory (binding — sibling agents build against this): ${item.contract}` : "",
    "Implement every acceptance criterion, including error/edge clauses, in the codebase's existing style. Add or extend tests in the repo's existing test files; do not weaken existing tests to fit your change.",
    `Gate: run ${testCommand} (must pass) and the typecheck/build command the repo normally uses if one exists.`,
    `Deliver: commit on ${item.branch}, git push -u origin ${item.branch}, then gh pr create --base ${prBase} with a body containing: summary, contract adherence, exact test results, honest deviations (state anything not run and why), and Closes #${item.issue}.`,
    "Return complete=true only if the branch is pushed, the PR exists, and tests pass; otherwise complete=false with each gap in unresolved. Put branch, PR URL, and test tail in evidence/tests.",
  ].filter(Boolean).join("\n");

  // ---- Phase 0: inventory and dependency seams (single agent) ----
  phase("Inventory");
  const inventory = await host.agent({
    input: [
      "You are the inventory agent for an overnight parallel-implementation run. Discover, do not implement.",
      onlyIssues ? `Candidate issues: ${JSON.stringify(onlyIssues)}.` : "Candidates: all open issues (gh issue list --state open).",
      "For each candidate: read the full body (gh issue view N --json body), extract its Blocked-by list, and check every blocker state (gh issue view --json state). An issue is unblocked when it lists no blockers or every blocker is CLOSED.",
      "Watch for circular pairs (A blocked-by B while B defers its core model to A): treat the pair as one seam with the server/foundation half as a root and note the circularity in evidence.",
      "Classify unblocked issues into: roots (foundations other issues build on; cap at " + maxRoots + "), stacked (depend on a root or another stacked issue's API/files), held (broad refactors of files that stacked issues also touch — these run last).",
      "For each root/stacked item return {issue, branch: 'issue-<N>-<slug>', baseIssue?: root issue number for stacked, contract: frozen API/file seams sibling agents must share (endpoint shapes, ack fields, file ownership, shared-table ownership)}. Keep contracts short and exact.",
      "Also list currently open PRs (gh pr list) so roots do not duplicate in-flight work; note any issue already covered by an open PR as unresolved instead of classifying it.",
      "evidence: one line per classified issue with blocker proof, including negative confirmations (Blocked-by: none or every blocker CLOSED, no circular pair, no open-PR overlap). unresolved: ONLY genuine gaps that prevent classification — an item you could not classify, a blocker whose state you could not check, or an issue already covered by an open PR; return [] when there are none. Never put checked-and-clear confirmations, 'No ...' findings, or classification rationale (e.g. why an issue is held) in unresolved.",
    ].join("\n"),
    label: "inventory",
    schema: planSchema,
  });
  const invData = dataOf(inventory);
  const invCompact = compact(inventory, "inventory");
  const roots = Array.isArray(invData?.roots) ? invData.roots.filter(r => r && Number.isInteger(r.issue) && typeof r.branch === "string").slice(0, maxRoots) : [];
  const stacked = Array.isArray(invData?.stacked) ? invData.stacked.filter(r => r && Number.isInteger(r.issue) && typeof r.branch === "string") : [];
  const held = Array.isArray(invData?.held) ? invData.held.filter(Number.isInteger) : [];
  if (!invData || invCompact.unresolved.length) {
    return {
      status: "partial",
      phase: "inventory",
      inventory: { ref: inventory?.ref ?? null, data: invData, text: inventory?.text ?? null, notes: notesFor(inventory, "inventory") },
      unresolved: invCompact.unresolved,
      notes: [...invCompact.notes, ...synthesisNotes],
      spilledResults,
    };
  }

  // ---- Phase 1: foundation roots in parallel ----
  phase("Roots");
  const rootResults = roots.length ? await host.parallel(roots.map(root => ({
    input: implPrompt(root, "origin/main", "main"),
    label: `issue-${root.issue}`,
    schema: implSchema,
  }))) : [];
  const rootReports = rootResults.map((r, i) => compact(r, `root-${roots[i].issue}`));
  const branchByIssue = {};
  for (const report of rootReports) if (report.branch) branchByIssue[Number(report.scope.split("-")[1])] = report.branch;
  for (const root of roots) if (!branchByIssue[root.issue]) branchByIssue[root.issue] = root.branch;

  // ---- Phase 2: stacked follow-ups in parallel (base branches now pushed) ----
  phase("Stacked");
  const stackedReady = stacked.filter(item => !item.baseIssue || branchByIssue[item.baseIssue]);
  const stackedResults = stackedReady.length ? await host.parallel(stackedReady.map(item => {
    const baseRef = item.baseIssue ? `origin/${branchByIssue[item.baseIssue]}` : "origin/main";
    return {
      input: [
        implPrompt(item, baseRef, item.baseIssue ? `issue #${item.baseIssue} branch` : "main", item.baseIssue ? branchByIssue[item.baseIssue] : "main"),
        `FIRST STEP: git fetch origin, then merge/fast-forward your worktree branch onto ${baseRef} (your base branch). Build against the frozen contract exactly as implemented there; if you find a contract mismatch, fix your side, and document any server change you had to make.`,
        `Your PR base MUST be ${item.baseIssue ? branchByIssue[item.baseIssue] : "main"} (stacked PR).`,
      ].join("\n"),
      label: `issue-${item.issue}`,
      schema: implSchema,
    };
  })) : [];
  const stackedReports = stackedResults.map((r, i) => compact(r, `stacked-${stackedReady[i].issue}`));
  for (const report of stackedReports) if (report.branch) branchByIssue[Number(report.scope.split("-")[1])] = report.branch;
  for (const item of stackedReady) if (!branchByIssue[item.issue]) branchByIssue[item.issue] = item.branch;

  // ---- Phase 3: held refactors last, on the stack top ----
  phase("Held");
  const heldItems = held.filter(issue => !branchByIssue[issue]);
  const heldResults = [];
  for (const issue of heldItems) {
    const top = stackedReady.length ? branchByIssue[stackedReady[stackedReady.length - 1].issue] : roots[roots.length - 1]?.branch;
    const result = await host.agent({
      input: [
        implPrompt({ issue, branch: `issue-${issue}-refactor` }, top ? `origin/${top}` : "origin/main", top ? `stack top ${top}` : "main", top ?? "main"),
        "This is a behavior-preserving refactor: no visual redesign, no behavior change, preserve every hook/test seam sibling issues added. Existing tests must stay green without weakening assertions.",
        `FIRST STEP: git fetch origin, then merge/fast-forward onto the base ref above. PR base: ${top ?? "main"}.`,
      ].join("\n"),
      label: `issue-${issue}`,
      schema: implSchema,
    });
    heldResults.push(result);
    const report = compact(result, `held-${issue}`);
    if (report.branch) branchByIssue[issue] = report.branch;
  }
  const heldReports = heldResults.map((r, i) => compact(r, `held-${heldItems[i]}`));

  // ---- Phase 4: CI fix rounds on owning branches, propagated up stacks ----
  phase("CI fixes");
  const allImplReports = [...rootReports, ...stackedReports, ...heldReports];
  const prTargets = allImplReports.filter(r => r.prUrl && r.branch);
  const ciResults = prTargets.length ? await host.parallel(prTargets.map(report => ({
    input: [
      `Fix failing CI on PR ${report.prUrl} (branch ${report.branch}) in worktree .worktrees/${report.branch}.`,
      worktreeRules,
      "FIRST: gh pr checks <number> and gh run view <run> --log-failed for every failing run; read the actual failure output before editing. Classify each failure: spec drift from an intentional behavior change (update the spec + any transitional client code the change strands), environment/config (e.g. platform plan limits on scheduled jobs in vercel.json — migrate config, keep behavior), or a real product bug (fix at the root cause, not the symptom).",
      "Fix on THIS branch only, run the gates (" + testCommand + "), commit, push. If the same failure exists on descendant stack branches, say so in evidence with the exact cherry-pick/merge the parent must propagate; do not edit other worktrees.",
      "Re-check gh pr checks after pushing if time permits. Return complete=true only when checks pass or the remaining failure is documented in unresolved with log evidence.",
    ].join("\n"),
    label: `ci-${report.branch}`,
    schema: implSchema,
  }))) : [];
  const ciReports = ciResults.map((r, i) => compact(r, `ci-${prTargets[i].branch}`));

  // ---- Phase 5: verify mergeability and synthesize the landing order ----
  phase("Verify");
  const waveReports = [invCompact, ...rootReports, ...stackedReports, ...heldReports, ...ciReports];
  const verifier = await host.agent({
    input: [
      "Verify the overnight run's end state from GitHub itself (do not trust child summaries): for every PR below run gh pr view --json mergeable,mergeStateStatus,baseRefName,headRefName and gh pr checks; list any CONFLICTING or failing PR as unresolved with the exact files.",
      `PRs: ${JSON.stringify(prTargets.map(r => ({ branch: r.branch, prUrl: r.prUrl })))}`,
      "For each stack top branch, also dry-run: git merge-tree --write-tree origin/main <branch> and report its exit status (conflicts expected vs main after sibling landings are normal — name the files).",
      "Produce the exact merge order for the user: foundations to main first (any order), then stacked layers retargeting each PR to main as its base lands; flag any branch whose content can only land via its stack-top PR.",
      "evidence: per-PR mergeable/checks lines. unresolved: every PR not MERGEABLE/CLEAN after checks settle, and anything you could not verify.",
    ].join("\n"),
    label: "verify",
    schema: evidenceSchema,
  });
  const verifierReport = compact(verifier, "verify");

  const allReports = [...waveReports, verifierReport];
  const unresolved = allReports.flatMap(r => r.unresolved);
  const evidence = allReports.flatMap(r => r.evidence.map(value => ({ source: r.scope, ref: r.ref, value })));
  const reportNotes = allReports.flatMap(r => r.notes);
  const synthInput = {
    waves: {
      roots: rootReports.map(r => ({ scope: r.scope, branch: r.branch, prUrl: r.prUrl, tests: r.tests, complete: r.complete })),
      stacked: stackedReports.map(r => ({ scope: r.scope, branch: r.branch, prUrl: r.prUrl, tests: r.tests, complete: r.complete })),
      held: heldReports.map(r => ({ scope: r.scope, branch: r.branch, prUrl: r.prUrl, tests: r.tests, complete: r.complete })),
      ciFixes: ciReports.map(r => ({ scope: r.scope, branch: r.branch, prUrl: r.prUrl, complete: r.complete })),
    },
    evidence,
    unresolved,
    notes: [...reportNotes, ...synthesisNotes],
  };
  const synthesis = await host.agent({
    input: `Write the final overnight-run report for the user from ONLY this compact evidence: ${JSON.stringify(synthInput)}. Include: merge order, per-issue outcome (PR, tests, deviations), CI root causes found and fixed, and every unresolved item verbatim. Do not claim merged/landed anything — landing is the user's step.`,
    label: "synthesis",
    schema: evidenceSchema,
  });
  const synthesisSpilled = recordSpill(synthesis, "synthesis");
  const synthesisData = dataOf(synthesis);
  const synthesisUnresolved = Array.isArray(synthesisData?.unresolved) ? synthesisData.unresolved.filter(Boolean) : [];
  const synthesisComplete = synthesisData?.complete === true
    && Array.isArray(synthesisData.evidence) && synthesisData.evidence.length > 0
    && synthesisUnresolved.length === 0;
  if (!synthesisComplete && !synthesisSpilled) synthesisNotes.push("synthesis unavailable or incomplete");

  return {
    status: unresolved.length || synthesisUnresolved.length || synthesisNotes.length ? "partial" : "complete",
    plan: { roots, stacked, held },
    waves: synthInput.waves,
    evidence,
    unresolved: [...unresolved, ...synthesisUnresolved],
    synthesis: {
      ref: synthesis?.ref ?? null,
      data: synthesisData,
      text: synthesis?.text ?? null,
      notes: notesFor(synthesis, "synthesis"),
      error_kind: synthesis?.error_kind ?? null,
    },
    spilledResults,
    notes: [...reportNotes, ...synthesisNotes, ...notesFor(synthesis, "synthesis")],
  };
}


