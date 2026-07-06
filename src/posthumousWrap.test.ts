// Headless test for the posthumous wrap (the X-close gap): a session killed without SessionEnd
// firing gets wrapped at the NEXT session start, from its on-disk transcript, before the re-entry
// hand-off is printed. Drives the REAL code path — `node out/cli.js hook session-start` with the
// hook payload on stdin — against a synthetic ~/.claude/projects tree (HOME/USERPROFILE point at a
// temp dir, which is how os.homedir() resolves on both platforms), so no real transcripts, wraps,
// or settings are ever touched and no network is possible (enrichment is skipped by design on this
// path; WRAPITUP_NO_LLM=1 is belt and braces). Locked properties:
//   1. a dead transcript newer than the newest wrap → a new wrap is written AND the injection
//      hands off THAT session, grounded in its evidence;
//   2. clean-shutdown ordering (wrap newer than transcript) → no new wrap, old hand-off stands;
//   3. only the current session's transcript exists → no wrap (the false-positive trap);
//   3b. enrichment residue (no assistant record) → no recovery;
//   3c. a dead transcript from moments ago = crash-relaunch continuation → recovery DEFERRED
//       (no wrap, no cue) until a startup outside the window — the 2026-07-05 bun-crash loop;
//   3d. a startup-crash husk in the real on-disk shape (bookkeeping + our own injected hand-off
//       as `attachment` lines, zero user/assistant) → no recovery, injection never reads as work;
//   3e. a hollow dead session + a dirty git tree → no recovery (git is not the session's story);
//   4. detection/recovery failure → still exit 0, the previous hand-off still injected;
//   5. a second startup after a recovery → no duplicate wrap (idempotent by construction).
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

// One fixture world = a fake home (holding ~/.claude/projects) + a project folder.
function world(tag: string): { home: string; proj: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `wiu-ph-${tag}-home-`));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), `wiu-ph-${tag}-proj-`));
  return { home, proj };
}

// A synthetic session transcript in the real ~/.claude/projects schema (mirrors the
// claudeCode.test.ts fixture): the developer's goal, a failing run, an edit inside the project —
// enough evidence for a grounded local wrap that visibly belongs to THIS session.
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
// `claude -p` one-shot killed before its first assistant reply — queue bookkeeping plus the queued
// prompt, and NOTHING else. It sits in the project's slug with the project cwd, so only the
// no-assistant-activity filter keeps it out of the candidate pool.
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

// A pre-existing wrap whose basename IS its creation time (exactly what doWrap writes).
function writeOldWrap(proj: string, t: number): string {
  const dir = path.join(proj, ".wrap-it-up", "wrapups");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, new Date(t).toISOString().replace(/[:.]/g, "-") + ".md");
  fs.writeFileSync(file, [
    "# fix login flow", "", "status: Partially working", "", "## Summary", "Auth refactor mid-flight.",
    "", "## What changed", "- auth.ts", "", "**Suggested next move:**", "> re-run the auth suite", "", "---", "",
  ].join("\n"), "utf8");
  return file;
}

const wraps = (proj: string): string[] => {
  try { return fs.readdirSync(path.join(proj, ".wrap-it-up", "wrapups")).filter((f) => f.endsWith(".md")).sort(); }
  catch { return []; }
};
const idOf = (f: string): string => path.basename(f, ".md");

// The real entry point, exactly as Claude Code fires it: payload on stdin, cwd + the CURRENT
// session's transcript_path inside (the exclusion key, verified live 2026-07-02).
function runHook(home: string, proj: string, transcriptPath: string) {
  return spawnSync(process.execPath, [CLI, "hook", "session-start"], {
    input: JSON.stringify({ cwd: proj, transcript_path: transcriptPath, hook_event_name: "SessionStart", source: "startup" }),
    env: { ...process.env, USERPROFILE: home, HOME: home, WRAPITUP_NO_LLM: "1" },
    encoding: "utf8",
    timeout: 60_000,
  });
}

console.log("posthumous wrap test:");

