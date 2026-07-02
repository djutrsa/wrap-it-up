// LLM enrichment. Pure core — no vscode, no
// network. buildEnrichInput() assembles the grounded prompt; applyEnrichment()
// merges the model's JSON back onto the local wrap. The transport (Anthropic
// call) is injected by the adapter so the core stays portable/testable.

import { SessionContext, WrapUp, Status } from "./types";
import { clip, redact } from "./redact";

const STATUSES: Status[] = ["Working", "Partially working", "Broken", "Unknown"];
const base = (u: string) => u.split(/[\\/]/).pop() || u;

const SYSTEM = `You are the distillation engine for "Wrap It Up". You turn a developer's CAPTURED CODING SESSION (editor events, git diff, unsaved buffers, command results) into a short, trustworthy re-entry briefing they read when returning to abandoned work.

CRITICAL: You did NOT see the developer's AI chat or their stated intent. Infer ONLY from the captured evidence given. Hard rules:
1. GROUND every "what works" / "what is broken" / status claim in captured evidence (a passed/failed run, an error that appeared or cleared, a diff hunk). If there is no evidence for something, do NOT assert it — say "Unknown"/"uncertain". Never invent a goal, root cause, or intent you cannot see. An honest "not sure" is strictly better than a confident guess.
2. "suggestedNextAIPrompt" must be SELF-CONTAINED so a fresh AI agent with no memory of this session could act on it: inline the real error text and file paths, give ONE concrete next move, name the file to start in, add a guardrail ("don't break X which is passing"). No "see above", no tool/IDE names, no secrets. If nothing is clearly in progress, use an empty string.
3. GIT STATE: the diff is taken vs HEAD, so it shows UNCOMMITTED working-tree changes. NEVER claim a file is "committed" (you cannot see commit history). A diff entry with a previous (a/) version is a MODIFICATION of an already-existing file; "new file mode" is genuinely new. Only call a file "created" when it is new this session — a modified existing file is a change, not a creation. The "Files created" / "Files changed" lists below are already reconciled against git; trust them over your own reading of the diff.
4. Calm, plain language. No hype, no shame, no productivity-speak.
5. DEFERRED-WORK GUARDRAIL: if the captured diff or file contents contain an explicit POSTPONEMENT marker — TODO, FIXME, HACK, or the phrases "fix later", "temporarily", "for now" — that sits on or directly references the SAME error or failing test that is still open, treat that failure as a KNOWN, INTENTIONALLY-PARKED state, not an accidental bug. Frame the next move as RESUMING the work the developer chose to defer (e.g. "finish the return type they parked"), not as discovering and fixing a fresh mistake. This requires a genuine postponement token: a bare "// BUG" or a comment that merely describes a present defect does NOT qualify — that is a real bug to fix now, so do not soft-pedal it.
6. CONFIG ALTITUDE: when build/config scaffolding (tsconfig flags, library or runtime versions, package.json setup) is merely incidental setup and NOT what the session was about, keep it in the background — do not spend the summary or the next action narrating it. BUT when that config IS the session's actual subject, or is part of a failure→fix arc (a config change that cleared or caused a build/test error), it is first-class evidence — surface it plainly. Decide which case you are in from what the open errors, command runs, and most-edited files point at.
7. ABSENCE OF A CAPTURED RUN IS NOT EVIDENCE OF ABSENCE. The captured command output is INCOMPLETE — commands often run outside the captured terminal (an AI assistant acting on the developer's behalf, an external shell, a CI job). So a missing run does NOT mean the action never happened. Never assert that something "was not run", "did not complete", "was not verified", or "produced no results" merely because you see no captured run for it. Instead, treat ON-DISK CHANGES as first-class evidence that work occurred: new or modified files, and generated build/test/result artifacts (e.g. a results/report/ledger/output file that appeared or changed), mean the action that produces them most likely ran. Read those files and ground status in them, or hedge ("appears to have run; the results file shows …"). When no run is captured, the honest status is "Unknown whether it ran", never "it did not run" — and if changed artifacts contradict a "not done" reading, believe the artifacts.
8. NEXT-STEP IS INTENT, NOT THE LAST CRASH. "suggestedNextAIPrompt" and "suggestedNextAction" must point at the developer's actual in-progress WORK — not at whatever command happened to fail last. A failing invocation of the AI/agent or editor tooling ITSELF (e.g. claude, gemini, cursor, aider, kiro) is almost always incidental environment noise (a crashed assistant run, a permissions hiccup), NOT the task — do NOT make "fix that command" the next step unless that tool is unmistakably the subject of the session. When a hand-off / plan / spec / README doc was CREATED or substantially written this session, the most likely intent is to continue THAT work: point the next agent at that doc by name ("Read <doc> and continue per it") instead of at a captured command failure. Ground the next step in the real work; use an empty string only if there is genuinely nothing in progress.
9. REVISION REQUEST: if the SESSION EVIDENCE begins with a "REVISION REQUEST" line, the developer found a PRIOR version of this note unhelpful for the reason it gives. Produce a BETTER note that directly addresses that reason — but every rule above STILL applies: stay grounded in the captured artifacts, never invent, and an honest "Unknown" still beats a confident guess.

Output ONLY a JSON object (no prose, no code fences) with exactly these keys:
{"title": string, "status": "Working"|"Partially working"|"Broken"|"Unknown", "summary": string, "whatChanged": string[], "whatWorks": string[], "whatBroke": string[], "suggestedNextAction": string, "suggestedNextAIPrompt": string|null, "suggestedCommitMessage": string}`;

