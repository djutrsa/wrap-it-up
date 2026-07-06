// Headless test for the detached enrichment loop (the 2026-07-03 "unenriched hand-off" incident:
// a SessionEnd hook's inline enrichment died with the closing terminal, the note froze as
// `enrichment: pending`, and the next session start injected the recorder-grade husk — with no
// sidecar on disk, nothing could ever polish it). Drives the REAL entry points — `node out/cli.js
// hook session-end` and `node out/cli.js enrich-pending <file>` — against a synthetic
// ~/.claude/projects tree. No tokens are ever spent: the "provider ran" cases use a dummy
// ANTHROPIC_API_KEY with the Claude CLI and Kiro CLI explicitly disabled (the e2e-headless.js
// pattern), so the full rewrite-in-place path runs and fails honestly. Locked properties:
//   1. a hook-fired wrap writes the capture sidecar BEFORE enrichment (the seam the enricher needs)
//      and leaves the note honestly `pending`;
//   2. no provider → the local note stands, byte-identical, no lock left behind;
//   3. a provider that ran and failed → the note is rewritten IN PLACE (pending → failed) with the
//      honest failure marker, and the lock is released;
//   4. a fresh .enriching lock is honored — a second enricher exits without touching the note;
//   5. a note that is no longer pending is never touched (never clobber a polished note);
//   6. a pending note with NO sidecar exits clean and leaves the note standing;
//   7. the detached child SURVIVES the hook that spawned it — session-end exits fast, the note
//      transitions pending → failed afterwards (the whole point of the detach);
//   8. the session-start injection says so when it hands off a pending note;
//   9. `wrap --detach` (the widget's instant-wrap path) mirrors the hook detach contract: fast
//      return with `enrichment:"pending"` in the JSON, then the child transitions the note alone.
// Run via `npm test`.

import * as assert from "assert";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const CLI = path.join(__dirname, "cli.js");
const NOW = Date.now();
const MIN = 60_000;

let failures = 0;
function check(name: string, fn: () => void) {
  try { fn(); console.log("  ok   " + name); }
  catch (e: any) { failures++; console.log("  FAIL " + name + "\n       " + (e && e.message)); }
}

function world(tag: string): { home: string; proj: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `wiu-ep-${tag}-home-`));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), `wiu-ep-${tag}-proj-`));
  return { home, proj };
}

// Same synthetic transcript as sessionEndWrap.test.ts: a goal, a failing run, an edit.
function writeTranscript(home: string, proj: string, name: string, editedFile: string, mtime: number): string {
  const dir = path.join(home, ".claude", "projects", "fixture-slug");
  fs.mkdirSync(dir, { recursive: true });
  const T = (n: number) => new Date(mtime - (4 - n) * 1000).toISOString();
  const L = (o: unknown) => JSON.stringify(o);
  const lines = [
    L({ type: "user", timestamp: T(0), cwd: proj, message: { role: "user", content: [{ type: "text", text: "fix the flaky login test" }] } }),
    L({ type: "assistant", timestamp: T(1), message: { role: "assistant", content: [
      { type: "tool_use", id: "tu1", name: "Bash", input: { command: "npm test" } },
    ] } }),
    L({ type: "user", timestamp: T(2), message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "tu1", is_error: true, content: [{ type: "text", text: "1 failing — login.test.ts\nExit code 1" }] },
    ] } }),
    L({ type: "assistant", timestamp: T(3), message: { role: "assistant", content: [
      { type: "tool_use", id: "tu2", name: "Edit", input: { file_path: path.join(proj, "src", editedFile), old_string: "a", new_string: "b" } },
    ] } }),
  ];
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
  fs.utimesSync(file, new Date(mtime), new Date(mtime));
  return file;
}

