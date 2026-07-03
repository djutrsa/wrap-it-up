// Hook + steering installer for the zero-click re-entry loop (headless / remote path).
// Two explicit, consented installs — nothing here ever runs on its own:
//   • Claude Code: idempotent edits to the PROJECT's .claude/settings.json — a SessionEnd hook that
//     wraps when a session ends, and a SessionStart(startup) hook that prints the latest wrap's
//     re-entry hand-off to stdout (Claude Code injects hook stdout as context).
//   • Kiro: a committed steering file (.kiro/steering/wrapitup-reentry.md) holding the latest
//     hand-off. Kiro reads steering at session startup, so `wrap` REFRESHES the file only when it
//     already exists — the install is the opt-in, the refresh is just keeping it true.
// The CLI layer owns consent (print the exact edit, confirm); this module owns only the file edits,
// so it stays engine-side and unit-testable headless. ZERO vscode/electron imports.

import * as fs from "fs";
import * as path from "path";

// The hook commands written into settings, resolved ABSOLUTE at install time (armed net): the old
// bare `wrap-it-up` assumed a global bin on PATH, so an npx-only user consented and the net
// silently never armed. `node "<cli.js>"` points at the cli.js sitting NEXT TO this compiled
// module — which exists in every layout that can run this code (dev repo out/, global install,
// npx cache, the widget's bundled engine). Both commands read the hook payload from stdin.
export function resolveHookCommand(sub: "session-end" | "session-start"): string {
  const cli = path.join(__dirname, "cli.js");
  if (fs.existsSync(cli)) return `node "${cli}" hook ${sub}`;
  return `wrap-it-up hook ${sub}`; // out-of-tree fallback — the install dry-run decides if it fires
}
export const SESSION_END_CMD = resolveHookCommand("session-end");
export const SESSION_START_CMD = resolveHookCommand("session-start");
// Ours = a command that runs OUR hook entry point, in either generation: the resolved
// `node "<…cli.js>" hook session-*` or the legacy bare `wrap-it-up hook session-*` (still
// recognized so uninstall/re-verify keep working on pre-0.0.19 installs).
const CMD_RE = /\bhook session-(end|start)\b/;

export interface HookEdit {
  file: string;
  before: string | null; // exact prior file text (null = file did not exist)
  after: string | null; // exact text to write (null = delete the file)
  changed: boolean;
}

export function claudeSettingsPath(folder: string): string {
  return path.join(folder, ".claude", "settings.json");
}

// The exact entries added under settings.hooks — shown verbatim to the user before writing.
// SessionEnd: no matcher (wrap on every way a session ends). SessionStart: "startup" only —
// resume restores the prior conversation and compact/clear are mid-flow, so injecting there
// would duplicate or interrupt rather than hand off.
export function wrapItUpHookConfig(): Record<string, unknown[]> {
  return {
    SessionEnd: [{ hooks: [{ type: "command", command: SESSION_END_CMD }] }],
    SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: SESSION_START_CMD }] }],
  };
}

const isOurs = (h: any): boolean =>
  h && h.type === "command" && typeof h.command === "string" && CMD_RE.test(h.command) &&
  (h.command.includes("wrap-it-up") || h.command.includes("cli.js"));
const groupHasOurs = (g: any): boolean => !!(g && Array.isArray(g.hooks) && g.hooks.some(isOurs));
const render = (obj: unknown): string => JSON.stringify(obj, null, 2) + "\n";

function readSettings(file: string): { text: string | null; obj: any } {
  let text: string | null = null;
  try { text = fs.readFileSync(file, "utf8"); } catch { /* absent */ }
  if (text === null) return { text, obj: {} };
  try {
    const obj = JSON.parse(text);
    return { text, obj: obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null };
  } catch {
    return { text, obj: null }; // unparseable — never guess-edit someone's settings
  }
}

// Compute the install edit. Idempotent: an event that already carries one of our hooks is left
// exactly as-is, so re-running install is a no-op (changed: false). Throws on an unparseable
// settings file — surfacing that beats silently rewriting a file we couldn't read.
export function planClaudeHooksInstall(folder: string): HookEdit {
  const file = claudeSettingsPath(folder);
  const { text, obj } = readSettings(file);
  if (obj === null) throw new Error(`${file} exists but is not valid JSON — fix it (or remove it) and re-run`);

  const hooks = obj.hooks && typeof obj.hooks === "object" && !Array.isArray(obj.hooks) ? obj.hooks : (obj.hooks = {});
  let changed = false;
  for (const [event, entries] of Object.entries(wrapItUpHookConfig())) {
    const arr = Array.isArray(hooks[event]) ? hooks[event] : (hooks[event] = []);
    if (arr.some(groupHasOurs)) continue; // already installed for this event
    arr.push(...entries);
    changed = true;
  }
  return { file, before: text, after: render(obj), changed };
}

// Compute the uninstall edit: remove exactly our hook commands, then prune what emptied — a group
// with no hooks left, an event with no groups left, a `hooks` key with no events left. A settings
// file that becomes {} is deleted (after: null), so install→uninstall on a fresh project restores
// the tree byte-clean. Everything the user put there themselves is untouched.
export function planClaudeHooksUninstall(folder: string): HookEdit {
  const file = claudeSettingsPath(folder);
  const { text, obj } = readSettings(file);
  if (text === null) return { file, before: null, after: null, changed: false };
  if (obj === null) throw new Error(`${file} is not valid JSON — remove the Wrap It Up entries by hand`);

  let changed = false;
  const hooks = obj.hooks && typeof obj.hooks === "object" && !Array.isArray(obj.hooks) ? obj.hooks : null;
  if (hooks) {
    for (const event of Object.keys(hooks)) {
      if (!Array.isArray(hooks[event])) continue;
      const kept = hooks[event]
        .map((g: any) => {
          if (!groupHasOurs(g)) return g;
          changed = true;
          const rest = g.hooks.filter((h: any) => !isOurs(h));
          return rest.length ? { ...g, hooks: rest } : null;
        })
        .filter(Boolean);
      if (kept.length) hooks[event] = kept;
      else delete hooks[event];
    }
    if (!Object.keys(hooks).length) delete obj.hooks;
  }
  if (!changed) return { file, before: text, after: text, changed: false };
  const after = Object.keys(obj).length ? render(obj) : null;
  return { file, before: text, after, changed: true };
}