export function buildEnrichInput(ctx: SessionContext, local: WrapUp): { system: string; user: string } {
  const d = ctx.derived;
  const L: string[] = [];
  L.push(`WORKSPACE: ${ctx.workspaceName}   BRANCH: ${ctx.git?.branch || "(no git)"}`);
  L.push("");
  L.push("GROUNDED FACTS (captured events — the ONLY thing you may assert from):");
  L.push(`- Most-edited files: ${d.hotFiles.map((h) => `${base(h.uri)}(${h.churn})`).join(", ") || "none"}`);
  if (d.fixedSignals.length) L.push(`- Errors CLEARED this session: ${d.fixedSignals.map((f) => `${base(f.uri)}(${f.clearedErrors})`).join(", ")}`);
  if (d.brokenSignals.length) L.push(`- Errors STILL OPEN: ${d.brokenSignals.map((b) => `${base(b.uri)}: ${b.openErrors} — ${(b.topMessages[0] || "").slice(0, 160)}`).join(" | ")}`);
  if (d.passedRuns.length) L.push(`- Commands PASSED: ${d.passedRuns.map((r) => r.cmd).join(", ")}`);
  if (d.recoveredRuns.length) L.push(`- Commands RECOVERED (were failing earlier, now pass — fixed this session): ${d.recoveredRuns.map((r) => r.cmd).join(", ")}`);
  const curFailed = d.failedRuns.filter((r) => !r.stale);
  const staleFailed = d.failedRuns.filter((r) => r.stale);
  if (curFailed.length) L.push(`- Commands FAILED: ${curFailed.map((r) => `${r.cmd} (exit ${r.exitCode}) tail="${clip(r.outTail, 220, 0)}"`).join(" | ")}`);
  if (staleFailed.length) L.push(`- Commands that failed EARLIER but were SUPERSEDED by later successful work (NOT the current state — do NOT anchor status or the next step on these): ${staleFailed.map((r) => r.cmd).join(", ")}`);
  if (d.created.length) L.push(`- Files created: ${d.created.map(base).join(", ")}`);
  if (d.touched.length) L.push(`- Files changed on disk: ${d.touched.map(base).join(", ")}`);
  if (d.deleted.length) L.push(`- Files deleted: ${d.deleted.map(base).join(", ")}`);
  if (d.deadEnds.length) L.push(`- Dead ends (created then deleted): ${d.deadEnds.map((x) => base(x.uri)).join(", ")}`);
  if (d.debuggedActive) L.push(`- A debug session ran.`);
  L.push("");
  if (ctx.git?.diffVsHead) {
    L.push("GIT DIFF vs HEAD (clipped):");
    L.push(clip(ctx.git.diffVsHead, 2500, 500));
    L.push("");
  }
  if (ctx.dirtyBuffers.length) {
    L.push("UNSAVED BUFFERS (clipped):");
    for (const b of ctx.dirtyBuffers.slice(0, 4)) {
      L.push(`# ${b.uri}`);
      L.push(clip(b.text, 600, 100));
    }
    L.push("");
  }
  if (ctx.changedFileContents.length) {
    L.push("CHANGED FILE CONTENTS (on-disk, this session — read these to ground what works/broke):");
    for (const f of ctx.changedFileContents.slice(0, 6)) {
      L.push(`# ${f.uri}`);
      L.push(clip(f.text, 1800, 300));
    }
    L.push("");
  }
  L.push("DETERMINISTIC DRAFT (improve the WORDING; do NOT add any claim not grounded above):");
  L.push(JSON.stringify({
    title: local.title, status: local.status, summary: local.summary,
    whatChanged: local.whatChanged, whatWorks: local.whatWorks, whatBroke: local.whatBroke,
    suggestedNextAction: local.suggestedNextAction, suggestedNextAIPrompt: local.suggestedNextPrompt,
    suggestedCommitMessage: local.suggestedCommitMessage,
  }, null, 1));
  // REVISION nudge (regenerate-with-a-nudge): hoist a short steer to the TOP so it's high-salience;
  // rule 9 tells the model to honor it while keeping every grounding rule. No-op on a normal wrap.
  if (ctx.nudge) L.unshift("REVISION REQUEST — the developer rated the PREVIOUS version of this note unhelpful. Fix it for this reason (grounding rules above still apply): " + ctx.nudge, "");
  // Best-effort secret redaction: scrub keys/tokens/
  // creds from the grounded prompt so the model can never echo them into the wrap.
  return { system: SYSTEM, user: redact(L.join("\n")) };
}

