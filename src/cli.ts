#!/usr/bin/env node
// Headless "broker" CLI — the spawn-per-trigger entry point.
// Runs the portable core against a git folder with NO VS Code and NO chat: a
// standalone "wrap up where I am" built from `git diff` + changed-file contents.
// Local-first (the wrap is written before any network call); AI enrichment runs
// ONLY if ANTHROPIC_API_KEY is set, and a failure keeps the local wrap.
//
//   node out/cli.js wrap   --cwd <folder> [--source auto|claude-code|kiro|git]
//        -> writes a wrap; prints {ok,file,title,status,nextMove,source}
//        default source is auto: probes every adapter (Claude Code, Kiro) and reads
//        the most-recent session transcript for REAL status; auto-falls-back to
//        git-only when no session is found. Name one to force a single source.
//   node out/cli.js resume --cwd <folder> [--prev <wrapId>]
//        -> prints the latest wrap {ok,file,wrapId,title,nextMove,nextPrompt,prev}
//        --prev surfaces the PRIOR wrap's one-liner for the Clock-2 retrospective.
//   node out/cli.js feedback --cwd <folder>   (one JSON event on stdin)
//        -> appends a feedback row (kind:"perceived") or patches a prior row
//        (kind:"reentry"); triages a "didn't help". Calibration + triage only.
//   node out/cli.js show   --cwd <folder> [--json]
//        -> prints the latest wrap's markdown (the human face of the headless path)
//   node out/cli.js hook session-end|session-start      (Claude Code hook payload on stdin)
//        -> session-end wraps quietly; session-start prints the bounded re-entry hand-off
//   node out/cli.js hooks install|uninstall [--agent claude|kiro] [--yes]
//        -> consented, idempotent install of the zero-click loop (see src/hooks.ts)

import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import { execSync, spawn } from "child_process";
import { buildLocalWrap, renderWrapMarkdown, ANCHOR_VERSION } from "./core/wrap";
import { selectEnrich } from "./core/modes";
import { scanDocs } from "./core/scanDocs";
import { reduceEvents, reconcileGitStatus } from "./core/reduce";
import { SessionContext, WrapUp, Derived } from "./core/types";
import { redact } from "./core/redact";
import { appendFeedbackEvent, patchReentryOutcome, appendTriage, appendRegeneration, summarizeFeedback, wrapIdFromFile, readEventById } from "./core/feedback";
import { anonymize, sendTelemetry } from "./core/telemetry";
import { callClaudeTool } from "./llm";
import { resolveSource, SessionSource, transcriptParsedEmpty } from "./sources";
import { hasKiroCli, callKiroCli } from "./kiroModel";
import {
  planClaudeHooksInstall, planClaudeHooksUninstall, applyEdit, wrapItUpHookConfig,
  SESSION_END_CMD, SESSION_START_CMD, kiroSteeringPath, kiroSteeringContent,
  writeKiroSteering, hasKiroSteering, removeKiroSteering,
} from "./hooks";

function readGit(folder: string): SessionContext["git"] {
  try {
    const branch = execSync("git rev-parse --abbrev-ref HEAD", { cwd: folder }).toString().trim();
    const diff = execSync("git diff HEAD", { cwd: folder, maxBuffer: 10 * 1024 * 1024 }).toString();
    const changedFiles = execSync("git diff --name-only HEAD", { cwd: folder }).toString().split("\n").filter(Boolean);
    const committedFiles = execSync("git ls-files", { cwd: folder, maxBuffer: 10 * 1024 * 1024 }).toString().split("\n").filter(Boolean);
    return { branch, diffVsHead: redact(diff), changedFiles, committedFiles };
  } catch {
    return undefined;
  }
}

function readChangedContents(folder: string, relPaths: string[]): { uri: string; text: string }[] {
  const out: { uri: string; text: string }[] = [];
  for (const rel of relPaths.slice(0, 6)) {
    try {
      const full = path.join(folder, rel);
      const st = fs.statSync(full);
      if (!st.isFile() || st.size > 200_000) continue;
      out.push({ uri: rel, text: redact(fs.readFileSync(full, "utf8")).slice(0, 6000) });
    } catch {
      /* deleted or unreadable — skip */
    }
  }
  return out;
}

// Standalone (no editor events): classify the working tree straight from `git status`.
// `git diff HEAD` misses untracked new files; porcelain status sees them and gives a
// clean created / modified / deleted split (git's own classification).
function gitStatusDerived(folder: string): { created: string[]; touched: string[]; deleted: string[] } {
  const created: string[] = [], touched: string[] = [], deleted: string[] = [];
  try {
    const out = execSync("git status --porcelain=v1 -uall", { cwd: folder, maxBuffer: 10 * 1024 * 1024 }).toString();
    for (const line of out.split("\n")) {
      if (line.length < 4) continue;
      const x = line[0], y = line[1];
      let file = line.slice(3).trim().replace(/^"|"$/g, "");
      if (file.includes(" -> ")) file = file.split(" -> ").pop()!.replace(/^"|"$/g, ""); // rename → new name
      if (x === "D" || y === "D") deleted.push(file);
      else if (x === "A" || x === "?") created.push(file);
      else touched.push(file);
    }
  } catch {
    /* no git — leave empty */
  }
  return { created, touched, deleted };
}

function buildCtx(folder: string): SessionContext {
  const git = readGit(folder);
  const { created, touched, deleted } = gitStatusDerived(folder);
  const hot = [...touched, ...created];
  const derived: Derived = {
    hotFiles: hot.slice(0, 12).map((uri, i) => ({ uri, churn: 10, lastTouched: i })),
    fixedSignals: [], brokenSignals: [], failedRuns: [], passedRuns: [], recoveredRuns: [],
    deadEnds: [], debuggedActive: false, saves: 0,
    created, touched, deleted,
  };
  const changed = [...new Set([...created, ...touched])];
  const now = Date.now();
  return {
    events: [],
    derived,
    git,
    workspaceName: path.basename(folder),
    dirtyBuffers: [],
    changedFileContents: readChangedContents(folder, changed),
    span: { start: now, end: now },
  };
}

