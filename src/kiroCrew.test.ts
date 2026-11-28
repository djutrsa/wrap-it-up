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

// A command naming a sibling folder that shares the target's prefix must NOT count as touching it.
const SIB = FOLDER + "-old";
const sibling = session("h9", "sib", "kirocrew", CREW_WS, [
  L("tool_call", { toolCallId: "x", toolName: "execute_pwsh", args: { command: "npm test --prefix " + SIB } }, T(60)),
  L("tool_result", { toolCallId: "x", content: "Exit Code: 1", success: true }, T(61)),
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
  check("a command naming a prefix-sharing sibling folder is not a match", () => {
    assert.ok(!transcriptToEvents(sibling, FOLDER).some((e) => e.kind === "shell.exec"));
  });
  check("folder followed by a shell delimiter matches; folder inside a longer path does not", () => {
    const f = session("h9", "delims", "kirocrew", CREW_WS, [
      ...["cd " + FOLDER + ";npm test", "cd " + FOLDER + "&&npm run a", "(cd " + FOLDER + ")", "ls " + FOLDER + "|grep x",
          "cat " + path.join("backup", FOLDER, "x.txt")].flatMap((cmd, i) => [
        L("tool_call", { toolCallId: "k" + i, toolName: "execute_pwsh", args: { command: cmd } }, T(62 + 2 * i)),
        L("tool_result", { toolCallId: "k" + i, content: "Exit Code: 0", success: true }, T(63 + 2 * i)),
      ]),
    ]);
    const cmds = transcriptToEvents(f, FOLDER).filter((e) => e.kind === "shell.exec").map((e: any) => e.cmd);
    assert.strictEqual(cmds.length, 4, JSON.stringify(cmds));
    assert.ok(!cmds.some((c: string) => c.startsWith("cat ")));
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
  // --- scoping when the chat's workspace differs from / equals the target ---
  const req = (s: string) => "[CURRENT USER REQUEST -- respond to this]\n" + s;
  const shared = session("h2", "shared", "kirocrew", CREW_WS, [
    L("user", { content: req("plan my private holiday") }, T(20)),
    L("assistant", { content: "Here is a holiday plan.", operationType: "Say" }, T(21)),
    L("user", { content: req("fix the login bug") }, T(22)),
    L("assistant", { content: "On it.", operationType: "Say" }, T(23)),
    L("tool_call", { toolCallId: "r", toolName: "fs_write", args: { path: "notes.md", text: "x" } }, T(24)),
    L("tool_result", { toolCallId: "r", content: "ok", success: true }, T(25)),
    L("tool_call", { toolCallId: "t", toolName: "execute_pwsh", args: { command: "npm test" } }, T(26)),
    L("tool_result", { toolCallId: "t", content: "Exit Code: 1", success: true }, T(27)),
    L("tool_call", { toolCallId: "c", toolName: "execute_pwsh", args: { command: "npm test", cwd: FOLDER } }, T(28)),
    L("tool_result", { toolCallId: "c", content: "Exit Code: 0", success: true }, T(29)),
  ]);
  check("shared workspace: relative write and cwd-less command are not attributed to the target", () => {
    const ev = transcriptToEvents(shared, FOLDER) as any[];
    assert.ok(!ev.some((e) => e.kind === "fs.change"));
    assert.deepStrictEqual(ev.filter((e) => e.kind === "shell.exec").map((e) => e.exitCode), [0]);
  });
  check("shared workspace: conversation starts at the request that led to the first touch", () => {
    assert.deepStrictEqual(transcriptToConversation(shared, FOLDER).map((c) => c.text), ["fix the login bug", "On it."]);
  });
  check("no folder given: full conversation (back-compat)", () => {
    assert.strictEqual(transcriptToConversation(shared).length, 4);
  });
  check("untouched folder: empty conversation", () => {
    assert.deepStrictEqual(transcriptToConversation(shared, path.join(os.tmpdir(), "wiu-crew-nothing")), []);
  });

  const own = session("h3", "own", "kirocrew", FOLDER, [
    L("user", { content: req("run the tests") }, T(40)),
    L("tool_call", { toolCallId: "w", toolName: "fs_write", args: { path: "src/a.ts", text: "x" } }, T(41)),
    L("tool_result", { toolCallId: "w", content: "ok", success: true }, T(42)),
    L("tool_call", { toolCallId: "n", toolName: "execute_pwsh", args: { command: "npm test" } }, T(43)),
    L("tool_result", { toolCallId: "n", content: "Exit Code: 3", success: true }, T(44)),
    L("tool_call", { toolCallId: "e", toolName: "execute_pwsh", args: { command: "git status", cwd: path.dirname(outside) } }, T(45)),
    L("tool_result", { toolCallId: "e", content: "Exit Code: 0", success: true }, T(46)),
  ]);
  check("own workspace: cwd-less command and relative write count; commands run elsewhere do not", () => {
    const ev = transcriptToEvents(own, FOLDER) as any[];
    assert.deepStrictEqual(ev.filter((e) => e.kind === "shell.exec").map((e) => [e.cmd, e.exitCode]), [["npm test", 3]]);
    assert.deepStrictEqual(ev.filter((e) => e.kind === "fs.change").map((e) => e.uri), [path.join(FOLDER, "src", "a.ts")]);
  });
  check("own workspace: whole conversation kept", () => {
    assert.deepStrictEqual(transcriptToConversation(own, FOLDER).map((c) => c.text), ["run the tests"]);
  });
  // --- scan speed: the line pre-test must not change which sessions match ---
  const FOLDER2 = path.join(os.tmpdir(), "wiu-crew-scan-proj");
  const fwd = FOLDER2.replace(/\\/g, "/");
  session("h4", "mention", "kirocrew", CREW_WS, [ // names the folder in chat text only: must NOT match
    L("user", { content: req("look at " + FOLDER2) }, T(60)),
    L("assistant", { content: "about " + FOLDER2, operationType: "Say" }, T(61)),
  ]);
  check("a chat that only MENTIONS the folder in text does not match", () => {
    assert.strictEqual(findTranscript(FOLDER2), null);
  });
  const viaFwd = session("h5", "fwd", "kirocrew", CREW_WS, [
    L("tool_call", { toolCallId: "x", toolName: "execute_pwsh", args: { command: "cd " + fwd + " && npm test" } }, T(70)),
  ]);
  check("a command naming the folder with forward slashes matches", () => {
    assert.strictEqual(findTranscript(FOLDER2), viaFwd);
  });
  check("a malformed line is skipped, not fatal", () => {
    fs.appendFileSync(viaFwd, "{not json " + fwd + ' "tool_call"\n');
    assert.strictEqual(findTranscript(FOLDER2), viaFwd);
  });
  check("cache re-reads a chat that grew", () => {
    const before = transcriptToEvents(viaFwd, FOLDER2).length;
    fs.appendFileSync(viaFwd, L("tool_call", { toolCallId: "y", toolName: "execute_pwsh", args: { command: "npm run build", cwd: FOLDER2 } }, T(71)) + "\n" +
      L("tool_result", { toolCallId: "y", content: "Exit Code: 0", success: true }, T(72)) + "\n");
    assert.strictEqual(transcriptToEvents(viaFwd, FOLDER2).length, before + 1);
  });
  // --- conversation scoping: later talk about another project is dropped ---
  const OTHER = path.join(os.tmpdir(), "wiu-crew-private-proj");
  const drift = session("h6", "drift", "kirocrew", CREW_WS, [
    L("user", { content: req("fix the login bug") }, T(80)),
    L("tool_call", { toolCallId: "d1", toolName: "fs_write", args: { path: inside("login.ts"), text: "x" } }, T(81)),
    L("user", { content: req("thanks, looks good") }, T(82)),
    L("assistant", { content: "Glad it works.", operationType: "Say" }, T(83)),
    L("user", { content: req("now add tests") }, T(84)),
    L("tool_call", { toolCallId: "d2", toolName: "fs_write", args: { path: inside("login.test.ts"), text: "x" } }, T(85)),
    L("user", { content: req("work on my secret side project") }, T(86)),
    L("tool_call", { toolCallId: "d3", toolName: "fs_write", args: { path: path.join(OTHER, "a.ts"), text: "x" } }, T(87)),
    L("user", { content: req("what should I name it?") }, T(88)),
  ]);
  check("shared workspace: exchanges about other projects after the work are dropped", () => {
    assert.deepStrictEqual(transcriptToConversation(drift, FOLDER).map((c) => c.text),
      ["fix the login bug", "thanks, looks good", "Glad it works.", "now add tests"]);
  });
  const between = session("h6", "between", "kirocrew", CREW_WS, [
    L("user", { content: req("fix the login bug") }, T(90)),
    L("tool_call", { toolCallId: "b1", toolName: "fs_write", args: { path: inside("login.ts"), text: "x" } }, T(91)),
    L("user", { content: req("side project quick fix") }, T(92)),
    L("tool_call", { toolCallId: "b2", toolName: "fs_write", args: { path: path.join(OTHER, "b.ts"), text: "x" } }, T(93)),
    L("user", { content: req("back to login: add tests") }, T(94)),
    L("tool_call", { toolCallId: "b3", toolName: "fs_write", args: { path: inside("t.ts"), text: "x" } }, T(95)),
  ]);
  check("shared workspace: an exchange that only touched another project is dropped mid-chat", () => {
    assert.deepStrictEqual(transcriptToConversation(between, FOLDER).map((c) => c.text), ["fix the login bug", "back to login: add tests"]);
  });

  // --- relative paths: a parent workspace's relative write counts everywhere ---
  const PARENT = path.dirname(FOLDER);
  const relPath = path.join(path.basename(FOLDER), "rel.ts");
  const rel = session("h7", "rel", "kirocrew", PARENT, [
    L("user", { content: req("edit via relative path") }, T(100)),
    L("tool_call", { toolCallId: "r1", toolName: "fs_write", args: { path: relPath, text: "x" } }, T(101)),
    L("tool_result", { toolCallId: "r1", content: "ok", success: true }, T(102)),
  ]);
  check("parent workspace: relative write yields events AND the conversation", () => {
    assert.ok(transcriptToEvents(rel, FOLDER).some((e) => e.kind === "fs.change"));
    assert.deepStrictEqual(transcriptToConversation(rel, FOLDER).map((c) => c.text), ["edit via relative path"]);
  });

  // --- scan limits ---
  const FOLDER3 = path.join(os.tmpdir(), "wiu-crew-big-proj");
  const big = session("h8", "big", "kirocrew", CREW_WS, [
    L("tool_call", { toolCallId: "g", toolName: "execute_pwsh", args: { command: "npm test", cwd: FOLDER3 } }, T(110)),
  ]);
  check("a chat whose touch sits after a chunk boundary is still found", () => {
    // Pad with > 1 MB of lines before the touch so the match is in a later read chunk.
    const pad = Array.from({ length: 1200 }, (_, i) => L("assistant", { content: "é".repeat(500), operationType: "Say" }, T(109))).join("\n");
    fs.writeFileSync(big, pad + "\n" + fs.readFileSync(big, "utf8"));
    assert.strictEqual(findTranscript(FOLDER3), big);
  });
} finally {
  fs.rmSync(ROOT, { recursive: true, force: true });
}

if (failures) { console.log(failures + " failure(s)"); process.exit(1); }
console.log("kiroCrew adapter: all checks passed");