// ---- 1 + 5: recovery fires once, then goes quiet ----
{
  const { home, proj } = world("dead");
  try {
    const oldWrap = writeOldWrap(proj, NOW - 120 * MIN);
    writeTranscript(home, proj, "dead-session.jsonl", "posthumous-target.ts", NOW - 30 * MIN);
    const current = writeTranscript(home, proj, "current-session.jsonl", "unrelated-new-work.ts", NOW);

    const r1 = runHook(home, proj, current);
    check("dead transcript newer than the wrap → a new wrap is written", () => {
      assert.strictEqual(r1.status, 0, r1.stderr);
      assert.ok(String(r1.stderr).includes("ended without a wrap"), "recovery notice missing: " + r1.stderr);
      assert.strictEqual(wraps(proj).length, 2, "expected old wrap + posthumous wrap");
    });
    const newest = wraps(proj)[1];
    check("…the injection hands off the RECOVERED session, grounded in its evidence", () => {
      assert.notStrictEqual(idOf(newest), idOf(oldWrap));
      const out = JSON.parse(String(r1.stdout)); // hook JSON: context for the agent + a visible cue
      assert.ok(String(out.hookSpecificOutput?.additionalContext || "").includes(idOf(newest)), "injection does not reference the fresh wrap:\n" + r1.stdout);
      assert.ok(String(out.systemMessage || "").includes("recovered"), "the visible cue doesn't announce the recovery:\n" + r1.stdout);
      const md = fs.readFileSync(path.join(proj, ".wrap-it-up", "wrapups", newest), "utf8");
      assert.ok(md.includes("posthumous-target.ts"), "note not grounded in the dead session's evidence");
      assert.ok(!md.includes("unrelated-new-work.ts"), "note leaked the CURRENT session's evidence");
      // A chat-aware wrap must never carry the recorder's no-chat hedge (2026-07-04 mislabel):
      // this note WAS distilled from the session transcript, and the summary must not deny it.
      assert.ok(!md.includes("did not read your AI chat"), "chat-aware note claims chat-blindness:\n" + md);
    });
    check("second startup → no duplicate wrap, same hand-off (idempotent)", () => {
      const r2 = runHook(home, proj, current);
      assert.strictEqual(r2.status, 0, r2.stderr);
      assert.strictEqual(wraps(proj).length, 2, "a second posthumous wrap was written");
      assert.ok(String(r2.stdout).includes(idOf(newest)));
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 2: clean shutdown (SessionEnd wrote the wrap AFTER the transcript's last line) ----
{
  const { home, proj } = world("clean");
  try {
    writeTranscript(home, proj, "prev-session.jsonl", "done-work.ts", NOW - 30 * MIN);
    const oldWrap = writeOldWrap(proj, NOW - 29 * MIN); // wrap AFTER the transcript = clean shutdown
    const current = writeTranscript(home, proj, "current-session.jsonl", "new-work.ts", NOW);
    const r = runHook(home, proj, current);
    check("clean-shutdown ordering → no new wrap, the existing hand-off stands", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(wraps(proj).length, 1);
      assert.ok(String(r.stdout).includes(idOf(oldWrap)));
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 3: the false-positive trap — a brand-new session must never wrap itself ----
{
  const { home, proj } = world("solo");
  try {
    const current = writeTranscript(home, proj, "current-session.jsonl", "fresh-start.ts", NOW);
    const r = runHook(home, proj, current);
    check("only the current session's transcript exists → no wrap at all", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(wraps(proj).length, 0);
      assert.strictEqual(String(r.stdout).trim(), ""); // no wrap yet ⇒ nothing to inject either
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 3c: a crash-relaunch is a CONTINUATION, not a re-entry (the 2026-07-05 bun-crash loop) ----
// A dead transcript that went quiet only moments ago means the user is right here, reloading a
// crashed CLI — not returning from a walk-away. Recovery must defer (no wrap, no cue); the
// fragment stays newer than the newest wrap, so the next startup OUTSIDE the window picks it up.
{
  const { home, proj } = world("contin");
  try {
    const oldWrap = writeOldWrap(proj, NOW - 120 * MIN);
    // Substantive dead session (real turns + edits) — but it died 1 minute ago.
    writeTranscript(home, proj, "just-crashed.jsonl", "mid-flight-work.ts", NOW - 1 * MIN);
    const current = writeTranscript(home, proj, "current-session.jsonl", "reload.ts", NOW);
    const r = runHook(home, proj, current);
    check("dead transcript from moments ago → recovery deferred, old hand-off stands", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(wraps(proj).length, 1, "a crash-relaunch still produced a wrap");
      assert.ok(!String(r.stderr).includes("ended without a wrap"), "recovery cue fired on a continuation");
      assert.ok(String(r.stdout).includes(idOf(oldWrap)), "injection no longer hands off the real wrap");
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 3d: a startup-crash husk in the REAL on-disk shape must never trigger a recovery ----
// Captured from a live bun-error crash (f29a9a75, 2026-07-05): Claude Code died right after
// startup, leaving only bookkeeping lines and the hook injection as `attachment` records —
// including our own re-entry hand-off text — and ZERO user/assistant messages. The injected
// hand-off must never read as session activity (that would make each recovery seed the next).
function writeStartupCrashTranscript(home: string, proj: string, name: string, mtime: number): string {
  const dir = path.join(home, ".claude", "projects", "fixture-slug");
  fs.mkdirSync(dir, { recursive: true });
  const T = new Date(mtime).toISOString();
  const L = (o: unknown) => JSON.stringify(o);
  const lines = [
    L({ type: "last-prompt", timestamp: T, cwd: proj }),
    L({ type: "mode", timestamp: T, cwd: proj }),
    L({ type: "permission-mode", timestamp: T, cwd: proj }),
    L({ type: "attachment", timestamp: T, cwd: proj, attachment: { type: "hook_success" } }),
    L({ type: "attachment", timestamp: T, cwd: proj, attachment: { type: "hook_system_message", text: "Wrap It Up: hand-off loaded" } }),
    L({ type: "attachment", timestamp: T, cwd: proj, attachment: { type: "hook_additional_context", text: "Wrap It Up — re-entry hand-off from the last session.\nNext move: re-run the auth suite" } }),
    L({ type: "system", timestamp: T, cwd: proj, content: "<command-name>/model</command-name>" }),
  ];
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
  fs.utimesSync(file, new Date(mtime), new Date(mtime));
  return file;
}
{
  const { home, proj } = world("husk");
  try {
    const oldWrap = writeOldWrap(proj, NOW - 120 * MIN);
    // Old enough to clear the continuation window — only its emptiness can (and must) exclude it.
    writeStartupCrashTranscript(home, proj, "startup-crash.jsonl", NOW - 30 * MIN);
    const current = writeTranscript(home, proj, "current-session.jsonl", "new-work.ts", NOW);
    const r = runHook(home, proj, current);
    check("startup-crash husk (real shape, injection only) → NO recovery, old hand-off stands", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(wraps(proj).length, 1, "a wrap was written off a startup-crash husk");
      assert.ok(String(r.stdout).includes(idOf(oldWrap)), "injection no longer hands off the real wrap:\n" + r.stdout);
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 3e: git dirtiness alone must never justify a posthumous recovery ----
// A dead session with an assistant record but NO conversation text and NO tool events has no
// story of its own; mid-project the working tree is ALWAYS dirty, so counting git changes as
// "not empty" made every crashed husk pass the gate (the 2026-07-05 loop's second leg). The
// posthumous path must key off session-native substance only.
function writeHollowTranscript(home: string, proj: string, name: string, mtime: number): string {
  const dir = path.join(home, ".claude", "projects", "fixture-slug");
  fs.mkdirSync(dir, { recursive: true });
  const T = new Date(mtime).toISOString();
  const L = (o: unknown) => JSON.stringify(o);
  const lines = [
    L({ type: "user", timestamp: T, cwd: proj, message: { role: "user", content: [{ type: "text", text: "hello" }] } }),
    // Assistant record exists (so it reads as a session, not residue) but carries no text and no tools.
    L({ type: "assistant", timestamp: T, message: { role: "assistant", content: [{ type: "text", text: "" }] } }),
  ];
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
  fs.utimesSync(file, new Date(mtime), new Date(mtime));
  return file;
}
{
  const { home, proj } = world("dirtygit");
  const canGit = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
  try {
    if (!canGit) {
      console.log("  skip git dirtiness test (git not available)");
    } else {
      // A real dirty repo: committed file, then modified — exactly the mid-project state.
      const run = (args: string[]) => spawnSync("git", args, { cwd: proj, encoding: "utf8" });
      run(["init"]);
      run(["config", "user.email", "t@t"]); run(["config", "user.name", "t"]);
      fs.writeFileSync(path.join(proj, "app.ts"), "export const x = 1;\n", "utf8");
      run(["add", "."]); run(["commit", "-m", "seed"]);
      fs.writeFileSync(path.join(proj, "app.ts"), "export const x = 2;\n", "utf8"); // dirty
      const oldWrap = writeOldWrap(proj, NOW - 120 * MIN);
      writeHollowTranscript(home, proj, "hollow.jsonl", NOW - 30 * MIN);
      const current = writeTranscript(home, proj, "current-session.jsonl", "new-work.ts", NOW);
      const r = runHook(home, proj, current);
      check("hollow dead session + dirty git → NO recovery (git is not the session's story)", () => {
        assert.strictEqual(r.status, 0, r.stderr);
        assert.strictEqual(wraps(proj).length, 1, "git dirtiness alone justified a recovery");
        assert.ok(String(r.stdout).includes(idOf(oldWrap)), "injection no longer hands off the real wrap");
      });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 3b: enrichment residue must never trigger a recovery (the 2026-07-02 self-burial) ----
{
  const { home, proj } = world("residue");
  try {
    const oldWrap = writeOldWrap(proj, NOW - 120 * MIN);
    // Residue NEWER than the newest wrap — exactly the shape that used to read as "a session
    // died unwrapped" and produce an empty note that buried the real hand-off.
    writeResidueTranscript(home, proj, "enrich-residue.jsonl", NOW - 30 * MIN);
    const current = writeTranscript(home, proj, "current-session.jsonl", "new-work.ts", NOW);
    const r = runHook(home, proj, current);
    check("residue newer than the wrap → NO recovery, the old hand-off stands", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(wraps(proj).length, 1, "a wrap was written off enrichment residue");
      assert.ok(String(r.stdout).includes(idOf(oldWrap)), "injection no longer hands off the real wrap:\n" + r.stdout);
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 4: failure anywhere → the hook still hands off and exits 0 (never disturb the session) ----
{
  const { home, proj } = world("broken");
  try {
    // Detection can't even look: ~/.claude/projects is a FILE, not a directory.
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "projects"), "not a directory", "utf8");
    const oldWrap = writeOldWrap(proj, NOW - 120 * MIN);
    const r = runHook(home, proj, path.join(home, "nowhere.jsonl"));
    check("broken transcript store → old hand-off still printed, exit 0, no wrap", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(wraps(proj).length, 1);
      assert.ok(String(r.stdout).includes(idOf(oldWrap)));
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}
{
  const { home, proj } = world("throw");
  try {
    // Recovery itself blows up mid-wrap: .wrap-it-up/wrapups is a FILE, so the wrap write throws.
    writeTranscript(home, proj, "dead-session.jsonl", "doomed.ts", NOW - 30 * MIN);
    const current = writeTranscript(home, proj, "current-session.jsonl", "new-work.ts", NOW);
    fs.mkdirSync(path.join(proj, ".wrap-it-up"), { recursive: true });
    fs.writeFileSync(path.join(proj, ".wrap-it-up", "wrapups"), "not a directory", "utf8");
    const r = runHook(home, proj, current);
    check("recovery that throws mid-wrap → caught, reported to stderr, still exit 0", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(String(r.stderr).includes("posthumous wrap failed"), "no honest failure note: " + r.stderr);
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

if (failures) { console.log(`posthumous wrap test: ${failures} FAILED`); process.exit(1); }
console.log("posthumous wrap test: all passed");