// Build the session context from an agent CLI transcript (Claude Code, Kiro, …): parse its
// tool calls into events via the resolved source adapter, reduce to grounded facts, then
// reconcile created/touched against git's authoritative "vs HEAD" truth (same pipeline the
// editor recorder feeds).
function buildCtxFromTranscript(folder: string, file: string, src: SessionSource): SessionContext {
  const events = src.transcriptToEvents(file, folder);
  const conversation = src.transcriptToConversation(file); // chat-AWARE signal (reduced to a digest at enrich time)
  const git = readGit(folder);
  const derived = reconcileGitStatus(reduceEvents(events), git);
  const changed = [...new Set([...derived.created, ...derived.touched])];
  const times = events.map((e) => e.t).filter((n) => n > 0);
  const now = Date.now();
  return {
    events,
    derived,
    git,
    workspaceName: path.basename(folder),
    dirtyBuffers: [],
    changedFileContents: readChangedContents(folder, changed),
    conversation,
    span: { start: times.length ? Math.min(...times) : now, end: times.length ? Math.max(...times) : now },
  };
}

// Is the `claude` CLI on PATH? Lets us prefer Claude Code's own auth for the
// summary (no separate ANTHROPIC_API_KEY needed when you work through Claude).
function hasClaudeCli(): boolean {
  if (process.env.WRAPITUP_CLAUDE_BIN) return true;
  const exts = process.platform === "win32" ? ["", ".cmd", ".ps1", ".exe"] : [""];
  for (const d of (process.env.PATH || "").split(path.delimiter)) {
    if (!d) continue;
    for (const e of exts) {
      try {
        if (fs.existsSync(path.join(d, "claude" + e))) return true;
      } catch {
        /* ignore */
      }
    }
  }
  return false;
}

function parseJsonLoose(s: string): any {
  let t = (s || "").trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) t = t.slice(a, b + 1);
  return JSON.parse(t);
}

// ONE headless `claude -p` invocation. `modelArg` empty ⇒ omit --model (the CLI resolves its own
// default). `effort` empty ⇒ don't touch CLAUDE_EFFORT (inherit the env). Resolves the parsed JSON,
// or REJECTS with an Error whose message carries the CLI's surfaced error text — so the caller can
// decide whether to retry with a different model. Reuses the user's Claude Code login (no API key).
function runClaudeCli(modelArg: string, effort: string, system: string, user: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const prompt = system + "\n\n--- SESSION EVIDENCE (ground ONLY in this) ---\n\n" + user;
    // `claude` is an npm shim (.cmd/.ps1 on Windows) → must run via a shell. Pass a single command
    // string (no args array) to avoid DEP0190; the model is the only interpolated value, so sanitize
    // it, and send the prompt over stdin (never the command line) so nothing user-derived hits the shell.
    const safeModel = modelArg && /^[\w.\-:[\]]+$/.test(modelArg) ? modelArg : "";
    const modelFlag = safeModel ? ` --model ${safeModel}` : "";
    // A wrap is a one-shot text→JSON summarization, not an agent run — cap reasoning effort to keep it
    // fast. Override CLAUDE_EFFORT only when asked (so e.g. an inherited `xhigh` from a parent Claude
    // Code session can't quietly double the wrap time); the model-default fallback inherits the env.
    const env = effort ? { ...process.env, CLAUDE_EFFORT: effort } : process.env;
    // Keep this call LEAN: `--safe-mode` skips MCP servers / hooks / CLAUDE.md / skills (the cold-start
    // cost), and `--tools ""` disables built-in tools so the model answers directly instead of
    // wandering (reading files, running commands) — which is what made it take ~90s.
    let child;
    try {
      child = spawn(`claude -p --output-format json --safe-mode --tools ""${modelFlag}`, { shell: true, env });
    } catch (e) {
      return reject(e);
    }
    let out = "", err = "";
    const killer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error("claude -p timed out"));
    }, 120_000);
    child.on("error", (e) => { clearTimeout(killer); reject(e); });
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      clearTimeout(killer);
      if (code !== 0) {
        // The `claude` CLI prints API/model errors (e.g. a Bedrock 400 "invalid model identifier") to
        // STDOUT as a JSON result, not to stderr — so prefer stderr but fall back to stdout's `.result`,
        // otherwise the message is an unhelpful blank.
        let detail = err.trim();
        if (!detail && out.trim()) {
          try { detail = String(JSON.parse(out).result || out); } catch { detail = out; }
        }
        return reject(new Error(`claude -p exit ${code}: ${detail.slice(0, 300)}`));
      }
      try {
        const parsed = JSON.parse(out);
        // Capture the model the CLI ACTUALLY used, for honest telemetry. The `-p` JSON has NO top-level
        // `model`; the real id(s) are the KEYS of `modelUsage` (e.g. "claude-opus-4-8[1m]") — pick the
        // most-used one. On the fallback attempt this is whatever the CLI resolved as its own default.
        const mu = parsed.modelUsage && typeof parsed.modelUsage === "object" ? parsed.modelUsage : {};
        // Pick the GENERATION model — the one that wrote the most OUTPUT. Claude Code also bills a tiny
        // auxiliary haiku call, and the main model's input is mostly CACHED (so raw inputTokens is
        // misleading). Weight output so it dominates; tiebreak by total input incl. cache.
        const score = (u: any) => (u?.outputTokens || 0) * 1e7 + (u?.inputTokens || 0) + (u?.cacheReadInputTokens || 0) + (u?.cacheCreationInputTokens || 0);
        const model = Object.keys(mu).sort((a, b) => score(mu[b]) - score(mu[a]))[0] || (typeof parsed.model === "string" ? parsed.model : "");
        resolve({ obj: parseJsonLoose(String(parsed.result || "")), model });
      } catch {
        reject(new Error("claude -p returned unparseable output"));
      }
    });
    child.stdin.on("error", () => { /* ignore EPIPE if claude exits early */ });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

