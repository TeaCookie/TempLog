// Spin up the local emulator stack: Docker Desktop (if needed) ->
// `docker compose --profile emulator up` (app + Postgres db +
// firebase-emulator, with compose.override.yaml Firebase wiring) ->
// wait for every port -> independently verify -> final summary.
//
// The summary ALWAYS lists the email-verification and SMS code
// endpoints (also returned top-level as `codeEndpoints`, even if a
// child fails) so the user can open them directly:
//   Email verification codes:
//     GET http://localhost:9099/emulator/v1/projects/demo-templog/oobCodes
//     Header: Authorization: Bearer owner
//   SMS / phone verification codes:
//     GET http://localhost:9099/emulator/v1/projects/demo-templog/verificationCodes
//     Header: Authorization: Bearer owner
// This workflow never calls those endpoints, never reads their
// output, and triggers no codes — listing them is all it does.
// Both endpoints are also returned top-level as `urls.emailVerificationCodes`
// and `urls.smsCodes`, as `endpointRows`, and as an `endpointTable` Markdown
// table for the final summary table; if a synthesis summary ever drops
// one, the return step appends the missing row(s) deterministically.
// Fallback the user can use themselves: the emulator container logs
// (`docker compose --profile emulator logs firebase-emulator`) print
// verify links and "use the code ..." lines to stdout.
//
// Args (all optional):
//   build: boolean — pass --build to `docker compose up` (default true)
//
// Launch by name; do not paste the script inline:
//   workflow name="spin-up-emulator-stack"

