#!/usr/bin/env node
"use strict";
// `npx wrap-it-up` entry point. Three doors:
//   • Engine subcommands (`wrap`, `show`, `resume`, `feedback`, `regenerate`, `hook`, `hooks`) run
//     the headless broker (out/cli.js) IN-PROCESS under plain node — no display and NO Electron
//     touched, so a headless devbox over SSH gets a grounded wrap without downloading a runtime.
//   • Bare invocation on a box with NO display (devbox/SSH) = terminal mode: wrap the current
//     folder now, show the summary, offer the one-time auto-wrap hooks install. One command, then
//     zero — never a runtime download it can't use.
//   • Bare invocation with a display launches the real Electron widget watching the current folder
//     (the zero-install TRIAL door; the packaged installer is still the always-on product).
//     Electron is NOT a package dependency anymore: it resolves from the dev repo's devDependencies
//     when present, else installs once into ~/.wrap-it-up/electron-runtime (~150MB, announced, cached).
// Works the same from the dev repo (bin/ -> ../…) and the published package
// (node_modules/wrap-it-up/bin/ -> ../…) — identical relative geometry.
const { spawn, spawnSync } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");

const ENGINE = path.join(__dirname, "..", "out", "cli.js");
const ENGINE_CMDS = new Set(["wrap", "show", "resume", "feedback", "regenerate", "hook", "hooks"]);
if (ENGINE_CMDS.has(process.argv[2])) {
  // cli.js reads process.argv.slice(2) → exactly the subcommand + flags the user typed.
  require(ENGINE);
} else if (process.argv.length === 2 && isHeadless()) {
  // BARE invocation on a box that can't show the widget (a devbox over SSH): don't download a
  // 150MB runtime just to fail with "no display" — do the job right here in the terminal.
  headlessFrontDoor();
} else {
  launchWidget();
}

// Can this machine show the widget? Desktop Windows/macOS: yes. Linux with no X/Wayland display:
// no. An SSH session on a non-Windows box with no display: no. WRAPITUP_FORCE_HEADLESS=1 forces
// terminal mode anywhere (tests + users who just prefer it).
function isHeadless() {
  if (process.env.WRAPITUP_FORCE_HEADLESS === "1") return true;
  if (process.platform === "win32") return false;
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return false;
  if (process.platform === "linux") return true;
  return !!(process.env.SSH_TTY || process.env.SSH_CONNECTION); // e.g. SSH'd into a mac
}

// Terminal mode, one command total: wrap the current folder NOW, show the human summary, then —
// only on an interactive terminal, and only if the auto-wrap hooks aren't installed here yet —
// offer the one-time hooks install (the engine shows the exact settings JSON and asks; nothing is
// written without a yes). Scripts/CI (non-TTY) get the wrap and the JSON line, no questions.
function headlessFrontDoor() {
  const cwd = process.cwd();
  const r = spawnSync(process.execPath, [ENGINE, "wrap", "--cwd", cwd, "--json"], { encoding: "utf8" });
  let j = null;
  for (const line of String(r.stdout || "").trim().split("\n").reverse()) {
    try { j = JSON.parse(line); break; } catch { /* not the JSON line */ }
  }
  if (!j || !j.ok) {
    process.stderr.write("Wrap It Up: couldn't write a note here — nothing was saved. Details:\n" + String(r.stderr || "").slice(-400) + "\n");
    process.exit(1);
  }
  if (!process.stdout.isTTY) {
    // machine caller: emit the standard JSON line and stop — no prompts, ever.
    process.stdout.write(JSON.stringify(j) + "\n");
    return;
  }
  console.log("Wrapped up — your place is saved.");
  console.log("  " + j.title + "  [" + j.status + "]");
  if (j.nextMove) console.log("  Next move: " + j.nextMove);
  console.log("  Note: " + j.file);
  console.log("  When you're back: `npx wrap-it-up show` re-prints it.");
  if (j.warning) console.log("  (heads-up: " + j.warning + ")");

  // Already automatic here? Then we're done — this run was just a manual wrap.
  const settings = path.join(cwd, ".claude", "settings.json");
  let installed = false;
  // Both hook-command generations count as installed: legacy bare `wrap-it-up hook session-*`
  // and the 0.0.19+ resolved `node "<…cli.js>" hook session-*` (the armed-net form).
  try { installed = /\bhook session-(end|start)\b/.test(fs.readFileSync(settings, "utf8")); } catch { /* not installed */ }
  if (installed || !process.stdin.isTTY) return;

  console.log("\nWant this automatic? End a Claude Code session in this folder and a wrap saves itself;");
  console.log("new sessions start already knowing where you left off.");
  console.log("(Two hooks in .claude/settings.json — you'll see the exact change and confirm first; undo anytime with one command.)");
  // Hand the terminal to the engine's own consent flow: it prints the exact JSON and asks y/N.
  const h = spawnSync(process.execPath, [ENGINE, "hooks", "install", "--cwd", cwd], { stdio: "inherit" });
  if (h.status === 0) console.log("(Undo anytime: `wrap-it-up hooks uninstall`.)");
}