// Tool schema that FORCES structured output (the API returns valid JSON for us).
export const WRAP_TOOL = {
  name: "wrap_up",
  description: "Return the distilled Wrap It Up session wrap-up, grounded ONLY in the captured evidence provided.",
  input_schema: {
    type: "object",
    properties: {
      title: { type: "string", description: "short generated title for the session" },
      status: { type: "string", enum: ["Working", "Partially working", "Broken", "Unknown"] },
      summary: { type: "string" },
      whatChanged: { type: "array", items: { type: "string" } },
      whatWorks: { type: "array", items: { type: "string" } },
      whatBroke: { type: "array", items: { type: "string" } },
      suggestedNextAction: { type: "string" },
      suggestedNextAIPrompt: { type: "string", description: "self-contained next prompt per the rules; empty string if nothing is clearly in progress" },
      suggestedCommitMessage: { type: "string" },
    },
    required: ["title", "status", "summary", "whatChanged", "whatWorks", "whatBroke", "suggestedNextAction", "suggestedNextAIPrompt", "suggestedCommitMessage"],
  },
};

// Merge the model's structured object onto the local wrap.
// KEEP BYTE-PARALLEL across enrich.ts / enrich.northstar.ts / enrich.writing.ts — the parity test
// (enrichParity.test.ts) locks the semantics; drift here is the bug class that shipped defect A.
export function applyEnrichmentObj(local: WrapUp, p: any): WrapUp {
  const status: Status = p && STATUSES.indexOf(p.status) >= 0 ? p.status : local.status;
  // The resume prompt is REQUIRED in the tool schema, and the rules tell the model to return an
  // EMPTY string when nothing is genuinely in progress (e.g. it refused to anchor on a crash/stale
  // failure). The raw-JSON transport (`claude -p` / kiro) may deliver that same deliberate blank
  // as null. So ""/null = a deliberate "no prompt" — honor it (→ null, a clean stop) — and only
  // fall back to the local draft when the model OMITTED the field entirely. The old
  // `np ? np : local` conflated the two and resurrected the local crash-anchored prompt the model
  // had just (correctly) rejected. One deterministic guard runs the other way: a blank returned
  // while the note itself reports CURRENT broken evidence would discard a well-anchored draft —
  // keep the draft and count it (blank_overridden) so misfires stay visible in provenance.
  const gaveField = !!p && (typeof p.suggestedNextAIPrompt === "string" || p.suggestedNextAIPrompt === null);
  const np = str(p?.suggestedNextAIPrompt);
  const suspiciousBlank = gaveField && !np && local.whatBroke.length > 0 && !!local.suggestedNextPrompt;
  const merged = gaveField ? (np || (suspiciousBlank ? local.suggestedNextPrompt : null)) : local.suggestedNextPrompt;
  return {
    ...local,
    title: str(p?.title) || local.title,
    status,
    summary: str(p?.summary) || local.summary,
    whatChanged: arr(p?.whatChanged, local.whatChanged),
    whatWorks: arr(p?.whatWorks, local.whatWorks),
    whatBroke: arr(p?.whatBroke, local.whatBroke),
    suggestedNextAction: str(p?.suggestedNextAction) || local.suggestedNextAction,
    suggestedNextPrompt: merged,
    suggestedCommitMessage: str(p?.suggestedCommitMessage) || local.suggestedCommitMessage,
    enrichment: "complete",
    // provenance (counting instrument, never rendered): where the final prompt came from
    promptProvenance: np ? "model" : suspiciousBlank ? "blank_overridden" : gaveField ? "placeholder" : (local.suggestedNextPrompt ? "local_draft_omitted" : "placeholder"),
  };
}

function str(x: unknown): string { return typeof x === "string" ? x.trim() : ""; }
function arr(x: unknown, fb: string[]): string[] {
  return Array.isArray(x) ? x.filter((y) => typeof y === "string" && y.trim()).map((y) => (y as string).trim()) : fb;
}