// The wrap's enrichment call, with a per-wrap fast-model preference + graceful fallback. A wrap is a
// quick, bounded summarization, so PREFER a fast model at MEDIUM effort — decided here, per wrap, not
// pinned globally. Two attempts:
//   1) the preferred model (default "sonnet", overridable via WRAPITUP_MODEL) at medium effort;
//   2) if that fails for ANY reason OTHER than a timeout — most importantly a Bedrock/Vertex backend
//      REJECTING the public alias with an immediate "invalid model" 400 — retry once with NO --model so
//      the CLI uses its own resolved default (exactly today's behavior), inheriting whatever effort the
//      env sets ("CLI default, even if higher effort").
// Timeouts are NOT retried, so a slow first attempt can never double the wait. The short "sonnet" alias
// (not the full public id) is used so the CLI's own resolver maps it per-backend where it can.
function callClaudeCli(preferredModel: string, system: string, user: string): Promise<any> {
  const model = (preferredModel || "sonnet").trim();
  return runClaudeCli(model, "medium", system, user).catch((e: any) => {
    const msg = String(e?.message || e);
    if (/timed out/i.test(msg)) throw e; // a timeout won't go faster on the default — don't pay it twice
    process.stderr.write(`[wrap] model "${model}" @medium failed (${msg.slice(0, 120)}); retrying with the CLI default\n`);
    return runClaudeCli("", "", system, user); // CLI-resolved default, inherited effort
  });
}

// Enrichment provider chain (local-first is already satisfied by the caller,
// which writes the local wrap before calling this): 1) headless Claude Code,
// 2) ANTHROPIC_API_KEY direct API, 3) headless Kiro CLI (the self-contained path
// for a Kiro user with no Claude CLI and no API key — runs on their Kiro login),
// 4) local-only. A provider that fails falls through to the next; "failed" is
// reported only when a provider was tried and none succeeded. With no provider at
// all the local wrap stands (enrichment "pending").
async function enrich(ctx: SessionContext, local: WrapUp): Promise<{ wrap: WrapUp; err?: string; model?: string }> {
  if (process.env.WRAPITUP_NO_LLM === "1") return { wrap: local };
  // WRAPITUP_MODEL is OPTIONAL. The CLI path treats it as the PREFERRED model — empty ⇒ callClaudeCli
  // prefers "sonnet" at medium effort and gracefully falls back to the CLI's own resolved default if the
  // backend rejects that alias (so Bedrock/Vertex still work). The direct-API path has no such resolver,
  // so it still needs a concrete default model id.
  const cliModel = (process.env.WRAPITUP_MODEL || "").trim();
  const apiModel = cliModel || "claude-sonnet-4-6";
  // The mode registry picks the enricher: a domain override (e.g. writing) if ctx.mode set it,
  // else the presence-based chat-aware/chat-blind fallback. Same WrapUp schema for all of them.
  const E = selectEnrich(ctx);
  const { system, user } = E.buildEnrichInput(ctx, local);
  let attempted = false, lastErr = "";

  if (process.env.WRAPITUP_NO_CLI !== "1" && hasClaudeCli()) {
    attempted = true;
    try {
      const r = await callClaudeCli(cliModel, system, user);
      return { wrap: E.applyEnrichmentObj(local, r.obj), model: r.model };
    } catch (e: any) {
      lastErr = String(e?.message || e);
    }
  }

  const key = (process.env.ANTHROPIC_API_KEY || "").trim();
  if (key) {
    attempted = true;
    try {
      // The API path uses the concrete model id we pass, so apiModel IS the model that ran.
      return { wrap: E.applyEnrichmentObj(local, await callClaudeTool(key, apiModel, system, user, E.WRAP_TOOL)), model: apiModel };
    } catch (e: any) {
      lastErr = String(e?.message || e);
    }
  }

  // 3) Kiro CLI as a headless model — self-contained enrichment on the user's Kiro login when there's
  // no Claude CLI and no API key. Plain-text JSON (no tool schema) ⇒ least reliable, so tried last.
  if (process.env.WRAPITUP_NO_KIRO !== "1" && hasKiroCli()) {
    attempted = true;
    try {
      const r = await callKiroCli(system, user, (process.env.WRAPITUP_KIRO_MODEL || "").trim() || undefined);
      return { wrap: E.applyEnrichmentObj(local, r.obj), model: r.model };
    } catch (e: any) {
      lastErr = String(e?.message || e);
    }
  }

  if (attempted) return { wrap: { ...local, enrichment: "failed" }, err: lastErr };
  return { wrap: local };
}

// A hidden, machine-readable marker recording which model produced the wrap. Read back by `resume` so
// the feedback row logs the model that ACTUALLY ran (not a hardcoded guess). Empty model ⇒ no marker.
function modelMarker(model?: string): string {
  return model ? `\n<!-- wiu-model: ${model} -->\n` : "";
}

// The counting instrument (same mechanism as wiu-model): which anchor/merge logic version wrote
// this note, where its paste-ready prompt came from, and the mode when non-code. Appended OUTSIDE
// the rendered wrap body (byte-stability untouched), parsed back by `resume` into feedback rows,
// summarized by `feedback --report`. Local-only — never rendered, never telemetry.
function provenanceMarker(wrap: WrapUp, mode: string | undefined): string {
  let m = `\n<!-- wiu-anchor: ${ANCHOR_VERSION} -->\n`;
  const src = wrap.enrichment === "complete" ? (wrap.promptProvenance || "model")
    : wrap.enrichment === "failed" ? "local_draft_failed" : "";
  if (src) m += `<!-- wiu-prompt-src: ${src} -->\n`;
  if (mode && mode !== "code") m += `<!-- wiu-mode: ${mode} -->\n`;
  return m;
}