const wrapsDir = (proj: string): string => path.join(proj, ".wrap-it-up", "wrapups");
const wraps = (proj: string): string[] => {
  try { return fs.readdirSync(wrapsDir(proj)).filter((f) => f.endsWith(".md")).sort(); }
  catch { return []; }
};
const wrapPath = (proj: string): string => path.join(wrapsDir(proj), wraps(proj)[0]);
const readWrap = (proj: string): string => fs.readFileSync(wrapPath(proj), "utf8");

// Base env: fake home, and both CLI providers hard-off so no test can ever touch the user's real
// `claude`/`kiro` login (the e2e-headless.js discipline). WRAPITUP_NO_LLM is NOT set here — each
// case opts in or out; make sure a machine-level ANTHROPIC_API_KEY can never leak in.
function baseEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, USERPROFILE: home, HOME: home, WRAPITUP_NO_CLI: "1", WRAPITUP_NO_KIRO: "1" };
  delete env.WRAPITUP_NO_LLM;
  delete env.ANTHROPIC_API_KEY;
  return env;
}

function runHookEnd(home: string, proj: string, transcriptPath: string, extraEnv: Record<string, string>) {
  return spawnSync(process.execPath, [CLI, "hook", "session-end"], {
    input: JSON.stringify({ cwd: proj, transcript_path: transcriptPath, hook_event_name: "SessionEnd", reason: "other" }),
    env: { ...baseEnv(home), ...extraEnv },
    encoding: "utf8",
    timeout: 60_000,
  });
}

