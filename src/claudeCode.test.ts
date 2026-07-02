// Golden test for the Claude Code adapter → engine grounding path (src/claudeCode.ts →
// core/reduce.ts → core/wrap.ts). Self-contained: writes a synthetic transcript that mirrors the
// REAL ~/.claude/projects/<slug>/<uuid>.jsonl schema (user/assistant lines, message.content blocks,
// tool_use/tool_result with is_error + "Exit code N"), then locks the parity-critical outputs —
// events, conversation, and the DETERMINISTIC local wrap JSON (status verdict, recovered/failed
// runs, file scoping) — so grounding behavior can't drift silently through refactors.
// Also covers the format canary (sources.transcriptParsedEmpty): a nonempty transcript that parses
// to NOTHING must be flagged instead of silently producing a chat-blind wrap.
// No private data committed; no network; cleans up its temp files. Run via `npm test`.

import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { transcriptToEvents, transcriptToConversation } from "./claudeCode";
import { transcriptParsedEmpty } from "./sources";
import { reduceEvents } from "./core/reduce";
import { buildLocalWrap } from "./core/wrap";
import { SessionContext } from "./core/types";

// A wrap-target folder (need not exist — the adapter only reads the log + scopes paths).
const FOLDER = path.join(os.tmpdir(), "wiu-cc-test-proj");
const inside = (rel: string) => path.join(FOLDER, rel);
const outside = path.join(os.tmpdir(), "wiu-cc-OTHER-repo", "stray.ts"); // must be dropped by scoping

const T = (n: number) => new Date(Date.UTC(2026, 0, 1, 12, n)).toISOString();
const L = (o: unknown) => JSON.stringify(o);
const lines: string[] = [
  // 1) the developer's goal (chat-AWARE signal — must survive into the conversation)
  L({ type: "user", timestamp: T(0), cwd: FOLDER, message: { role: "user", content: [
    { type: "text", text: "fix the failing login test" },
  ] } }),
  // 2) assistant narrates + runs the test (fails first)
  L({ type: "assistant", timestamp: T(1), message: { role: "assistant", content: [
    { type: "text", text: "Running the suite to see the failure first." },
    { type: "tool_use", id: "tu_fail", name: "Bash", input: { command: "npm test" } },
  ] } }),
  L({ type: "user", timestamp: T(2), message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "tu_fail", is_error: true, content: [{ type: "text", text: "1 failing — auth.test.ts\nExit code 1" }] },
  ] } }),
  // 3) edits: one inside the project, one Write (create) inside, one stray edit OUTSIDE (dropped)
  L({ type: "assistant", timestamp: T(3), message: { role: "assistant", content: [
    { type: "tool_use", id: "tu_edit", name: "Edit", input: { file_path: inside("src/auth.ts"), old_string: "a", new_string: "b" } },
    { type: "tool_use", id: "tu_write", name: "Write", input: { file_path: inside("src/token.ts"), content: "export {};" } },
    { type: "tool_use", id: "tu_stray", name: "Edit", input: { file_path: outside, old_string: "x", new_string: "y" } },
  ] } }),
  // 4) retry passes (fixed in-flight → recoveredRuns), then a NEW failure that stays current
  L({ type: "assistant", timestamp: T(4), message: { role: "assistant", content: [
    { type: "tool_use", id: "tu_pass", name: "Bash", input: { command: "npm test" } },
  ] } }),
  L({ type: "user", timestamp: T(5), message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "tu_pass", content: [{ type: "text", text: "12 passing" }] },
  ] } }),
  L({ type: "assistant", timestamp: T(6), message: { role: "assistant", content: [
    { type: "text", text: "Tests pass now; lint still fails on the new file." },
    { type: "tool_use", id: "tu_lint", name: "Bash", input: { command: "npm run lint" } },
  ] } }),
  L({ type: "user", timestamp: T(7), message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "tu_lint", is_error: true, content: [{ type: "text", text: "token.ts: missing return type\nExit code 1" }] },
  ] } }),
  // 5) injected meta (hooks/reminders) — must NOT appear in the conversation
  L({ type: "user", isMeta: true, timestamp: T(8), message: { role: "user", content: [{ type: "text", text: "<system-reminder>noise</system-reminder>" }] } }),
];

const tmp = path.join(os.tmpdir(), "wiu-cc-fixture-" + process.pid + ".jsonl");
fs.writeFileSync(tmp, lines.join("\n") + "\n", "utf8");

let failures = 0;
function check(name: string, fn: () => void) {
  try { fn(); console.log("  ok   " + name); }
  catch (e: any) { failures++; console.log("  FAIL " + name + "\n       " + (e && e.message)); }
}