// The exact Electron version to run: staged packages carry it as pkg.wrapItUp.electron; the dev
// repo carries it in devDependencies. Never a range — a pinned runtime is the tested runtime.
function electronPin() {
  try {
    const pkg = require(path.join(__dirname, "..", "package.json"));
    const raw = (pkg.wrapItUp && pkg.wrapItUp.electron) || (pkg.devDependencies && pkg.devDependencies.electron) || (pkg.dependencies && pkg.dependencies.electron) || "";
    const pin = String(raw).replace(/^\D*/, "");
    if (/^\d+\.\d+\.\d+/.test(pin)) return pin;
  } catch { /* fall through */ }
  return "42.4.1";
}

// Resolve the Electron binary path, in order: explicit override (tests/CI) → an adjacent install
// (dev repo devDependencies) → the shared per-user runtime, installing it there on first use.
function resolveElectron() {
  const override = process.env.WRAPITUP_ELECTRON;
  if (override && fs.existsSync(override)) return override;

  try {
    const p = require("electron"); // under plain node this resolves to the binary path (a string)
    if (typeof p === "string") return p;
  } catch { /* not installed adjacent — use the shared runtime */ }

  const runtime = path.join(os.homedir(), ".wrap-it-up", "electron-runtime");
  const req = () => {
    const p = require(path.join(runtime, "node_modules", "electron"));
    return typeof p === "string" ? p : null;
  };
  try { return req(); } catch { /* not there yet — install below */ }

  const pin = electronPin();
  console.error(`Wrap It Up: first run — downloading the widget's Electron runtime (~150MB download, ~300MB on disk once unpacked; one time, cached in ${runtime}).`);
  console.error("Don't want the download? Ctrl-C — `npx wrap-it-up wrap` writes your note with no download.");
  fs.mkdirSync(runtime, { recursive: true });
  // npm is a .cmd shim on Windows → run through a shell; single command string avoids DEP0190.
  // The only interpolations are our own runtime path and the sanitized pin.
  const r = spawnSync(`npm install --prefix "${runtime}" --no-audit --no-fund electron@${pin}`, {
    shell: true,
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (r.status !== 0) throw new Error("npm install of the Electron runtime failed (set ELECTRON_MIRROR if you're behind a proxy, then retry)");
  return req();
}

function launchWidget() {
  let electronPath = null;
  try {
    electronPath = resolveElectron();
  } catch (e) {
    console.error(
      "Wrap It Up: the Electron runtime is unavailable.\n" +
        "Retry `npx wrap-it-up@latest`, or set ELECTRON_MIRROR if you're behind a proxy.\n" +
        "(Headless commands still work without it: `npx wrap-it-up wrap`.)\n" +
        String((e && e.message) || e)
    );
    process.exit(1);
  }
  if (typeof electronPath !== "string" || !electronPath) {
    console.error("Wrap It Up: could not resolve the Electron binary.");
    process.exit(1);
  }

  const main = path.join(__dirname, "..", "widget-lookfeel", "desktop-widget", "main.js");
  // Inject `--project <cwd>` FIRST (the terminal's folder = the project to watch), then forward any
  // user/test args (--smoke=…, --user-data-dir=…, --hidden). The widget's seedProjectFromArgv reads it.
  const args = [main, "--project", process.cwd(), ...process.argv.slice(2)];

  const child = spawn(electronPath, args, { stdio: "inherit", windowsHide: false });
  child.on("close", (code) => process.exit(code == null ? 0 : code)); // surface smoke/single-instance exit codes
  child.on("error", (err) => {
    console.error("Wrap It Up: failed to launch Electron:", err && err.message);
    process.exit(1);
  });
}
