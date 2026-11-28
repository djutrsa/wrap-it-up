// Kiro Crew session adapter.
//
// Kiro Crew persists each chat under the home directory (NOT under ~/.kiro/sessions/cli):
//   ~/.kiro/sessions/<workspace-hash>/sess_<uuid>/session.json    -> { workspacePaths, rootPaths, agentMode, ... }
//   ~/.kiro/sessions/<workspace-hash>/sess_<uuid>/messages.jsonl  -> one JSON per line:
//        { id, timestamp (ISO), payload: { type, ... } }
//      payload.type: user | assistant (operationType Say|Reasoning) | tool_call | tool_result | ...
//      tool_call   { toolCallId, toolName, args }
//      tool_result { toolCallId, content (string), success }
//      execute_pwsh content ends with "Exit Code: N".
// WRAPITUP_KIRO_CREW_DIR overrides the sessions root (tests / non-standard installs).
//
// A Crew chat usually lives in the fixed Crew workspace, while the repo being wrapped is elsewhere.
// So a session is relevant to `folder` when its workspace IS the folder, OR when it touched files
// inside the folder (a write tool path, or a command / cwd that names it).

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { StringDecoder } from "string_decoder";
import { WrapEvent, Turn } from "./core/types";

function sessionsRoot(): string {
  return process.env.WRAPITUP_KIRO_CREW_DIR || path.join(os.homedir(), ".kiro", "sessions");
}

const norm = (p: string): string => {
  const n = path.normalize(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? n.toLowerCase() : n;
};

function isAncestorOrEqual(parent: string, child: string): boolean {
  if (parent === child) return true;
  return child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

// File-writing tools Crew uses. Anything with "delete" in the name is treated as a delete.
const WRITE_TOOLS = new Set(["fs_write", "fs_append", "str_replace", "write", "edit", "create_file"]);
const SHELL_TOOLS = new Set(["execute_pwsh", "execute_bash", "bash", "shell"]);

interface Rec { ts: number; p: any }

// One-entry cache: a wrap parses the same file twice (events, then conversation). Keyed on
// path + mtime + size so a chat that grew between calls is re-read.
let cache: { key: string; recs: Rec[] } | null = null;

function readRecords(file: string): Rec[] {
  let key = "";
  try { const st = fs.statSync(file); key = file + "|" + st.mtimeMs + "|" + st.size; } catch { return []; }
  if (cache && cache.key === key) return cache.recs;
  const recs = parseRecords(file);
  cache = { key, recs };
  return recs;
}

function parseRecords(file: string): Rec[] {
  let data: string;
  try { data = fs.readFileSync(file, "utf8"); } catch { return []; }
  const out: Rec[] = [];
  let last = 0;
  for (const line of data.split("\n")) {
    if (!line.trim()) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || !o.payload || typeof o.payload.type !== "string") continue;
    let ts = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
    if (!isFinite(ts)) ts = last;
    last = Math.max(last, ts);
    out.push({ ts: last, p: o.payload });
  }
  return out;
}

function readMeta(messages: string): { workspaces: string[]; agentMode: string } {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(path.dirname(messages), "session.json"), "utf8"));
    const ws = [...(Array.isArray(o.workspacePaths) ? o.workspacePaths : []), ...(Array.isArray(o.rootPaths) ? o.rootPaths : [])]
      .filter((x: unknown): x is string => typeof x === "string" && !!x);
    return { workspaces: ws, agentMode: typeof o.agentMode === "string" ? o.agentMode : "" };
  } catch {
    return { workspaces: [], agentMode: "" };
  }
}

// Matches `want` as a whole path inside a command: not preceded by a path character (so
// /backup/home/u/proj does not match /home/u/proj) and not followed by a name character (so proj
// does not match proj-old). Any other next char counts as a boundary: space, quote, slash, ; & | ) etc.
let folderReCache: { want: string; re: RegExp } | null = null;
function folderRe(want: string): RegExp {
  if (folderReCache && folderReCache.want === want) return folderReCache.re;
  const re = new RegExp("(?<![\\w.\\-/\\\\])" + want.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![\\w.\\-])");
  folderReCache = { want, re };
  return re;
}