export default async function workflow(host) {
  const inputArgs = host.args && typeof host.args === "object" ? host.args : {};
  const build = inputArgs.build !== false;

  const PROJECT = "demo-templog";
  const HOST = "localhost:9099";
  const codeEndpoints = {
    emailVerificationCodes: {
      method: "GET",
      url: `http://${HOST}/emulator/v1/projects/${PROJECT}/oobCodes`,
      header: "Authorization: Bearer owner",
      trigger: "App email-verification flow (accounts:sendOobCode requestType=VERIFY_EMAIL with the user's idToken)",
    },
    smsCodes: {
      method: "GET",
      url: `http://${HOST}/emulator/v1/projects/${PROJECT}/verificationCodes`,
      header: "Authorization: Bearer owner",
      trigger: "App phone/MFA enrollment flow (accounts:sendVerificationCode {phoneNumber, recaptchaToken:'dummy'})",
    },
    logFallback: "docker compose --profile emulator logs firebase-emulator prints 'To verify the email address ...' links and 'use the code ...' SMS/MFA lines",
  };

  const stepSchema = {
    type: "object",
    required: ["complete", "evidence", "unresolved"],
    properties: {
      complete: { type: "boolean" },
      evidence: { type: "array", items: { type: "string" } },
      unresolved: { type: "array", items: { type: "string" } },
    },
  };
  const synthesisSchema = {
    type: "object",
    required: ["complete", "evidence", "unresolved", "summary"],
    properties: {
      complete: { type: "boolean" },
      evidence: { type: "array", items: { type: "string" } },
      unresolved: { type: "array", items: { type: "string" } },
      summary: { type: "string" },
    },
  };

  const setPhase = (title) => {
    try { if (typeof phase === "function") phase(title); else if (host && host.phase) host.phase(title); } catch (e) {}
  };
  const addLog = (message) => {
    try { if (typeof log === "function") log(message); else if (host && host.log) host.log(message); } catch (e) {}
  };
  const notesFor = (result, scope) => (
    typeof result?.notes === "string" && result.notes.trim()
      ? [{ source: scope, ref: result.ref ?? null, value: result.notes }]
      : []
  );
  const dataOf = (result) => (
    result !== null && !result.error_kind && result.data && typeof result.data === "object" ? result.data : null
  );
  const compact = (result, scope) => {
    const data = dataOf(result);
    const evidence = data && Array.isArray(data.evidence) ? data.evidence.filter(Boolean) : [];
    const declared = data && Array.isArray(data.unresolved) ? data.unresolved.filter(Boolean) : [];
    const complete = data?.complete === true && evidence.length > 0 && declared.length === 0;
    return {
      scope,
      ref: result?.ref ?? null,
      complete,
      evidence,
      notes: notesFor(result, scope),
      unresolved: complete ? [] : (declared.length ? declared : [`${scope}: missing complete evidence result`]),
    };
  };

  setPhase("Spin up emulator stack");
  addLog(`spin-up-emulator-stack: build=${build}`);

  const spinUp = await host.agent({
    input: [
      "Spin up the TempLog emulator stack in this repo (Windows PowerShell; run commands from the repo root). Steps:",
      "1. Ensure the Docker daemon is up: run `docker info`. If it fails, start Docker Desktop with Start-Process on \"$env:LOCALAPPDATA\\Programs\\DockerDesktop\\Docker Desktop.exe\" (fallback: C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe), then poll `docker info` every few seconds for up to 2 minutes until it succeeds.",
      `2. Run: docker compose --profile emulator up${build ? " --build" : ""} -d`,
      "3. Wait (poll up to ~3 minutes; the firebase-emulator container reinstalls firebase-tools on each boot and the app waits for it via mock-auth-sync) until ALL of these respond: http://localhost:5173/ -> 200, http://localhost:3001/ -> any HTTP status (404 on / is fine, the API is listening), http://localhost:9099/ -> 200, http://localhost:4000/ -> 200. The db host port is 5438 (compose.override.yaml; a local Postgres owns 5432).",
      "4. Collect evidence: `docker compose --profile emulator ps` output; app log lines showing `[mock-auth-sync] done`, `VITE ... ready`, and `TempLog API listening on http://localhost:3001`; the db container status (healthy).",
      "Do NOT run `docker compose down`. Do NOT call the emulator code endpoints (oobCodes / verificationCodes) or trigger any verification codes — you do not need their output. Return complete=true only if every endpoint responded and the logs show sync + Vite + API up; otherwise list exactly what is still down in unresolved. Put the decisive command output lines in evidence.",
    ].join("\n"),
    schema: stepSchema,
    label: "spin-up",
  });
  const spinUpReport = compact(spinUp, "spin-up");
  addLog(`spin-up ${spinUpReport.complete ? "complete" : "incomplete"}: ${spinUpReport.unresolved.join("; ") || "all endpoints up"}`);

  setPhase("Verify emulator stack");
  const verify = await host.agent({
    input: [
      "Independently verify the emulator stack is up (Windows PowerShell, repo root). Do not trust prior reports; check fresh:",
      "1. `docker compose --profile emulator ps` — quote each service, status (db must be healthy), and published ports.",
      "2. HTTP status for http://localhost:5173/ (expect 200), http://localhost:3001/ (expect any HTTP status incl. 404 — API listening), http://localhost:9099/ (expect 200), http://localhost:4000/ (expect 200).",
      "3. App logs (`docker compose --profile emulator logs --tail 25 app`): quote the [mock-auth-sync] created lines naming each synced account (manager/owner/recorder @example.test) and the done line, Vite ready line, and 'TempLog API listening' line if present.",
      "Do NOT call the emulator code endpoints (oobCodes / verificationCodes) or trigger any verification codes — you do not need their output. Return complete=true only if all containers are up and all four HTTP checks respond; list anything down in unresolved.",
    ].join("\n"),
    schema: stepSchema,
    label: "verify",
  });
  const verifyReport = compact(verify, "verify");

  const reports = [spinUpReport, verifyReport];
  const unresolved = reports.flatMap((r) => r.unresolved);
  const evidence = reports.flatMap((r) => r.evidence.map((value) => ({ source: r.scope, ref: r.ref, value })));
  const refs = reports.map((r) => r.ref).filter(Boolean);
  const reportNotes = reports.flatMap((r) => r.notes);

  setPhase("Summarize");
  const synthesis = await host.agent({
    input: [
      "Write the final summary of the emulator-stack spin-up from this evidence (refs: " + refs.join(", ") + "):",
      JSON.stringify({ evidence, unresolved, notes: reportNotes }),
      "",
      "The summary MUST include a Markdown table row for each code endpoint in a section titled 'Email verification & SMS code endpoints' (shape: | label | GET <verbatim URL> | header |; the next two lines give the verbatim URLs and headers — list these endpoints only):",
      `- Email verification codes: GET ${codeEndpoints.emailVerificationCodes.url} (header: Authorization: Bearer owner)`,
      `- SMS codes: GET ${codeEndpoints.smsCodes.url} (header: Authorization: Bearer owner)`,
      "List the endpoints so the user can open them directly. Do NOT fetch or read those endpoints, do NOT trigger any codes, and include NO codes, links, or endpoint output in the summary — the user opens them themselves.",
      "- How codes get triggered (for the user's own testing): email = app verification flow / accounts:sendOobCode requestType=VERIFY_EMAIL; SMS = accounts:sendVerificationCode {phoneNumber, recaptchaToken:'dummy'}.",
      "- Log fallback: docker compose --profile emulator logs firebase-emulator prints verify links and 'use the code' lines.",
      "Keep the summary concise (under ~1800 characters). Return an EMPTY evidence array [] — the parent report already retains all evidence; echoing it back overflows the result size limit and loses the summary. Put only genuinely unresolved items in unresolved.",
      "Also include: app URL http://localhost:5173, API http://localhost:3001, Emulator UI http://localhost:4000, db host port 5438, the synced test accounts (manager/owner/recorder @example.test) if the evidence shows them, Docker Desktop start note if relevant, and the stop command `docker compose --profile emulator down`. Put any incomplete item in unresolved instead of inventing success.",
    ].join("\n"),
    schema: synthesisSchema,
    label: "synthesis",
  });
  let synthesisData = dataOf(synthesis);
  if (!synthesisData && synthesis?.data_spilled_for_size === true && synthesis?.ref) {
    // Synthesis submission exceeded the inline size limit and was spilled;
    // read the complete accepted result back before giving up on the summary.
    try {
      const readFn = typeof readResult === "function" ? readResult : host.readResult;
      const parts = [];
      let offset = 0;
      for (;;) {
        const part = readFn(synthesis.ref, offset);
        parts.push(part.text);
        offset = part.nextOffset;
        if (part.done) break;
      }
      const parsed = JSON.parse(parts.join(""));
      synthesisData = parsed?.data && typeof parsed.data === "object" ? parsed.data : parsed;
    } catch (e) {
      synthesisData = null;
    }
  }
  const synthesisUnresolved = synthesisData && Array.isArray(synthesisData.unresolved)
    ? synthesisData.unresolved.filter(Boolean)
    : ["synthesis unavailable or incomplete"];
  const allUnresolved = [...unresolved, ...synthesisUnresolved.filter((u) => !unresolved.includes(u))];

  // Guaranteed code-endpoint table: both endpoints belong in the final
  // summary table the user sees, even if the synthesis summary drops
  // one or lists it only in prose.
  const endpointRows = [
    { label: "Email verification codes (oobCodes)", method: "GET", url: codeEndpoints.emailVerificationCodes.url, header: codeEndpoints.emailVerificationCodes.header },
    { label: "SMS codes (verificationCodes)", method: "GET", url: codeEndpoints.smsCodes.url, header: codeEndpoints.smsCodes.header },
  ];
  const rowLine = (r) => `| ${r.label} | ${r.method} ${r.url} | ${r.header} |`;
  const endpointTable = [
    "| Code endpoint | Method & URL | Header |",
    "| --- | --- | --- |",
    ...endpointRows.map(rowLine),
  ].join("\n");
  let finalSummary = synthesisData?.summary ?? null;
  const inTableRow = (r) => !!finalSummary && finalSummary.split("\n").some((line) => line.includes(r.url) && line.includes("|"));
  const missingRows = endpointRows.filter((r) => !inTableRow(r));
  if (missingRows.length) {
    const append = [
      "",
      "## Email verification & SMS code endpoints",
      "| Code endpoint | Method & URL | Header |",
      "| --- | --- | --- |",
      ...missingRows.map(rowLine),
    ].join("\n");
    finalSummary = `${finalSummary ?? "Emulator stack spin-up complete."}${append}`;
  }

  return {
    status: allUnresolved.length ? "partial" : "complete",
    args: { build },
    urls: {
      app: "http://localhost:5173",
      api: "http://localhost:3001",
      authEmulator: "http://localhost:9099",
      emulatorUi: "http://localhost:4000",
      dbHostPort: 5438,
      emailVerificationCodes: codeEndpoints.emailVerificationCodes.url,
      smsCodes: codeEndpoints.smsCodes.url,
    },
    codeEndpoints,
    endpointRows,
    endpointTable,
    summary: finalSummary,
    synthesis: { ref: synthesis?.ref ?? null, notes: notesFor(synthesis, "synthesis"), error_kind: synthesis?.error_kind ?? null },
    evidence,
    unresolved: allUnresolved,
    notes: [...reportNotes, ...notesFor(synthesis, "synthesis")],
    children: reports.map((r) => ({ scope: r.scope, ref: r.ref, complete: r.complete })),
  };
}
