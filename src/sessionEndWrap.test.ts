// Headless test for the SessionEnd auto-wrap — the real entry point (`node out/cli.js hook
// session-end`, payload on stdin) against a synthetic ~/.claude/projects tree (HOME/USERPROFILE
// point at a temp dir; WRAPITUP_NO_LLM=1 so no enrichment subprocess ever spawns). Locks the
// 2026-07-02 fixes for the "empty wrap buried the real one" incident:
//   1. the hook wraps ITS OWN session (payload.transcript_path), not "the newest transcript in
//      the folder" — when several sessions die at once each gets its own honest note;
//   2. a session that captured NOTHING (no events, no assistant reply, no git changes) writes
//      NO wrap — the previous note must stay the hand-off;
//   3. a legacy payload without transcript_path still auto-resolves (older Claude Code);
//   4. auto-resolve never picks enrichment residue (a transcript with no assistant record).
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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `wiu-se-${tag}-home-`));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), `wiu-se-${tag}-proj-`));
  return { home, proj };
}

// A synthetic session transcript in the real ~/.claude/projects schema (mirrors the
// posthumousWrap.test.ts fixture): a goal, a failing run, an edit inside the project.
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

// Enrichment residue in the REAL on-disk shape (captured from a live incident, 2026-07-02): a
// `claude -p` one-shot killed before its first assistant reply — queue bookkeeping plus the
// queued prompt, and NOTHING else.
function writeResidueTranscript(home: string, proj: string, name: string, mtime: number): string {
  const dir = path.join(home, ".claude", "projects", "fixture-slug");
  fs.mkdirSync(dir, { recursive: true });
  const T = new Date(mtime).toISOString();
  const prompt = 'You are the distillation engine for "Wrap It Up". '.repeat(60);
  const L = (o: unknown) => JSON.stringify(o);
  const lines = [
    L({ type: "queue-operation", operation: "enqueue", timestamp: T, sessionId: name, content: prompt }),
    L({ type: "queue-operation", operation: "dequeue", timestamp: T, sessionId: name }),
    L({ type: "user", timestamp: T, cwd: proj, sessionId: name, message: { role: "user", content: prompt } }),
  ];
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
  fs.utimesSync(file, new Date(mtime), new Date(mtime));
  return file;
}

const wraps = (proj: string): string[] => {
  try { return fs.readdirSync(path.join(proj, ".wrap-it-up", "wrapups")).filter((f) => f.endsWith(".md")).sort(); }
  catch { return []; }
};
const readWrap = (proj: string, name: string): string =>
  fs.readFileSync(path.join(proj, ".wrap-it-up", "wrapups", name), "utf8");

// The real entry point, exactly as Claude Code fires it: payload on stdin. `transcriptPath`
// null = a legacy payload without transcript_path (older Claude Code).
function runHookEnd(home: string, proj: string, transcriptPath: string | null) {
  const payload: Record<string, unknown> = { cwd: proj, hook_event_name: "SessionEnd", reason: "other" };
  if (transcriptPath) payload.transcript_path = transcriptPath;
  return spawnSync(process.execPath, [CLI, "hook", "session-end"], {
    input: JSON.stringify(payload),
    env: { ...process.env, USERPROFILE: home, HOME: home, WRAPITUP_NO_LLM: "1" },
    encoding: "utf8",
    timeout: 60_000,
  });
}

console.log("session-end wrap test:");

// ---- 1: the hook wraps ITS OWN session, not the newest transcript in the folder ----
{
  const { home, proj } = world("own");
  try {
    const own = writeTranscript(home, proj, "own-session.jsonl", "own-work.ts", NOW - 5 * MIN);
    writeTranscript(home, proj, "other-session.jsonl", "other-work.ts", NOW); // NEWER than own
    const r = runHookEnd(home, proj, own);
    check("payload.transcript_path wins over a newer sibling transcript", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(wraps(proj).length, 1, "expected exactly one wrap");
      const md = readWrap(proj, wraps(proj)[0]);
      assert.ok(md.includes("own-work.ts"), "note not grounded in the hook's own session:\n" + md.slice(0, 400));
      assert.ok(!md.includes("other-work.ts"), "note leaked the OTHER session's evidence");
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 2: nothing captured → no wrap written (never bury a real note under an empty one) ----
{
  const { home, proj } = world("empty");
  try {
    const residue = writeResidueTranscript(home, proj, "own-residue.jsonl", NOW);
    const r = runHookEnd(home, proj, residue);
    check("an empty own-session capture writes NO wrap and says so on stderr", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(wraps(proj).length, 0, "an empty wrap was written: " + wraps(proj).join(", "));
      assert.ok(String(r.stderr).includes("nothing captured"), "no honest skip notice: " + r.stderr);
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 3: legacy payload (no transcript_path) → auto-resolve still wraps the newest session ----
{
  const { home, proj } = world("legacy");
  try {
    writeTranscript(home, proj, "only-session.jsonl", "legacy-work.ts", NOW - MIN);
    const r = runHookEnd(home, proj, null);
    check("no transcript_path in the payload → newest-session auto-resolve (old behavior)", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(wraps(proj).length, 1, "expected exactly one wrap");
      assert.ok(readWrap(proj, wraps(proj)[0]).includes("legacy-work.ts"));
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 4: auto-resolve skips enrichment residue and grounds in the real session behind it ----
{
  const { home, proj } = world("skipres");
  try {
    writeTranscript(home, proj, "real-session.jsonl", "real-work.ts", NOW - 5 * MIN);
    writeResidueTranscript(home, proj, "enrich-residue.jsonl", NOW); // NEWEST, but not a session
    const r = runHookEnd(home, proj, null);
    check("residue is never 'the newest session' — the real transcript wins", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(wraps(proj).length, 1, "expected exactly one wrap");
      const md = readWrap(proj, wraps(proj)[0]);
      assert.ok(md.includes("real-work.ts"), "note not grounded in the real session:\n" + md.slice(0, 400));
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

if (failures) { console.log(`session-end wrap test: ${failures} FAILED`); process.exit(1); }
console.log("session-end wrap test: all passed");