function runEnrichPending(home: string, wrapFile: string, extraEnv: Record<string, string>) {
  return spawnSync(process.execPath, [CLI, "enrich-pending", wrapFile], {
    env: { ...baseEnv(home), ...extraEnv },
    encoding: "utf8",
    timeout: 60_000,
  });
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

console.log("enrich-pending test:");

// ---- 1 + 2: the seam, then the no-provider contract ----
{
  const { home, proj } = world("seam");
  try {
    const t = writeTranscript(home, proj, "own.jsonl", "seam-work.ts", NOW - 5 * MIN);
    const r = runHookEnd(home, proj, t, { WRAPITUP_NO_LLM: "1" });
    check("hook-fired wrap: honest pending note + capture sidecar written BEFORE enrichment", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(wraps(proj).length, 1, "expected exactly one wrap");
      assert.ok(/^enrichment: pending$/m.test(readWrap(proj)), "note is not pending");
      const sidecar = wrapPath(proj).replace(/\.md$/, ".ctx.json");
      assert.ok(fs.existsSync(sidecar), "no capture sidecar — a killed enricher could never retry");
    });
    const before = readWrap(proj);
    const r2 = runEnrichPending(home, wrapPath(proj), { WRAPITUP_NO_LLM: "1" });
    check("no provider → the local note stands byte-identical, no lock left behind", () => {
      assert.strictEqual(r2.status, 0, r2.stderr);
      assert.strictEqual(readWrap(proj), before, "the note changed with no provider");
      assert.ok(!fs.existsSync(wrapPath(proj) + ".enriching"), "a lock was left behind");
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 3 + 5: a provider ran and failed → rewrite in place; then never touch it again ----
{
  const { home, proj } = world("failpath");
  try {
    const t = writeTranscript(home, proj, "own.jsonl", "fail-work.ts", NOW - 5 * MIN);
    runHookEnd(home, proj, t, { WRAPITUP_NO_LLM: "1" }); // pending note + sidecar, no spawn
    const r = runEnrichPending(home, wrapPath(proj), { ANTHROPIC_API_KEY: "sk-ant-dummy-key-for-tests" });
    check("provider attempted and failed → note rewritten in place: pending → failed, honest marker", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      const md = readWrap(proj);
      assert.ok(/^enrichment: failed$/m.test(md), "note did not transition to failed:\n" + md.slice(0, 300));
      assert.ok(md.includes("<!-- AI enrichment failed:"), "no honest failure marker");
      assert.ok(!fs.existsSync(wrapPath(proj) + ".enriching"), "lock not released");
    });
    const before = readWrap(proj);
    const r2 = runEnrichPending(home, wrapPath(proj), { ANTHROPIC_API_KEY: "sk-ant-dummy-key-for-tests" });
    check("a note that is no longer pending is never touched", () => {
      assert.strictEqual(r2.status, 0, r2.stderr);
      assert.strictEqual(readWrap(proj), before, "a polished/failed note was clobbered");
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 4: a fresh lock is honored (another enricher is already on it) ----
{
  const { home, proj } = world("lock");
  try {
    const t = writeTranscript(home, proj, "own.jsonl", "lock-work.ts", NOW - 5 * MIN);
    runHookEnd(home, proj, t, { WRAPITUP_NO_LLM: "1" });
    fs.writeFileSync(wrapPath(proj) + ".enriching", new Date().toISOString(), "utf8");
    const before = readWrap(proj);
    const r = runEnrichPending(home, wrapPath(proj), { ANTHROPIC_API_KEY: "sk-ant-dummy-key-for-tests" });
    check("a fresh .enriching lock → exit clean, note untouched (no double enrichment)", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(readWrap(proj), before, "the note was touched despite a fresh lock");
      assert.ok(fs.existsSync(wrapPath(proj) + ".enriching"), "a lock we did not take was deleted");
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 6: a pending note with no sidecar → exits clean, the note stands ----
{
  const { home, proj } = world("nosidecar");
  try {
    const t = writeTranscript(home, proj, "own.jsonl", "orphan-work.ts", NOW - 5 * MIN);
    runHookEnd(home, proj, t, { WRAPITUP_NO_LLM: "1" });
    fs.unlinkSync(wrapPath(proj).replace(/\.md$/, ".ctx.json")); // the pre-fix on-disk shape (2026-07-03)
    const before = readWrap(proj);
    const r = runEnrichPending(home, wrapPath(proj), { ANTHROPIC_API_KEY: "sk-ant-dummy-key-for-tests" });
    check("no sidecar → nothing safe to re-enrich; exit clean, the local note stands", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(readWrap(proj), before);
      assert.ok(!fs.existsSync(wrapPath(proj) + ".enriching"), "lock not released");
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 7: the detach itself — the child outlives the hook that spawned it ----
{
  const { home, proj } = world("detach");
  try {
    const t = writeTranscript(home, proj, "own.jsonl", "detach-work.ts", NOW - 5 * MIN);
    const t0 = Date.now();
    const r = runHookEnd(home, proj, t, { ANTHROPIC_API_KEY: "sk-ant-dummy-key-for-tests" });
    const hookMs = Date.now() - t0;
    check("session-end exits fast with a pending note — enrichment is NOT inline anymore", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(wraps(proj).length, 1, "expected exactly one wrap");
      assert.ok(hookMs < 30_000, `hook took ${hookMs}ms — looks like it enriched inline`);
    });
    check("…and the detached child survives it: the note transitions pending → failed on its own", () => {
      const deadline = Date.now() + 45_000;
      let md = readWrap(proj);
      while (/^enrichment: pending$/m.test(md) && Date.now() < deadline) { sleep(500); md = readWrap(proj); }
      assert.ok(/^enrichment: failed$/m.test(md), "the note never transitioned — did the child die with the hook?\n" + md.slice(0, 300));
      assert.ok(md.includes("<!-- AI enrichment failed:"), "no honest failure marker");
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 8: the injection is honest about a pending hand-off ----
{
  const { home, proj } = world("inject");
  try {
    const dead = writeTranscript(home, proj, "dead.jsonl", "pending-work.ts", NOW - 30 * MIN);
    runHookEnd(home, proj, dead, { WRAPITUP_NO_LLM: "1" }); // pending latest note (wrap newer than transcript)
    const current = writeTranscript(home, proj, "current.jsonl", "new-work.ts", NOW);
    const r = spawnSync(process.execPath, [CLI, "hook", "session-start"], {
      input: JSON.stringify({ cwd: proj, transcript_path: current, hook_event_name: "SessionStart", source: "startup" }),
      env: { ...baseEnv(home), WRAPITUP_NO_LLM: "1" },
      encoding: "utf8",
      timeout: 60_000,
    });
    check("session-start hands off a pending note WITH the honesty line (local capture only)", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      const out = JSON.parse(String(r.stdout)); // hook JSON: context for the agent + a visible cue
      assert.strictEqual(out.hookSpecificOutput?.hookEventName, "SessionStart");
      const ctx = String(out.hookSpecificOutput?.additionalContext || "");
      assert.ok(ctx.includes("AI polish hasn't finished"), "no pending notice in the injection:\n" + ctx);
      assert.ok(String(out.systemMessage || "").includes("still finishing"), "the visible cue hides the pending state:\n" + r.stdout);
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 9: wrap --detach (the widget's instant-wrap path) mirrors the hook detach contract ----
{
  const { home, proj } = world("detachflag");
  try {
    writeTranscript(home, proj, "own.jsonl", "widget-work.ts", NOW - 5 * MIN);
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [CLI, "wrap", "--cwd", proj, "--source", "auto", "--detach"], {
      env: { ...baseEnv(home), ANTHROPIC_API_KEY: "sk-ant-dummy-key-for-tests" },
      encoding: "utf8",
      timeout: 60_000,
    });
    const ms = Date.now() - t0;
    let detachFile = "";
    check("wrap --detach returns fast with enrichment:'pending' and does NOT enrich inline or self-spawn", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      const j = JSON.parse(String(r.stdout).trim().split("\n").filter(Boolean).pop() as string);
      detachFile = j.file;
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.enrichment, "pending", "result JSON hides the pending state: " + r.stdout);
      assert.ok(fs.existsSync(j.file), "no note on disk");
      assert.ok(ms < 30_000, `wrap took ${ms}ms — looks like it enriched inline`);
      // The command must NOT spawn its own enricher (that grandchild blocks the widget's piped
      // parent on Windows). The note stays pending until the CALLER runs enrich-pending. Give a
      // self-spawn a generous window to prove it isn't happening.
      const deadline = Date.now() + 8_000;
      let md = readWrap(proj);
      while (Date.now() < deadline) { sleep(500); md = readWrap(proj); }
      md = readWrap(proj);
      assert.ok(/^enrichment: pending$/m.test(md), "wrap --detach self-spawned an enricher — it must leave that to the caller:\n" + md.slice(0, 200));
    });
    check("…and an explicit enrich-pending (what the caller runs) transitions it: pending → failed", () => {
      const er = runEnrichPending(home, detachFile, { ANTHROPIC_API_KEY: "sk-ant-dummy-key-for-tests" });
      assert.strictEqual(er.status, 0, er.stderr);
      const md = readWrap(proj);
      assert.ok(/^enrichment: failed$/m.test(md), "enrich-pending didn't transition the note:\n" + md.slice(0, 300));
    });
    check("plain wrap (no flag) still reports the additive enrichment field", () => {
      const r2 = spawnSync(process.execPath, [CLI, "wrap", "--cwd", proj, "--source", "auto"], {
        env: { ...baseEnv(home), WRAPITUP_NO_LLM: "1" }, encoding: "utf8", timeout: 60_000,
      });
      assert.strictEqual(r2.status, 0, r2.stderr);
      const j2 = JSON.parse(String(r2.stdout).trim().split("\n").filter(Boolean).pop() as string);
      assert.ok(["pending", "complete", "failed"].includes(j2.enrichment), "enrichment field missing: " + r2.stdout);
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

if (failures) { console.log(`enrich-pending test: ${failures} FAILED`); process.exit(1); }
console.log("enrich-pending test: all passed");
