// Assertion test for the Kiro Crew adapter (src/kiroCrew.ts). Synthetic session that mirrors the
// real Crew schema (~/.kiro/sessions/<hash>/sess_<id>/{session.json,messages.jsonl}).
// No private data, no network. Run via `npm test`.

import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "wiu-crew-"));
process.env.WRAPITUP_KIRO_CREW_DIR = ROOT;
import { findTranscript, transcriptToEvents, transcriptToConversation } from "./kiroCrew";

const FOLDER = path.join(os.tmpdir(), "wiu-crew-test-proj");
const inside = (rel: string) => path.join(FOLDER, rel);
const outside = path.join(os.tmpdir(), "wiu-crew-OTHER", "stray.ts");
const CREW_WS = path.join(os.tmpdir(), "wiu-crew-workspace"); // chat's own workspace, NOT the target

const L = (type: string, extra: any, ts: string) => JSON.stringify({ id: type + ts, timestamp: ts, payload: { type, ...extra } });
const T = (s: number) => new Date(Date.UTC(2026, 10, 28, 22, 0, s)).toISOString();

function session(hash: string, id: string, mode: string, ws: string, lines: string[]): string {
  const dir = path.join(ROOT, hash, "sess_" + id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "session.json"), JSON.stringify({ id: "sess_" + id, agentMode: mode, workspacePaths: [ws], rootPaths: [ws] }));
  const f = path.join(dir, "messages.jsonl");
  fs.writeFileSync(f, lines.join("\n") + "\n");
  return f;
}

const wrapped = "[AGENT SYSTEM PROMPT] long prompt [END]\n[CURRENT USER REQUEST -- respond to this]\nadd a login page\n\n<EnvironmentContext>x</EnvironmentContext>";
const good = session("h1", "good", "kirocrew", CREW_WS, [
  L("user", { content: wrapped }, T(1)),
  L("assistant", { content: "thinking hidden", operationType: "Reasoning" }, T(2)),
  L("assistant", { content: "I'll create the page, then run tests.", operationType: "Say" }, T(3)),
  L("tool_call", { toolCallId: "a", toolName: "fs_write", args: { path: inside("login.ts"), text: "x" } }, T(4)),
  L("tool_result", { toolCallId: "a", content: "Created", success: true }, T(5)),
  L("tool_call", { toolCallId: "s", toolName: "fs_write", args: { path: outside, text: "x" } }, T(6)),
  L("tool_result", { toolCallId: "s", content: "Created", success: true }, T(7)),
  L("tool_call", { toolCallId: "p", toolName: "execute_pwsh", args: { command: "npm test", cwd: FOLDER } }, T(8)),
  L("tool_result", { toolCallId: "p", content: "Output:\n12 passing\n\nExit Code: 0", success: true }, T(9)),
  L("tool_call", { toolCallId: "f", toolName: "execute_pwsh", args: { command: "npm run build", cwd: FOLDER } }, T(10)),
  L("tool_result", { toolCallId: "f", content: "Output:\nerror TS2304\n\nExit Code: 2", success: true }, T(11)),
  L("tool_call", { toolCallId: "o", toolName: "execute_pwsh", args: { command: "git status", cwd: path.dirname(outside) } }, T(12)),
  L("tool_result", { toolCallId: "o", content: "Exit Code: 0", success: true }, T(13)),
]);
// A background worker session touching the same folder must be ignored.
session("h1", "bg", "kirocrew-lite", CREW_WS, [
  L("tool_call", { toolCallId: "b", toolName: "fs_write", args: { path: inside("bg.ts"), text: "x" } }, T(50)),
]);

let failures = 0;
function check(name: string, fn: () => void) {
  try { fn(); console.log("  ok   " + name); }
  catch (e: any) { failures++; console.log("  FAIL " + name + "\n       " + (e && e.message)); }
}

try {
  const events = transcriptToEvents(good, FOLDER);
  const conv = transcriptToConversation(good);
  const shells = events.filter((e) => e.kind === "shell.exec") as any[];

  check("findTranscript picks the session that touched the folder, skips background workers", () => {
    assert.strictEqual(findTranscript(FOLDER), good);
  });
  check("findTranscript returns null for an untouched folder", () => {
    assert.strictEqual(findTranscript(path.join(os.tmpdir(), "wiu-crew-nothing")), null);
  });
  check("exit codes parsed from 'Exit Code: N'", () => {
    assert.deepStrictEqual(shells.map((s) => [s.cmd, s.exitCode]), [["npm test", 0], ["npm run build", 2]]);
  });
  check("commands in other folders are dropped", () => {
    assert.ok(!shells.some((s) => s.cmd === "git status"));
  });
  check("file create is scoped to the target", () => {
    const fc = events.filter((e) => e.kind === "fs.change") as any[];
    assert.deepStrictEqual(fc.map((e) => [path.basename(e.uri), e.op]), [["login.ts", "create"]]);
  });
  check("timestamps are real and non-decreasing", () => {
    for (let i = 1; i < events.length; i++) assert.ok(events[i].t >= events[i - 1].t);
    assert.ok(events[0].t > 1e12);
  });
  check("conversation keeps the human's words only, plus Say text", () => {
    assert.deepStrictEqual(conv.map((c) => [c.role, c.text]), [["user", "add a login page"], ["assistant", "I'll create the page, then run tests."]]);
  });
} finally {
  fs.rmSync(ROOT, { recursive: true, force: true });
}

if (failures) { console.log(failures + " failure(s)"); process.exit(1); }
console.log("kiroCrew adapter: all checks passed");