// A per-folder mode opt-in: a `.wrapitup-mode` file (contents = a mode id, e.g. "writing") at
// `folder` or any ancestor. This is an EXPLICIT, deliberately-committed marker — NOT content
// sniffing: a code repo has no marker and always wraps as "code", so the no-silent-re-route
// invariant holds. WRAPITUP_MODE still takes precedence (the caller checks it first).
function readFolderMode(folder: string): string {
  try {
    let dir = path.resolve(folder);
    for (let i = 0; i < 40; i++) {
      const f = path.join(dir, ".wrapitup-mode");
      if (fs.existsSync(f)) {
        const v = fs.readFileSync(f, "utf8").trim().toLowerCase();
        return v === "writing" || v === "code" ? v : "";
      }
      const parent = path.dirname(dir);
      if (parent === dir) break; // reached the filesystem root
      dir = parent;
    }
  } catch {
    /* ignore — the marker is optional */
  }
  return "";
}

async function doWrap(folder: string, source: string): Promise<{ file: string; wrap: WrapUp; usedSource: string; model?: string; warning?: string }> {
  let ctx: SessionContext | null = null;
  let usedSource = "git";
  let warning: string | undefined;
  if (source !== "git") {
    const hit = resolveSource(folder, source);
    if (hit) {
      ctx = buildCtxFromTranscript(folder, hit.file, hit.src);
      usedSource = hit.src.name;
      // Format canary: a clearly-nonempty transcript that parsed to NOTHING means the tool's
      // on-disk format may have changed — say so honestly instead of shipping a silently
      // chat-blind wrap that looks session-sourced.
      if (transcriptParsedEmpty(hit.file, ctx.events, ctx.conversation || [])) {
        warning = `the ${hit.src.name} transcript parsed to zero events/turns — its format may have changed; this wrap is grounded in git evidence only`;
        process.stderr.write(`[wrap] warning: ${warning}\n`);
      }
    }
  }
  if (!ctx) ctx = buildCtx(folder); // git-only fallback (no session found)

  // DOMAIN MODE. Two EXPLICIT opt-ins, never content sniffing: the WRAPITUP_MODE env var
  // (highest precedence), else a committed `.wrapitup-mode` marker file at `folder` or any
  // ancestor (a writing repo carries one; a code repo does not, so a coding session is NEVER
  // silently re-routed). Writing mode runs the doc-structure scan so buildLocalWrap + the writing
  // enricher have prose facts to ground on. Unset+unmarked ⇒ "code" ⇒ today's exact behavior.
  const envMode = (process.env.WRAPITUP_MODE || "").trim();
  const mode = envMode || readFolderMode(folder);
  ctx.mode = mode === "writing" ? "writing" : "code";
  if (ctx.mode === "writing") ctx.docStructure = scanDocs(ctx.changedFileContents, ctx.dirtyBuffers, ctx.git);

  const local = buildLocalWrap(ctx);
  const dir = path.join(folder, ".wrap-it-up", "wrapups");
  fs.mkdirSync(dir, { recursive: true });
  const gi = path.join(folder, ".wrap-it-up", ".gitignore");
  try {
    if (!fs.existsSync(gi)) fs.writeFileSync(gi, "*\n", "utf8");
  } catch {
    /* ignore */
  }
  const file = path.join(dir, new Date().toISOString().replace(/[:.]/g, "-") + ".md");
  fs.writeFileSync(file, renderWrapMarkdown(local, ctx), "utf8"); // local-first: never lost

  const { wrap, err, model } = await enrich(ctx, local);
  const tail = (err ? `\n<!-- AI enrichment failed: ${err.slice(0, 200)} -->\n` : "") + modelMarker(model) + provenanceMarker(wrap, ctx.mode);
  fs.writeFileSync(file, renderWrapMarkdown(wrap, ctx) + tail, "utf8");
  writeCtxSidecar(file, ctx); // persist the capture so a later regenerate can re-enrich it (local-only)
  refreshKiroSteering(folder); // keep an OPTED-IN steering file true (no-op unless it exists)
  return { file, wrap, usedSource, model, warning };
}

// Refresh the Kiro steering hand-off IF the user installed one (`hooks install --agent kiro`).
// The file's existence is the opt-in; wrapping never creates it. Never breaks the wrap.
function refreshKiroSteering(folder: string): void {
  if (!hasKiroSteering(folder)) return;
  try { writeKiroSteering(folder, buildReentryInjection(folder)); } catch { /* the note on disk still stands */ }
}

// The capture sidecar: <wrapId>.ctx.json next to the wrap .md (in .wrap-it-up/wrapups/, which is
// git-ignored). Lets a regenerate re-enrich the SAME capture (fast + drift-free) instead of re-scanning.
// Local-only; NEVER uploaded by telemetry.
function ctxSidecarPath(wrapFile: string): string {
  return wrapFile.replace(/\.md$/i, ".ctx.json");
}
function writeCtxSidecar(wrapFile: string, ctx: SessionContext): void {
  try { fs.writeFileSync(ctxSidecarPath(wrapFile), JSON.stringify(ctx), "utf8"); } catch { /* non-fatal */ }
}
function readCtxSidecar(wrapFile: string): SessionContext | null {
  try { return JSON.parse(fs.readFileSync(ctxSidecarPath(wrapFile), "utf8")) as SessionContext; } catch { return null; }
}

// A short steer derived from the feedback reason chip, injected as ctx.nudge on regenerate.
// note_fine_i_bounced / skip / unknown -> null (the note was fine; do NOT regenerate).
function nudgeForReason(reason: string): string | null {
  switch (reason) {
    case "wrong_files":
      return "The previous note focused on the wrong files or tasks. Re-read the changed files and reset the next step to the work actually in progress (grounded in the diff/artifacts), not what was merely discussed.";
    case "stale":
      return "The previous note is out of date with the current state. Re-ground the status and the next step strictly in the CURRENT on-disk / git state; drop anything no longer true.";
    case "couldnt_tell":
      return "The previous note was unclear or too vague. Be concrete: inline the exact error text, the file paths, and the next command. If status is genuinely ambiguous from the evidence, say so plainly rather than guessing.";
    default:
      return null;
  }
}