try {
  const events = transcriptToEvents(tmp, FOLDER);
  const conv = transcriptToConversation(tmp);
  const shells = events.filter((e) => e.kind === "shell.exec") as Array<any>;
  const fsChanges = events.filter((e) => e.kind === "fs.change") as Array<any>;
  const base = (u: string) => u.split(/[\\/]/).pop();

  console.log("Claude Code adapter golden test:");

  check("captures all three shell runs with real exit codes", () => {
    assert.strictEqual(shells.length, 3);
    assert.deepStrictEqual(shells.map((s) => [s.cmd, s.exitCode]), [["npm test", 1], ["npm test", 0], ["npm run lint", 1]]);
  });
  check("failed run keeps its output tail (the error text the note quotes)", () => {
    assert.ok(shells[2].outTail.includes("missing return type"));
  });
  check("edits inside the project become fs.change; Write is a create", () => {
    assert.deepStrictEqual(fsChanges.map((f) => [base(f.uri), f.op]), [["auth.ts", "change"], ["token.ts", "create"]]);
  });
  check("an edit OUTSIDE the wrap target is dropped (no cross-folder contamination)", () => {
    assert.ok(!events.some((e) => "uri" in e && String((e as any).uri).includes("stray")));
  });
  check("conversation keeps the goal + narration, drops tool payloads and isMeta", () => {
    assert.deepStrictEqual(conv.map((t) => t.role), ["user", "assistant", "assistant"]);
    assert.strictEqual(conv[0].text, "fix the failing login test");
    assert.ok(conv[2].text.startsWith("Tests pass now"));
  });

  // ---- the golden wrap: deterministic local wrap from this exact evidence ----
  const derived = reduceEvents(events);
  const ctx: SessionContext = {
    events, derived, workspaceName: "wiu-cc-test-proj", dirtyBuffers: [],
    changedFileContents: [], conversation: conv, span: { start: events[0].t, end: events[events.length - 1].t },
  };
  const wrap = buildLocalWrap(ctx);

  check("status is grounded: pass + a current failure ⇒ Partially working", () => {
    assert.strictEqual(wrap.status, "Partially working");
  });
  check("fail→pass of the same command is reported as fixed in-flight", () => {
    assert.deepStrictEqual(derived.recoveredRuns, [{ cmd: "npm test" }]);
    assert.ok(wrap.whatWorks.some((w) => w.includes("`npm test` was failing earlier and now passes")));
  });
  check("the still-failing lint is the current broken state (not stale)", () => {
    assert.deepStrictEqual(derived.failedRuns.map((r) => [r.cmd, r.stale]), [["npm run lint", false]]);
    assert.ok(wrap.whatBroke.some((w) => w.includes("`npm run lint` failed (exit 1)")));
  });
  check("captured run record keeps the full honest history", () => {
    assert.deepStrictEqual(wrap.capturedContext.runOutput, ["PASS  npm test", "FAIL  npm run lint (exit 1)"]);
  });
  check("changed files come from the session evidence", () => {
    assert.deepStrictEqual([...wrap.capturedContext.changedFiles].sort(), ["auth.ts", "token.ts"]);
  });

  // ---- format canary ----
  const junk = path.join(os.tmpdir(), "wiu-cc-junk-" + process.pid + ".jsonl");
  fs.writeFileSync(junk, Array(80).fill(L({ v: 2, kind: "SomethingNew", payload: { blob: "x".repeat(40) } })).join("\n"), "utf8");
  try {
    check("canary: nonempty transcript parsing to nothing is flagged", () => {
      const ev = transcriptToEvents(junk, FOLDER);
      const cv = transcriptToConversation(junk);
      assert.strictEqual(ev.length + cv.length, 0, "junk fixture unexpectedly parsed");
      assert.strictEqual(transcriptParsedEmpty(junk, ev, cv), true);
    });
    check("canary stays quiet when the transcript parsed or is tiny", () => {
      assert.strictEqual(transcriptParsedEmpty(tmp, events, conv), false);
      const tiny = path.join(os.tmpdir(), "wiu-cc-tiny-" + process.pid + ".jsonl");
      fs.writeFileSync(tiny, "{}\n", "utf8");
      try { assert.strictEqual(transcriptParsedEmpty(tiny, [], []), false); }
      finally { fs.unlinkSync(tiny); }
    });
  } finally {
    fs.unlinkSync(junk);
  }
} finally {
  try { fs.unlinkSync(tmp); } catch { /* ignore */ }
}

if (failures) { console.log(`claudeCode golden test: ${failures} FAILED`); process.exit(1); }
console.log("claudeCode golden test: all passed");