// Is the `wrap-it-up` bin itself on PATH? Legacy (pre-0.0.19) installs invoke it by name, so this
// is how a legacy hook command is judged live or dead.
export function hasWrapItUpOnPath(): boolean {
  const exts = process.platform === "win32" ? ["", ".cmd", ".ps1", ".exe"] : [""];
  for (const d of (process.env.PATH || "").split(path.delimiter)) {
    if (!d) continue;
    for (const e of exts) {
      try { if (fs.existsSync(path.join(d, "wrap-it-up" + e))) return true; } catch { /* ignore */ }
    }
  }
  return false;
}

// The script path inside a resolved `node "<path>" hook session-*` command (null for the legacy
// bare form or anything hand-edited).
const commandScript = (cmd: string): string | null => {
  const m = cmd.match(/^node "(.+)" hook session-(?:end|start)$/);
  return m ? m[1] : null;
};

// Is this installed command verifiably DEAD (its target can no longer run)? Resolved form: the
// script file is gone (pruned npx cache, moved tree). Legacy bare form: `wrap-it-up` is not on
// PATH. Anything else that is still ours but hand-customized is left alone — never rewrite what
// we can't judge.
function commandLooksDead(cmd: string): boolean {
  const script = commandScript(cmd);
  if (script) return !fs.existsSync(script);
  if (/^wrap-it-up hook session-(end|start)$/.test(cmd)) return !hasWrapItUpOnPath();
  return false;
}

// Compute the re-arm edit (armed net, run on every engine invocation — CLI and widget alike): our
// hooks whose command is verifiably dead get re-pointed at THIS engine's resolved command.
// Maintenance of an install the user already consented to — never adds an event that isn't there,
// never touches foreign hooks, no-op when everything can still fire or when there's nothing ours.
export function planClaudeHooksReverify(folder: string): HookEdit {
  const file = claudeSettingsPath(folder);
  const { text, obj } = readSettings(file);
  if (text === null || obj === null) return { file, before: text, after: text, changed: false };
  let changed = false;
  const hooks = obj.hooks && typeof obj.hooks === "object" && !Array.isArray(obj.hooks) ? obj.hooks : null;
  if (hooks) {
    for (const event of Object.keys(hooks)) {
      if (!Array.isArray(hooks[event])) continue;
      for (const g of hooks[event]) {
        if (!g || !Array.isArray(g.hooks)) continue;
        for (const h of g.hooks) {
          if (!isOurs(h) || !commandLooksDead(h.command)) continue;
          h.command = resolveHookCommand(h.command.includes("session-end") ? "session-end" : "session-start");
          changed = true;
        }
      }
    }
  }
  if (!changed) return { file, before: text, after: text, changed: false };
  return { file, before: text, after: render(obj), changed: true };
}

// Apply a planned edit. Deleting also removes a now-empty .claude/ dir (created by us on install).
export function applyEdit(edit: HookEdit): void {
  if (!edit.changed) return;
  if (edit.after === null) {
    try { fs.unlinkSync(edit.file); } catch { /* already gone */ }
    try { fs.rmdirSync(path.dirname(edit.file)); } catch { /* not empty / not ours — keep */ }
    return;
  }
  fs.mkdirSync(path.dirname(edit.file), { recursive: true });
  fs.writeFileSync(edit.file, edit.after, "utf8");
}

// ---- Kiro steering (the Kiro half of the loop) ----

export function kiroSteeringPath(folder: string): string {
  return path.join(folder, ".kiro", "steering", "wrapitup-reentry.md");
}

// The steering document around a hand-off body. No frontmatter on purpose: frontmatter-less
// steering defaults to always-included on BOTH Kiro surfaces (IDE + CLI), and the file is small
// enough (hand-off body is hard-capped) to carry in context every request.
export function kiroSteeringContent(body: string | null): string {
  return (
    "# Wrap It Up — re-entry hand-off\n\n" +
    "<!-- Maintained by Wrap It Up: refreshed after each `wrap-it-up wrap`. Delete this file to stop. -->\n\n" +
    (body || "_No wrap yet — run `wrap-it-up wrap` at the end of a session and this fills in._") +
    "\n"
  );
}

export function writeKiroSteering(folder: string, body: string | null): string {
  const file = kiroSteeringPath(folder);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, kiroSteeringContent(body), "utf8");
  return file;
}

export function hasKiroSteering(folder: string): boolean {
  try { return fs.existsSync(kiroSteeringPath(folder)); } catch { return false; }
}

export function removeKiroSteering(folder: string): boolean {
  const file = kiroSteeringPath(folder);
  try { fs.unlinkSync(file); } catch { return false; }
  // prune the dirs we may have created, but only if they emptied
  try { fs.rmdirSync(path.dirname(file)); } catch { /* keep */ }
  try { fs.rmdirSync(path.dirname(path.dirname(file))); } catch { /* keep */ }
  return true;
}