// Re-enrich a SPECIFIC wrap with a nudge, in place. Reuses the original capture (the sidecar) for
// wrong_files / couldn't_tell — fast + deterministic; re-captures fresh for "stale" (the note is out
// of date) or when no sidecar exists. Overwrites the same <wrapId>.md and rewrites the sidecar.
async function doRegenerate(
  folder: string,
  wrapId: string,
  reason: string
): Promise<{ ok: boolean; reason?: string; file?: string; wrapId?: string; wrap?: WrapUp }> {
  const nudge = nudgeForReason(reason);
  if (!nudge) return { ok: false, reason: "no-op (note was fine)" };
  const file = (wrapId && wrapFileById(folder, wrapId)) || latestWrap(folder);
  if (!file) return { ok: false, reason: "no wrap to regenerate" };

  // "stale" wants the freshest state -> re-capture; otherwise re-enrich the original capture.
  let ctx: SessionContext | null = reason === "stale" ? null : readCtxSidecar(file);
  if (!ctx) {
    const hit = resolveSource(folder, "auto");
    ctx = hit ? buildCtxFromTranscript(folder, hit.file, hit.src) : buildCtx(folder);
  }
  ctx.nudge = nudge;

  const local = buildLocalWrap(ctx);
  const { wrap, err, model } = await enrich(ctx, local);
  const tail = (err ? `\n<!-- AI enrichment failed: ${err.slice(0, 200)} -->\n` : "") + modelMarker(model) + provenanceMarker(wrap, ctx.mode);
  fs.writeFileSync(file, renderWrapMarkdown(wrap, ctx) + tail, "utf8"); // overwrite in place
  writeCtxSidecar(file, ctx);
  appendRegeneration(folder, { ts: new Date().toISOString(), wrap_id: wrapIdFromFile(file), reason, nudge, title: wrap.title });
  refreshKiroSteering(folder); // the regenerated note may be the current hand-off
  return { ok: true, file, wrapId: wrapIdFromFile(file), wrap };
}

function latestWrap(folder: string): string | undefined {
  try {
    const dir = path.join(folder, ".wrap-it-up", "wrapups");
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    return files.length ? path.join(dir, files[files.length - 1]) : undefined;
  } catch {
    return undefined;
  }
}

// The bounded re-entry hand-off: what a new agent session gets injected at start (Claude Code
// SessionStart hook stdout) and what the Kiro steering file carries. Invariant: a HARD char
// ceiling and the SAME shape every time, no matter how big the wrap is — anything placed into an
// agent's context must stay fixed-cost (the budget philosophy of core/conversation.ts). It is a
// hand-off for continuity, not a memory: the note stays the source of truth, this only points at
// it. Returns null when there is no wrap yet.
const INJECT_CEILING = 1800; // hard cap on the whole hand-off (chars)
function buildReentryInjection(folder: string): string | null {
  const file = latestWrap(folder);
  if (!file) return null;
  let md = "";
  try { md = fs.readFileSync(file, "utf8"); } catch { return null; }
  const clip = (s: string | null, n: number) => (s ? (s.length > n ? s.slice(0, n - 1) + "…" : s) : "");
  const summaryM = md.match(/## Summary\n([\s\S]*?)\n\n## What changed/);
  const lines = [
    `Wrap It Up — re-entry hand-off from the last session (${wrapIdFromFile(file)}).`,
    `Title: ${clip(grab(md, /^#\s+(.+)/m), 120) || "your last session"}`,
    `Status: ${grab(md, /^status: (.+)$/m) || "Unknown"}`,
    `Summary: ${clip(summaryM ? summaryM[1].trim() : "", 400) || "—"}`,
    `Next move: ${clip(grab(md, /\*\*Suggested next move:\*\*\s*\n>\s*(.+)/), 300) || "—"}`,
    `Suggested next AI prompt: ${clip(extractNextPrompt(md), 700) || "—"}`,
    `Full note: ${path.relative(folder, file) || file}`,
  ];
  const out = lines.join("\n");
  return out.length > INJECT_CEILING ? out.slice(0, INJECT_CEILING) : out;
}

// A wrap file looked up by its id (the ISO-timestamp basename). Used to fetch the PRIOR wrap's
// one-liner for the Clock-2 retrospective, and to pull triage context for a "didn't help".
function wrapFileById(folder: string, id: string): string | undefined {
  if (!id) return undefined;
  const f = path.join(folder, ".wrap-it-up", "wrapups", id + ".md");
  return fs.existsSync(f) ? f : undefined;
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

const grab = (md: string, re: RegExp): string | null => {
  const m = md.match(re);
  return m ? m[1].trim() : null;
};

// Prompt-provenance distribution per anchor-version cohort, scanned straight from the notes'
// markers (no feedback rows needed). Coding and writing modes are counted separately — mixing
// them would dilute the resurrection-rate denominators the re-baseline protocol registers.
function provenanceReport(folder: string): string[] {
  const dir = path.join(folder, ".wrap-it-up", "wrapups");
  let files: string[];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")); } catch { return []; }
  const tally = new Map<string, Map<string, number>>(); // cohort -> src -> count
  for (const f of files) {
    let md = "";
    try { md = fs.readFileSync(path.join(dir, f), "utf8"); } catch { continue; }
    const anchor = grab(md, /<!-- wiu-anchor: (.+?) -->/) || "pre-a1";
    const mode = grab(md, /<!-- wiu-mode: (.+?) -->/) || "code";
    const src = grab(md, /<!-- wiu-prompt-src: (.+?) -->/) || "(none)";
    const cohort = anchor + (mode !== "code" ? `/${mode}` : "");
    if (!tally.has(cohort)) tally.set(cohort, new Map());
    const m = tally.get(cohort)!;
    m.set(src, (m.get(src) || 0) + 1);
  }
  if (!tally.size) return [];
  const lines = ["  prompt provenance (by anchor cohort):"];
  for (const [cohort, m] of [...tally.entries()].sort()) {
    lines.push(`    ${cohort}: ${[...m.entries()].sort().map(([k, v]) => `${k} ${v}`).join(" · ")}`);
  }
  return lines;
}

// Pull the paste-ready next prompt out of a wrap's markdown (multi-line block up to the next ---,
// stripping the "> " quote; the "— (…)" placeholder means "no prompt"). Shared by resume + triage.
function extractNextPrompt(md: string): string | null {
  const block = md.match(/\*\*Suggested next AI prompt \(paste-ready\):\*\*\s*\n([\s\S]*?)\n\n---/);
  let p = block ? block[1].replace(/^>\s?/gm, "").trim() : "";
  if (/^—\s*\(/.test(p)) p = "";
  return p || null;
}

// Opt-in telemetry: the widget includes a `_telemetry` block ONLY when the developer has consented.
// Send the anonymized CURRENT state of one feedback row to the collector — read back by id so a
// Clock-2 patch is reflected (the server sees the re-entry outcome, not just the Clock-1 vote).
// Never throws; a missing block / no row / bad config is a silent no-op.
async function telemeter(folder: string, eventId: string, tconf: any): Promise<void> {
  if (!tconf || !eventId) return;
  const ev = readEventById(folder, eventId);
  if (!ev) return;
  try { await sendTelemetry(anonymize(ev, String(tconf.clientId || "")), tconf); } catch { /* never break feedback */ }
}

// One y/N question on the terminal. Only ever called on a TTY (non-interactive runs must pass
// --yes) — never prompt a script.
function confirm(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question + " [y/N] ", (a) => { rl.close(); resolve(/^y(es)?$/i.test(a.trim())); });
  });
}