// Does this tool call point INSIDE `want` (already norm'd)? Write paths, shell cwd, or a command
// that names the folder.
function callTouches(toolName: string, args: any, want: string): boolean {
  if (!args || typeof args !== "object") return false;
  if (typeof args.path === "string" && args.path && path.isAbsolute(args.path) && isAncestorOrEqual(want, norm(args.path))) return true;
  if (SHELL_TOOLS.has(toolName)) {
    if (typeof args.cwd === "string" && args.cwd && isAncestorOrEqual(want, norm(args.cwd))) return true;
    if (typeof args.command === "string" && args.command.length) {
      const c = process.platform === "win32" ? args.command.toLowerCase().replace(/\//g, "\\") : args.command;
      if (folderRe(want).test(c)) return true;
    }
  }
  return false;
}

// Absolute form of a tool's path arg: as-is when absolute, else resolved against the session's
// first workspace (Crew's cwd for relative paths). Null when it cannot be resolved.
function absPath(p: string, workspaces: string[]): string | null {
  if (path.isAbsolute(p)) return p;
  return workspaces.length ? path.resolve(workspaces[0], p) : null;
}

// The one test for "this tool call touched the target", shared by session discovery, events and
// conversation scoping so they agree. Adds relative write/delete paths (resolved against the
// session workspace) to callTouches. Cwd-less commands are NOT counted here: they only count when
// the whole session ran inside the target, which callers handle separately.
function touchesTarget(toolName: string, args: any, want: string, workspaces: string[]): boolean {
  if (callTouches(toolName, args, want)) return true;
  if (!args || typeof args.path !== "string" || !args.path || path.isAbsolute(args.path)) return false;
  if (!WRITE_TOOLS.has(toolName) && !/delete/i.test(toolName)) return false;
  const abs = absPath(args.path, workspaces);
  return abs !== null && isAncestorOrEqual(want, norm(abs));
}

// True when the chat ran inside the target (its workspace is the target or a folder under it).
function sessionWorkspaceInTarget(workspaces: string[], want: string): boolean {
  return workspaces.some((w) => isAncestorOrEqual(want, norm(w)));
}

// Cheap pre-test, run per raw line BEFORE JSON.parse: only a tool_call line that spells the folder
// (JSON-escaped backslashes, forward slashes, or plain) can touch it. Most lines are long system
// prompts and tool output; skipping their parse is what keeps the scan fast.
function mightTouch(line: string, variants: string[]): boolean {
  if (line.indexOf('"tool_call"') < 0) return false;
  const l = process.platform === "win32" ? line.toLowerCase() : line;
  for (const v of variants) if (l.indexOf(v) >= 0) return true;
  return false;
}

// Calls `fn` for each line of `file`, reading 1 MB at a time so a huge chat is never held in memory
// whole. Stops early when `fn` returns true (result true) or the byte `budget` runs out (result false).
function scanLines(file: string, budget: { bytes: number }, fn: (line: string) => boolean): boolean {
  let fd: number;
  try { fd = fs.openSync(file, "r"); } catch { return false; }
  try {
    const buf = Buffer.alloc(1 << 20);
    const dec = new StringDecoder("utf8"); // keeps a multi-byte char split across chunks intact
    let rest = "";
    for (;;) {
      if (budget.bytes <= 0) return false;
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      budget.bytes -= n;
      const parts = (rest + dec.write(buf.subarray(0, n))).split("\n");
      rest = parts.pop() || "";
      for (const line of parts) if (fn(line)) return true;
    }
    return rest ? fn(rest) : false;
  } catch {
    return false;
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

// Per-file verdicts, keyed on target + path + mtime + size, so repeat probes (wrap, then
// regenerate) skip files that have not changed.
const verdicts = new Map<string, boolean>();

function touchesFolder(file: string, want: string, workspaces: string[], budget: { bytes: number }): boolean {
  let st: fs.Stats;
  try { st = fs.statSync(file); } catch { return false; }
  if (st.size > MAX_FILE_BYTES) return false;
  const key = want + "|" + file + "|" + st.mtimeMs + "|" + st.size;
  const hit = verdicts.get(key);
  if (hit !== undefined) return hit;
  const variants = [want, want.replace(/\\/g, "\\\\"), want.replace(/\\/g, "/")];
  // A relative write path never spells the whole target, only its part under the workspace.
  for (const w of workspaces) {
    const nw = norm(w);
    if (nw !== want && isAncestorOrEqual(nw, want)) {
      const rel = path.relative(nw, want);
      variants.push(rel, rel.replace(/\\/g, "\\\\"), rel.replace(/\\/g, "/"));
    }
  }
  const before = budget.bytes;
  const found = scanLines(file, budget, (line) => {
    if (!mightTouch(line, variants)) return false;
    let o: any;
    try { o = JSON.parse(line); } catch { return false; }
    const p = o && o.payload;
    return !!p && p.type === "tool_call" && touchesTarget(String(p.toolName || ""), p.args, want, workspaces);
  });
  // Only cache a verdict from a full read; a scan cut short by the budget proves nothing.
  if (found || before - budget.bytes >= st.size) verdicts.set(key, found);
  return found;
}

// Newest-first sessions examined per probe. Bounds the cost for users with long history.
const MAX_SESSIONS_SCANNED = 200;
// Chats larger than this are skipped by the scan (a session whose workspace IS the target still matches).
const MAX_FILE_BYTES = 64 * 1024 * 1024;
// Total bytes read per probe across all chats, so a folder with no Crew history returns fast.
const MAX_SCAN_BYTES = 256 * 1024 * 1024;

// Most-recent relevant Crew session: its workspace is the folder (or an ancestor that also touched
// it), or any session that touched the folder. Background workers (agentMode kirocrew-lite) are skipped.
export function findTranscript(folder: string): string | null {
  const want = norm(folder);
  const root = sessionsRoot();
  const all: { file: string; mtime: number }[] = [];
  try {
    for (const h of fs.readdirSync(root)) {
      if (h === "cli" || h.startsWith(".")) continue;
      const hd = path.join(root, h);
      let subs: string[];
      try { subs = fs.readdirSync(hd); } catch { continue; }
      for (const s of subs) {
        if (!s.startsWith("sess_")) continue;
        const f = path.join(hd, s, "messages.jsonl");
        try { all.push({ file: f, mtime: fs.statSync(f).mtimeMs }); } catch { /* skip */ }
      }
    }
  } catch {
    return null; // no sessions dir
  }
  all.sort((a, b) => b.mtime - a.mtime);

  const budget = { bytes: MAX_SCAN_BYTES };
  for (const c of all.slice(0, MAX_SESSIONS_SCANNED)) {
    const meta = readMeta(c.file);
    if (meta.agentMode === "kirocrew-lite") continue;
    const wsMatch = meta.workspaces.some((w) => norm(w) === want);
    if (wsMatch) return c.file;
    if (budget.bytes > 0 && touchesFolder(c.file, want, meta.workspaces, budget)) return c.file;
  }
  return null;
}

const langOf = (p: string): string => (p.split(".").pop() || "").toLowerCase();

const clipCmd = (c: string): string => {
  const one = c.replace(/\s+/g, " ").trim();
  return one.length > 200 ? one.slice(0, 200) + " ..." : one;
};

// execute_pwsh output ends with "Exit Code: N". Take the LAST match; absent -> null.
function parseExit(s: unknown): number | null {
  if (typeof s !== "string") return null;
  const all = s.match(/Exit Code:\s*(-?\d+)/gi);
  if (!all || !all.length) return null;
  const m = all[all.length - 1].match(/(-?\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

export function transcriptToEvents(file: string, folder?: string): WrapEvent[] {
  const events: WrapEvent[] = [];
  const want = folder ? norm(folder) : null;
  // Relative paths and cwd-less commands are relative to the SESSION's workspace, not the target.
  // Resolve against it. Without a known workspace a relative path cannot be attributed: drop it.
  const workspaces = want ? readMeta(file).workspaces : [];
  const wsInTarget = !!want && sessionWorkspaceInTarget(workspaces, want);
  // Returns the absolute path when `p` is inside the target, else null. Events carry the absolute
  // path so a workspace that is a SUBFOLDER of the target does not leave a misleading relative path.
  const resolveInScope = (p: string): string | null => {
    const abs = want ? absPath(p, workspaces) : path.isAbsolute(p) || !workspaces.length ? p : path.resolve(workspaces[0], p);
    if (abs === null) return null;
    return !want || isAncestorOrEqual(want, norm(abs)) ? abs : null;
  };

  const calls = new Map<string, { name: string; args: any }>();
  for (const r of readRecords(file)) {
    const p = r.p;
    if (p.type === "tool_call" && typeof p.toolCallId === "string") {
      calls.set(p.toolCallId, { name: String(p.toolName || ""), args: p.args || {} });
      continue;
    }
    if (p.type !== "tool_result" || typeof p.toolCallId !== "string") continue;
    const call = calls.get(p.toolCallId);
    if (!call || p.success === false && !SHELL_TOOLS.has(call.name)) continue;
    const { name, args } = call;
    const t = r.ts;

    if (SHELL_TOOLS.has(name)) {
      const cmd = clipCmd(String(args.command || ""));
      if (!cmd) continue;
      // Crew chats run commands in many repos. Keep only ones tied to the wrap target.
      // A command with no cwd ran in the session workspace: it counts when that workspace is the target.
      const noCwd = !(typeof args.cwd === "string" && args.cwd);
      if (want && !(callTouches(name, args, want) || (wsInTarget && noCwd))) continue;
      let exitCode = parseExit(p.content);
      if (exitCode === null) exitCode = p.success === false ? 1 : 0;
      const out = typeof p.content === "string" ? p.content : "";
      events.push({ t, kind: "shell.exec", cmd, exitCode, outTail: out.slice(-1200) });
    } else if (WRITE_TOOLS.has(name)) {
      const uri = typeof args.path === "string" && args.path ? resolveInScope(args.path) : null;
      if (uri) {
        events.push({ t, kind: "doc.change", uri, lang: langOf(uri), churn: 1, dirty: false });
        // fs_write may create or overwrite; reconcileGitStatus() demotes a false create later.
        const op: "create" | "change" = name === "fs_write" || name === "create_file" ? "create" : "change";
        events.push({ t, kind: "fs.change", uri, op });
      }
    } else if (/delete/i.test(name)) {
      const uri = typeof args.path === "string" && args.path ? resolveInScope(args.path) : null;
      if (uri) events.push({ t, kind: "fs.change", uri, op: "delete" });
    }
    // reads, searches, web, MCP tools: no event.
  }
  return events;
}

// Crew prefixes the first user turn (and re-injects on later ones) with system and session blocks.
// The human's words sit under "[CURRENT USER REQUEST -- respond to this]" and before <EnvironmentContext>.
function humanText(content: string): string {
  const marker = "[CURRENT USER REQUEST -- respond to this]";
  let s = content;
  const i = s.lastIndexOf(marker);
  if (i >= 0) s = s.slice(i + marker.length);
  const e = s.indexOf("<EnvironmentContext>");
  if (e >= 0) s = s.slice(0, e);
  return s.trim();
}

// With `folder`, the chat is scoped to the target so talk about other projects does not reach the
// note or the model. A session that ran inside the target is kept in full. Otherwise the chat is
// split into exchanges (a user turn plus everything until the next user turn), and an exchange is
// kept when it touched the target, or when it ran no tools and sits between two kept exchanges
// (follow-up talk about the same work). Exchanges that only touched other places, and everything
// before the first or after the last touching exchange, are dropped. Nothing touched -> empty.
export function transcriptToConversation(file: string, folder?: string): Turn[] {
  const want = folder ? norm(folder) : null;
  const workspaces = want ? readMeta(file).workspaces : [];
  const scoped = !!want && !sessionWorkspaceInTarget(workspaces, want);
  type Ex = { turns: Turn[]; touched: boolean; tools: boolean };
  const exs: Ex[] = [{ turns: [], touched: false, tools: false }];
  for (const r of readRecords(file)) {
    const p = r.p;
    const ex = exs[exs.length - 1];
    if (p.type === "tool_call") {
      ex.tools = true;
      if (want && touchesTarget(String(p.toolName || ""), p.args, want, workspaces)) ex.touched = true;
      continue;
    }
    let role: "user" | "assistant" | null = null;
    let text = "";
    if (p.type === "user" && typeof p.content === "string") {
      role = "user";
      text = humanText(p.content);
    } else if (p.type === "assistant" && p.operationType === "Say" && typeof p.content === "string") {
      role = "assistant"; // "Reasoning" is hidden thinking, not narration
      text = p.content.trim();
    }
    if (!role || !text) continue;
    if (role === "user") exs.push({ turns: [], touched: false, tools: false });
    exs[exs.length - 1].turns.push({ t: r.ts, role, text: text.length > 4000 ? text.slice(0, 4000) : text });
  }
  if (!scoped) return exs.flatMap((e) => e.turns); // no folder, or the chat ran inside the target
  const first = exs.findIndex((e) => e.touched);
  if (first < 0) return [];
  let last = first;
  for (let i = exs.length - 1; i > first; i--) if (exs[i].touched) { last = i; break; }
  const out: Turn[] = [];
  for (let i = first; i <= last; i++) {
    const e = exs[i];
    if (e.touched || !e.tools) out.push(...e.turns);
  }
  return out;
}
