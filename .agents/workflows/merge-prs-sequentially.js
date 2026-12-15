export default async function workflow(host) {
  const inputArgs = host.args && typeof host.args === "object" ? host.args : {};
  const requestedRaw = Array.isArray(inputArgs.prs) ? inputArgs.prs : [];
  const dryRun = inputArgs.dryRun === true;
  const deleteBranch = inputArgs.deleteBranch === true;

  const discoverySchema = {
    type: "object",
    required: ["complete", "evidence", "unresolved", "prs", "needs_user_decision", "decision_reason", "order_note"],
    properties: {
      complete: { type: "boolean" },
      evidence: { type: "array", items: { type: "string" } },
      unresolved: { type: "array", items: { type: "string" } },
      prs: { type: "array", items: { type: "string" } },
      needs_user_decision: { type: "boolean" },
      decision_reason: { type: "string" },
      order_note: { type: "string" },
    },
  };
  const prSchema = {
    type: "object",
    required: ["complete", "evidence", "unresolved", "pr", "status", "decision_reason", "merge_commit", "ci_conclusion"],
    properties: {
      complete: { type: "boolean" },
      evidence: { type: "array", items: { type: "string" } },
      unresolved: { type: "array", items: { type: "string" } },
      pr: { type: "string" },
      status: { type: "string", enum: ["merged", "dry_run_ready", "needs_user_decision", "failed"] },
      decision_reason: { type: "string" },
      merge_commit: { type: "string" },
      ci_conclusion: { type: "string" },
    },
  };
  const synthesisSchema = {
    type: "object",
    required: ["complete", "evidence", "unresolved", "summary", "decision_needed"],
    properties: {
      complete: { type: "boolean" },
      evidence: { type: "array", items: { type: "string" } },
      unresolved: { type: "array", items: { type: "string" } },
      summary: { type: "string" },
      decision_needed: { type: "string" },
    },
  };

  const notes = [];
  const spilled = [];
  const records = [];
  const merged = [];

  const setPhase = (title) => {
    try {
      if (typeof phase === "function") phase(title);
      else if (host && host.phase) host.phase(title);
    } catch (e) {}
  };
  const addLog = (message) => {
    try {
      if (typeof log === "function") log(message);
      else if (host && host.log) host.log(message);
    } catch (e) {}
  };
  const notesFor = (result, scope) => (
    typeof result?.notes === "string" && result.notes.trim()
      ? [{ source: scope, ref: result.ref ?? null, value: result.notes }]
      : []
  );
  function readCompleted(ref) {
    const fn = typeof readResult === "function" ? readResult : host.readResult;
    const parts = [];
    let offset = 0;
    for (;;) {
      const part = fn(ref, offset);
      parts.push(part.text);
      offset = part.nextOffset;
      if (part.done) break;
    }
    return JSON.parse(parts.join(""));
  }
  function dataOf(result, scope) {
    if (!result) return null;
    if (result.data_spilled_for_size === true && result.ref) {
      spilled.push({
        scope,
        ref: result.ref,
        submitted_payload_bytes: result.submitted_payload_bytes ?? null,
        submitted_payload_chars: result.submitted_payload_chars ?? null,
      });
      if (result.error_kind) return null;
      try {
        const full = readCompleted(result.ref);
        if (full && typeof full === "object") return full.data && typeof full.data === "object" ? full.data : full;
        return null;
      } catch (e) {
        return null;
      }
    }
    if (result.error_kind) return null;
    return result.data && typeof result.data === "object" ? result.data : null;
  }
  function compactPR(result, pr) {
    const scope = `pr-${pr}`;
    const d = dataOf(result, scope);
    const evidence = Array.isArray(d?.evidence) ? d.evidence.filter(Boolean) : [];
    const unresolved = Array.isArray(d?.unresolved) ? d.unresolved.filter(Boolean) : [];
    let status = d && ["merged", "dry_run_ready", "needs_user_decision", "failed"].includes(d.status) ? d.status : "failed";
    let decisionReason = typeof d?.decision_reason === "string" ? d.decision_reason.trim() : "";
    if ((status === "merged" || status === "dry_run_ready") && unresolved.length > 0) {
      status = "needs_user_decision";
      if (!decisionReason) decisionReason = unresolved.join("; ");
    }
    if (status !== "merged" && status !== "dry_run_ready" && !decisionReason) {
      decisionReason = unresolved[0]
        || (result === null ? "Child returned no result." : result?.error_kind ? `Child failed: ${result.error_kind}` : "Child returned no usable structured result.");
    }
    if (!d) unresolved.push(`${scope}: missing complete evidence result`);
    return {
      pr: String(d?.pr || pr),
      status,
      complete: d?.complete === true,
      evidence: [
        ...evidence,
        ...(typeof d?.merge_commit === "string" && d.merge_commit ? [`merge_commit: ${d.merge_commit}`] : []),
        ...(typeof d?.ci_conclusion === "string" && d.ci_conclusion ? [`ci_conclusion: ${d.ci_conclusion}`] : []),
      ],
      unresolved: status === "merged" || status === "dry_run_ready" ? [] : unresolved,
      decision_reason: decisionReason,
      merge_commit: typeof d?.merge_commit === "string" ? d.merge_commit : "",
      ci_conclusion: typeof d?.ci_conclusion === "string" ? d.ci_conclusion : "",
      ref: result?.ref ?? null,
      notes: notesFor(result, scope),
      error_kind: result?.error_kind ?? null,
    };
  }

  let order = [];
  let blocked = null;
  let discovery = null;

  setPhase("Discover PRs");
  if (requestedRaw.length > 0) {
    order = [...new Set(requestedRaw.map((value) => String(value).trim()).filter(Boolean))];
    notes.push({ source: "args", ref: null, value: `User-listed PRs, preserving the given order: ${order.join(", ")}` });
  } else {
    const disc = await host.agent({
      label: "Discover open PRs",
      phase: "Discover PRs",
      schema: discoverySchema,
      input: [
        "Discover the PRs to merge. Make NO changes: do not check out branches, push, comment, or merge anything.",
        "",
        "1. Confirm the workspace is a GitHub repo and the CLI works: run `git remote -v`, `gh auth status`, and `gh repo view --json nameWithOwner,defaultBranchRef`. If `gh` is missing, unauthenticated, or there is no GitHub remote, return complete=false, needs_user_decision=true, decision_reason naming the exact blocker, and prs=[].",
        "2. List open PRs: `gh pr list --state open --limit 100 --json number,title,url,baseRefName,headRefName,isDraft,createdAt,mergeable,reviewDecision`. Inspect the actual JSON output; do not guess.",
        "3. Compute the merge order deterministically: a PR whose baseRefName equals another listed PR's headRefName must come after that PR (stacked PRs merge bottom-up). Among PRs with no such dependency, order by createdAt ascending, then number ascending. Keep PRs targeting the same base together where the dependency rule allows. Explain the resulting order in order_note.",
        "4. Include every open PR in the list, including drafts (the per-PR step will stop at a draft when its turn comes). Return prs as PR numbers as strings, in merge order.",
        "If there are no open PRs, return complete=true, prs=[], needs_user_decision=false.",
        "evidence: short strings, each a command plus its key output (repo, PR count, the ordered list). unresolved: any gap, e.g. if the list was truncated at the 100 limit. decision_reason: empty unless needs_user_decision is true.",
      ].join("\n"),
    });
    const d = dataOf(disc, "discovery");
    const evidence = Array.isArray(d?.evidence) ? d.evidence.filter(Boolean) : [];
    const unresolved = Array.isArray(d?.unresolved) ? d.unresolved.filter(Boolean) : [];
    const prs = Array.isArray(d?.prs) ? [...new Set(d.prs.map((value) => String(value).trim()).filter(Boolean))] : [];
    discovery = {
      complete: d?.complete === true,
      evidence,
      unresolved,
      prs,
      order_note: typeof d?.order_note === "string" ? d.order_note : "",
      needs_user_decision: d?.needs_user_decision === true,
      decision_reason: typeof d?.decision_reason === "string" ? d.decision_reason.trim() : "",
      ref: disc?.ref ?? null,
      notes: notesFor(disc, "discovery"),
      error_kind: disc?.error_kind ?? null,
    };
    if (!d || discovery.needs_user_decision || (discovery.complete !== true && prs.length === 0)) {
      blocked = {
        stage: "discovery",
        pr: null,
        status: "needs_user_decision",
        decision_reason: discovery.decision_reason || unresolved[0] || "Discovery returned no usable PR list.",
        merge_commit: "",
        ci_conclusion: "",
        ref: discovery.ref,
      };
    } else {
      order = prs;
    }
  }

  if (!blocked && order.length === 0) {
    return {
      status: "no_prs_to_merge",
      dryRun,
      deleteBranch,
      requested: [],
      merged,
      dryRunReady: [],
      blocked: null,
      discovery,
      results: records,
      notes: [...notes, ...(discovery ? discovery.notes : [])],
      spilledResults: spilled,
      synthesis: { ref: null, data: null, text: null, notes: [], error_kind: null },
      unresolved: discovery ? discovery.unresolved : [],
    };
  }

  setPhase("Merge PRs sequentially");
  for (let i = 0; i < order.length && !blocked; i += 1) {
    const pr = order[i];
    addLog(`Handling PR ${pr} (${i + 1} of ${order.length})`);
    const prevRefs = records.map((record) => record.ref).filter(Boolean).join("\n");
    const result = await host.agent({
      label: `Merge PR ${pr}`,
      phase: "Merge PRs sequentially",
      schema: prSchema,
      input: [
        `Handle exactly ONE pull request end to end: ${pr}. This is step ${i + 1} of ${order.length} in a strict sequence. PRs already merged in this run (do not redo or re-check them): ${JSON.stringify(merged)}. PRs still queued after this one (do not touch them): ${JSON.stringify(order.slice(i + 1))}.`,
        prevRefs ? `Earlier step results, for context only:\n${prevRefs}` : "",
        `dryRun=${dryRun}. deleteBranch=${deleteBranch}.`,
        "",
        "Safety rules, no exceptions: never use `--admin` or any bypass of required checks, reviews, or branch protection. Never force-push. Never stash, reset, commit, or discard pre-existing uncommitted user work. Never merge any PR other than this one. Never print secrets or tokens.",
        "",
        "Step 1 - Identity and state. Run `gh pr view ${pr} --json number,title,url,state,isDraft,headRefName,baseRefName,mergeable,mergeStateStatus,reviewDecision,createdAt,author` (add fields if needed), `gh repo view --json mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed,deleteBranchOnMerge`, `git status --porcelain`, and `git branch --show-current`. Record the current branch so you can restore it. If the worktree has uncommitted changes that are not yours, stop: status=needs_user_decision, decision_reason naming the dirty files. If the PR is already MERGED (verified in the JSON), return status=merged with that merge commit and note it was already merged. If CLOSED without merging, return needs_user_decision. If it is a draft, or required reviews are missing, or reviewDecision is CHANGES_REQUESTED, do not merge: return needs_user_decision with decision_reason stating exactly what is missing.",
        "",
        "Step 2 - CI must be green before merging. Run `gh pr checks ${pr} --watch` and wait until every check completes. If the shell timeout cuts the watch short, re-check with `gh pr checks ${pr}` and keep polling; never merge while checks are pending. If checks fail, inspect the logs (`gh run view <run-id> --log-failed`): return needs_user_decision with the failing check names and the relevant log lines, unless a failure is clearly an unrelated flake with evidence - then you may rerun that run once (`gh run rerun <run-id> --failed`) and wait again. If checks stay pending or queued with no progress for about 30 minutes, return needs_user_decision describing what is stalled.",
        "",
        "Step 3 - Conflicts and freshness. If mergeable is CONFLICTING, or the branch is behind a base that requires up-to-date branches, resolve it now: `gh pr checkout ${pr}`, then bring the base in (`git merge <baseRefName>`, or `gh pr update-branch ${pr}` where appropriate). Read both sides of every conflict (`git log`, `git diff <base>...HEAD -- <file>`) before editing. You may auto-resolve only unambiguous conflicts: whitespace/formatting, imports, additive changes in different places, generated files (regenerate them with the project's own command, e.g. the lockfile/package-manager command - never hand-edit generated output), and test updates that follow mechanically from a base change. You must stop and ask the user when the conflict is semantic: the same logic changed incompatibly on both sides, delete-vs-modify, rename collisions, binary files, database migrations or schema, auth/security-sensitive code, both sides adding the same file differently, or anything where you cannot run the relevant tests. To stop cleanly: `git merge --abort` if a merge is in progress, restore the original branch, verify `git status --porcelain` is clean, push nothing, and return needs_user_decision whose decision_reason lists the conflicted files, what each side changed, and the choices the user has.",
        "After resolving: run the project's relevant tests and lint/typecheck for the touched and conflicted files (discover the commands from repo docs/package.json/Makefile). If tests fail and the fix is not mechanical and unambiguous, do not push: return needs_user_decision with the failing output. If tests pass, commit the resolution with a normal commit and `git push` (no force). Then go back to Step 2 and wait for the full CI suite again. Repeat Steps 2-3 at most 3 update cycles; if it still conflicts or CI keeps failing, return needs_user_decision.",
        "",
        dryRun
          ? "Step 4 - DRY RUN: make no mutations at all - no checkout-for-writing, no commits, no pushes, no merge. If everything above shows the PR is mergeable with green CI (or would be after mechanical conflict resolution you describe but do not perform), return status=dry_run_ready and describe in evidence what would happen. If a user decision would be needed, return needs_user_decision as described."
          : "Step 4 - Merge. Re-verify immediately before merging: state OPEN, mergeable MERGEABLE, all required checks passing, reviews satisfied. Merge with the repo's preferred allowed method: merge commit if mergeCommitAllowed, else squash if squashMergeAllowed, else rebase. Use `gh pr merge ${pr} --merge` (or --squash/--rebase to match). Add --delete-branch only if deleteBranch is true above; otherwise leave the branch alone. If GitHub refuses the merge for a protection reason, return needs_user_decision quoting the refusal.",
        "",
        "Step 5 - After the merge (skip in dry-run). Verify with `gh pr view ${pr} --json state,mergedAt,mergeCommit` that state is MERGED and record the merge commit OID. Then check the base branch CI: `gh run list --branch <baseRefName> --limit 3`; if a run exists for the merge commit, watch it to completion (`gh run watch <run-id>` or poll). If post-merge CI fails, return needs_user_decision (with merge_commit filled in) so the sequence stops before the next PR - the PR is merged, but the base branch is red and the user must decide. If no run appears and the base has no CI, record that in ci_conclusion.",
        "",
        "Step 6 - Leave the workspace tidy: check out the original branch recorded in Step 1 if you checked out the PR branch, and confirm `git status --porcelain` shows nothing of yours uncommitted.",
        "",
        "Return the schema: pr as returned by gh; merge_commit as the full OID or empty string; ci_conclusion as a short phrase like 'pass - PR checks green, post-merge run 123 success' or 'no base-branch CI configured'; evidence as at most about 12 short strings, each a command plus its decisive output (state/mergeable before merge, check results, conflict files if any, tests run, merge command result, post-merge verification); unresolved empty only when status is merged or dry_run_ready; decision_reason empty only when status is merged or dry_run_ready, otherwise the exact decision or blocker for the user, with file names and options where relevant. Set complete=true only if you actually performed and verified every applicable step above.",
      ].filter(Boolean).join("\n"),
    });
    const rec = compactPR(result, pr);
    records.push(rec);
    if (rec.status === "merged") {
      merged.push({ pr: rec.pr, merge_commit: rec.merge_commit, ci_conclusion: rec.ci_conclusion, ref: rec.ref });
    } else if (rec.status === "dry_run_ready") {
      // Dry-run only: ready, but not merged; keep going so every PR is assessed.
    } else {
      blocked = {
        stage: "merge",
        pr: rec.pr,
        status: rec.status,
        decision_reason: rec.decision_reason,
        merge_commit: rec.merge_commit,
        ci_conclusion: rec.ci_conclusion,
        ref: rec.ref,
      };
    }
  }

  const allNotes = [
    ...notes,
    ...(discovery ? discovery.notes : []),
    ...records.flatMap((record) => record.notes),
  ];

  setPhase("Summarize");
  let synthesisReport = { ref: null, data: null, text: null, notes: [], error_kind: null };
  const synthesisResult = await host.agent({
    label: "Summarize merge run",
    phase: "Summarize",
    schema: synthesisSchema,
    input: [
      "Summarize this sequential PR-merge run for the user, using ONLY the compact JSON below. Do not invent outcomes, commits, or CI results that are not in it. Preserve every unresolved item and every child note by mentioning them or listing them in unresolved.",
      "",
      JSON.stringify({
        dryRun,
        order,
        merged,
        dryRunReady: records.filter((r) => r.status === "dry_run_ready").map((r) => r.pr),
        blocked,
        discovery: discovery ? { complete: discovery.complete, evidence: discovery.evidence, unresolved: discovery.unresolved, order_note: discovery.order_note, prs: discovery.prs } : null,
        results: records.map((r) => ({ pr: r.pr, status: r.status, complete: r.complete, evidence: r.evidence, unresolved: r.unresolved, decision_reason: r.decision_reason, merge_commit: r.merge_commit, ci_conclusion: r.ci_conclusion, ref: r.ref })),
        notes: allNotes,
      }),
      "",
      "summary: 2-5 sentences: which PRs merged (with merge commits), where the run stopped and why, and what remains queued. decision_needed: if blocked is present, the exact question the user must answer, including the options from decision_reason; otherwise an empty string. evidence: the decisive per-PR facts copied from the JSON. unresolved: anything from the JSON that is unresolved, plus 'synthesis gaps' if the JSON itself is missing a usable result for a PR.",
    ].join("\n"),
  });
  {
    const d = dataOf(synthesisResult, "synthesis");
    synthesisReport = {
      ref: synthesisResult?.ref ?? null,
      data: d,
      text: synthesisResult?.text ?? null,
      notes: notesFor(synthesisResult, "synthesis"),
      error_kind: synthesisResult?.error_kind ?? null,
    };
    if (!d) allNotes.push({ source: "synthesis", ref: synthesisReport.ref, value: "synthesis unavailable or incomplete; deterministic per-PR records above are authoritative" });
  }

  return {
    status: blocked ? "stopped_needs_user_decision_or_failed" : dryRun ? "complete_dry_run" : "complete_all_merged",
    dryRun,
    deleteBranch,
    requested: order,
    merged,
    dryRunReady: records.filter((r) => r.status === "dry_run_ready").map((r) => ({ pr: r.pr, ref: r.ref })),
    blocked,
    discovery,
    results: records,
    notes: [...allNotes, ...synthesisReport.notes],
    spilledResults: spilled,
    synthesis: synthesisReport,
    unresolved: [
      ...(discovery ? discovery.unresolved : []),
      ...records.flatMap((r) => r.unresolved),
    ],
  };
}