// Is the `wrap-it-up` bin itself on PATH? The installed hook commands invoke it by name, so warn
// at install time when it isn't (e.g. running via npx) instead of failing silently at session end.
function hasWrapItUpOnPath(): boolean {
  const exts = process.platform === "win32" ? ["", ".cmd", ".ps1", ".exe"] : [""];
  for (const d of (process.env.PATH || "").split(path.delimiter)) {
    if (!d) continue;
    for (const e of exts) {
      try { if (fs.existsSync(path.join(d, "wrap-it-up" + e))) return true; } catch { /* ignore */ }
    }
  }
  return false;
}

// `hooks install|uninstall [--agent claude|kiro] [--yes]` — the consent gate for the zero-click
// loop. Trust invariant: show EXACTLY what will be written, then require an explicit yes (--yes
// for scripts). src/hooks.ts computes the edits; this function only talks to the human.
async function doHooks(folder: string, args: string[]): Promise<void> {
  const sub = args[1];
  const ai = args.indexOf("--agent");
  const agent = ai >= 0 && args[ai + 1] ? args[ai + 1] : "claude";
  const yes = args.includes("--yes");
  const say = (s: string): void => { process.stdout.write(s + "\n"); };

  if ((sub !== "install" && sub !== "uninstall") || (agent !== "claude" && agent !== "kiro")) {
    process.stderr.write("usage: cli.js hooks install|uninstall [--agent claude|kiro] [--yes] [--cwd <folder>]\n");
    process.exit(2);
  }
  const gate = async (question: string): Promise<boolean> => {
    if (yes) return true;
    if (!process.stdin.isTTY) {
      process.stderr.write("non-interactive terminal: re-run with --yes to confirm\n");
      process.exitCode = 1;
      return false;
    }
    return confirm(question);
  };

  if (agent === "kiro") {
    const file = kiroSteeringPath(folder);
    if (sub === "uninstall") {
      if (!hasKiroSteering(folder)) return say("no Wrap It Up steering file in this project — nothing to remove.");
      if (!(await gate(`Remove ${file}?`))) return say("cancelled — nothing removed.");
      removeKiroSteering(folder);
      return say("Removed. Wraps will no longer refresh a Kiro hand-off here.");
    }
    const body = buildReentryInjection(folder); // null until the first wrap — placeholder explains itself
    say(`This will ${hasKiroSteering(folder) ? "overwrite" : "create"} ${file} with:`);
    say("");
    say(kiroSteeringContent(body).trimEnd());
    say("");
    say("Kiro reads steering files at session start; every `wrap-it-up wrap` refreshes this one.");
    if (!(await gate("Write this steering file?"))) return say("cancelled — nothing written.");
    writeKiroSteering(folder, body);
    return say("Installed. New Kiro sessions in this project start with your latest hand-off.");
  }

  if (sub === "uninstall") {
    const edit = planClaudeHooksUninstall(folder);
    if (!edit.changed) return say(`no Wrap It Up hooks in ${edit.file} — nothing to remove.`);
    say(edit.after === null
      ? `This will delete ${edit.file} (it contains only the Wrap It Up hooks).`
      : `This will remove the Wrap It Up entries from ${edit.file}; everything else stays untouched.`);
    if (!(await gate("Remove the hooks?"))) return say("cancelled — nothing removed.");
    applyEdit(edit);
    return say("Removed. Sessions in this project no longer auto-wrap.");
  }

  const edit = planClaudeHooksInstall(folder);
  if (!edit.changed) return say(`Wrap It Up hooks already installed in ${edit.file} — nothing to do.`);
  say(`This will ${edit.before === null ? "create" : "update"} ${edit.file}, adding these hooks:`);
  say("");
  say(JSON.stringify(wrapItUpHookConfig(), null, 2));
  say("");
  say(`SessionEnd        → \`${SESSION_END_CMD}\`   (writes a wrap when a session ends — nothing else)`);
  say(`SessionStart      → \`${SESSION_START_CMD}\` (prints your latest hand-off into the new session)`);
  if (!(await gate("Write these hooks?"))) return say("cancelled — nothing written.");
  applyEdit(edit);
  say("Installed. End a Claude Code session here → a wrap is saved; start one → it opens with your hand-off.");
  if (!hasWrapItUpOnPath()) {
    process.stderr.write("warning: `wrap-it-up` is not on PATH — the hooks will not fire. Install it globally first: npm i -g wrap-it-up\n");
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const ci = args.indexOf("--cwd");
  const folder = ci >= 0 && args[ci + 1] ? path.resolve(args[ci + 1]) : process.cwd();

  if (cmd === "wrap") {
    const si = args.indexOf("--source");
    const source = si >= 0 && args[si + 1] ? args[si + 1] : "auto";
    const { file, wrap, usedSource, model, warning } = await doWrap(folder, source);
    if (args.includes("--quiet")) return; // hook mode: the note on disk is the whole output
    const md = fs.readFileSync(file, "utf8");
    const nextMove = grab(md, /\*\*Suggested next move:\*\*\s*\n>\s*(.+)/) || wrap.suggestedNextAction;
    if (args.includes("--json")) {
      // The machine face (remote/Stage-2 consumers): full wrap object + the rendered note, one line.
      process.stdout.write(
        JSON.stringify({ ok: true, file, wrapId: wrapIdFromFile(file), title: wrap.title, status: wrap.status, nextMove, source: usedSource, model: model || null, ...(warning ? { warning } : {}), wrap, markdown: md }) + "\n"
      );
      return;
    }
    process.stdout.write(
      JSON.stringify({ ok: true, file, title: wrap.title, status: wrap.status, nextMove, source: usedSource, model: model || null, ...(warning ? { warning } : {}) }) + "\n"
    );
  } else if (cmd === "show") {
    // The human face of the headless path: print the latest note's markdown as-is.
    const file = latestWrap(folder);
    if (!file) {
      if (args.includes("--json")) process.stdout.write(JSON.stringify({ ok: false, reason: "no wraps yet" }) + "\n");
      else process.stderr.write("no wraps yet — run `wrap-it-up wrap` first\n");
      process.exitCode = 1;
      return;
    }
    const md = fs.readFileSync(file, "utf8");
    if (args.includes("--json")) process.stdout.write(JSON.stringify({ ok: true, file, wrapId: wrapIdFromFile(file), markdown: md }) + "\n");
    else process.stdout.write(md);
  } else if (cmd === "hook") {
    // Claude Code hook entry points. The hook payload (cwd etc.) arrives as JSON on stdin; a bare
    // manual invocation (TTY stdin) skips the read and falls back to --cwd / process.cwd().
    const sub = args[1];
    let payload: any = null;
    if (!process.stdin.isTTY) {
      try { payload = JSON.parse((await readStdin()).trim()); } catch { payload = null; }
    }
    const hookCwd = payload && typeof payload.cwd === "string" && payload.cwd ? path.resolve(payload.cwd) : folder;
    if (sub === "session-end") {
      // Exit 0 no matter what: an auto-wrap that fails must never disturb the session it rides on.
      try {
        await doWrap(hookCwd, "auto");
      } catch (e: any) {
        process.stderr.write("[wrap-it-up] session-end wrap failed: " + String(e?.message || e) + "\n");
      }
      return;
    }
    if (sub === "session-start") {
      // stdout is injected into the new session's context — bounded by buildReentryInjection.
      let inj: string | null = null;
      try { inj = buildReentryInjection(hookCwd); } catch { inj = null; }
      if (inj) process.stdout.write(inj + "\n");
      return;
    }
    process.stderr.write("usage: cli.js hook session-end|session-start\n");
    process.exit(2);
  } else if (cmd === "hooks") {
    await doHooks(folder, args);
  } else if (cmd === "resume") {
    const file = latestWrap(folder);
    if (!file) {
      process.stdout.write(JSON.stringify({ ok: false, reason: "no wraps yet" }) + "\n");
      return;
    }
    const md = fs.readFileSync(file, "utf8");
    const modelUsed = grab(md, /<!-- wiu-model: (.+?) -->/); // the model that actually wrote this wrap (honest telemetry)
    // provenance cohort markers (counting instrument) — flow into the feedback row like modelUsed
    const anchorVersion = grab(md, /<!-- wiu-anchor: (.+?) -->/);
    const promptSrc = grab(md, /<!-- wiu-prompt-src: (.+?) -->/);
    let nextPrompt = extractNextPrompt(md) || "";
    const title = grab(md, /^#\s+(.+)/m) || "your last session";
    const nextMove = grab(md, /\*\*Suggested next move:\*\*\s*\n>\s*(.+)/) || "";
    // "Where was I?" puts a paste-ready resume text on the clipboard. When the wrap has no
    // in-progress AI prompt (a clean stopping point), fall back to the next move so the button
    // NEVER leaves the clipboard untouched — which silently pastes stale, unrelated content.
    if (!nextPrompt && nextMove) nextPrompt = `Continue my last session — "${title}". Next step: ${nextMove}`;
    const wrapId = wrapIdFromFile(file);
    // Clock-2: on this re-entry, surface a faint retrospective for the PREVIOUS
    // note (passed by the widget as --prev). Only when it's a genuinely earlier wrap, so the card
    // never asks "did this land?" about the note it's opening right now.
    const pi = args.indexOf("--prev");
    const prevId = pi >= 0 && args[pi + 1] ? args[pi + 1] : "";
    let prev: { wrapId: string; title: string | null; nextMove: string | null } | null = null;
    if (prevId && prevId !== wrapId) {
      const pf = wrapFileById(folder, prevId);
      if (pf) {
        const pmd = fs.readFileSync(pf, "utf8");
        prev = {
          wrapId: prevId,
          title: grab(pmd, /^#\s+(.+)/m),
          nextMove: grab(pmd, /\*\*Suggested next move:\*\*\s*\n>\s*(.+)/),
        };
      }
    }
    process.stdout.write(
      JSON.stringify({ ok: true, file, wrapId, title, nextMove, nextPrompt, prev, modelUsed, anchorVersion, promptSrc }) + "\n"
    );
  } else if (cmd === "feedback") {
    // `--report`: a one-screen, vote-based quality readout (no model call) for the beta go/no-go.
    if (args.includes("--report")) {
      const s = summarizeFeedback(folder);
      const pct = (x: number | null) => (x == null ? "—" : (x * 100).toFixed(0) + "%");
      process.stdout.write(
        [
          `Wrap It Up — feedback readout  (${folder})`,
          `  notes rated: ${s.n}   (responded ${s.responded}, no-vote ${s.noVote})`,
          `  "did it land?"   right-back-in ${pct(s.rightBackInRate)} (${s.rightBackIn}/${s.responded})  |  oriented ${s.oriented}  |  didn't-help ${s.didntHelp}`,
          `  re-entry (Clock-2): success ${pct(s.reentrySuccessRate)}  (yes ${s.reentryYes}, eventually ${s.reentryEventually}, no ${s.reentryDidntHelp}; of ${s.reentryAnswered} answered)`,
          `  regenerations: ${s.regenerations}  (${pct(s.regenRate)} of rated notes)`,
          `  top reasons: ${s.topReasons.map((t) => `${t.reason}×${t.count}`).join(", ") || "—"}`,
          `  (counts are descriptive — n=1 self-rater, correlated wraps; not a causal claim)`,
          ...provenanceReport(folder),
        ].join("\n") + "\n"
      );
      return;
    }
    // One JSON event on stdin (clean — no arg-quoting). `kind` discriminates the two clocks:
    //   "perceived" → append one feedback row (+ triage a "didn't help"); "reentry" → patch a prior row.
    let ev: any;
    try {
      ev = JSON.parse((await readStdin()).trim());
    } catch {
      process.stdout.write(JSON.stringify({ ok: false, reason: "bad json" }) + "\n");
      return;
    }
    if (ev.kind === "reentry") {
      const ok = patchReentryOutcome(
        folder,
        String(ev.target_event_id || ""),
        ev.reentry_outcome,
        typeof ev.reentry_outcome_ts === "string" ? ev.reentry_outcome_ts : new Date().toISOString(),
        typeof ev.reentry_delay_sec === "number" ? ev.reentry_delay_sec : null
      );
      if (ok) await telemeter(folder, String(ev.target_event_id || ""), ev._telemetry); // Clock-2 update
      process.stdout.write(JSON.stringify({ ok }) + "\n");
      return;
    }
    const row = appendFeedbackEvent(folder, ev);
    // Triage every "didn't help": pull {wrap, score(null), files, next-move, next-prompt} into the
    // review queue — reading the failures is where note quality actually improves.
    if (row.perceived_useful === "didnt_help") {
      const wf = wrapFileById(folder, row.wrap_id);
      let files: string[] = [], nextMove: string | null = null, nextPrompt: string | null = null;
      if (wf) {
        const wmd = fs.readFileSync(wf, "utf8");
        const filesLine = grab(wmd, /\*\*Files:\*\*\s*(.+)/);
        files = filesLine ? filesLine.split(",").map((s) => s.trim()).filter(Boolean) : [];
        nextMove = grab(wmd, /\*\*Suggested next move:\*\*\s*\n>\s*(.+)/);
        nextPrompt = extractNextPrompt(wmd);
      }
      appendTriage(folder, {
        ts: new Date().toISOString(),
        wrap_id: row.wrap_id,
        wrs_score: null,
        reason_chip: row.reason_chip,
        files,
        next_move: nextMove,
        next_prompt: nextPrompt,
      });
    }
    await telemeter(folder, row.event_id, ev._telemetry); // Clock-1 vote (+ chip), if consented
    process.stdout.write(JSON.stringify({ ok: true, event_id: row.event_id }) + "\n");
  } else if (cmd === "regenerate") {
    // Chip-triggered "regenerate with a nudge": re-do a specific wrap, steered by the reason chip.
    const wi = args.indexOf("--wrap-id");
    const wrapId = wi >= 0 && args[wi + 1] ? args[wi + 1] : "";
    const ri = args.indexOf("--reason");
    const reason = ri >= 0 && args[ri + 1] ? args[ri + 1] : "";
    const res = await doRegenerate(folder, wrapId, reason);
    if (!res.ok || !res.file) {
      process.stdout.write(JSON.stringify({ ok: false, reason: res.reason || "regenerate failed" }) + "\n");
      return;
    }
    // Return the resume schema so the widget can silently swap the note + re-copy the new prompt.
    const md = fs.readFileSync(res.file, "utf8");
    let nextPrompt = extractNextPrompt(md) || "";
    const title = grab(md, /^#\s+(.+)/m) || (res.wrap && res.wrap.title) || "your last session";
    const nextMove = grab(md, /\*\*Suggested next move:\*\*\s*\n>\s*(.+)/) || "";
    if (!nextPrompt && nextMove) nextPrompt = `Continue my last session — "${title}". Next step: ${nextMove}`;
    process.stdout.write(
      JSON.stringify({ ok: true, file: res.file, wrapId: res.wrapId, title, status: res.wrap?.status, nextMove, nextPrompt }) + "\n"
    );
  } else {
    process.stderr.write("usage: cli.js wrap|show|resume|feedback|regenerate|hook|hooks --cwd <folder>\n");
    process.exit(2);
  }
}

main().catch((e) => {
  process.stderr.write(String(e?.stack || e) + "\n");
  process.exit(1);
});
