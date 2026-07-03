#!/usr/bin/env node
"use strict";
// Headless gate for the `npx wrap-it-up` distribution — proves every npx base WITHOUT publishing to
// npm or pushing to public main. Run before any publish:
//   node widget-lookfeel/desktop-widget/npx-smoke.js     (or: npm run npx:smoke)
// Covers: staged-publish builds a CLEAN package · the privacy allowlist holds (no src/, private dirs,
// .map/.ts/.test) · the tarball installs WITHOUT Electron (headless devboxes must not pay the
// ~150MB runtime; the bin lazy-installs it for the widget only) · engine subcommands route through
// the bin under plain node · the bin shim + launcher boot the widget (via the WRAPITUP_ELECTRON
// override, so the smoke reuses the dev repo's runtime instead of downloading) · `--project` seeds
// the cwd (and the guard: nothing is written without it) · the app identity is unified to
// 'wrap-it-up' · the SHIPPED engine produces a real wrap. The dummy-key enrichment path is NOT
// covered here (it needs live network + is engine-level, not npx) — e2e-headless.js covers it.
const { spawnSync, spawn, execSync } = require("child_process");
const path = require("path");
const os = require("os");
const fs = require("fs");

const REPO = path.join(__dirname, "..", "..");
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), "wiu-npx-" + tag + "-"));
function lastJson(s) { const L = String(s).trim().split("\n").filter(Boolean); for (let i = L.length - 1; i >= 0; i--) { try { return JSON.parse(L[i]); } catch {} } return null; }
function collect(child, ms) { return new Promise((res) => { let out = "", err = ""; child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (err += d)); const t = setTimeout(() => { try { child.kill(); } catch {} res({ timedOut: true, out, err, code: null }); }, ms); child.on("close", (c) => { clearTimeout(t); res({ timedOut: false, out, err, code: c }); }); }); }

(async () => {
  let fail = 0;
  const trash = [];
  const ck = (l, c, x) => { console.log((c ? "  PASS  " : "  FAIL  ") + l + (!c && x ? "  " + x : "")); if (!c) fail++; };

  // 1) stage (builds engine fresh + assembles the clean package) → 2) pack
  const STAGE = String(spawnSync("node", [path.join(REPO, "scripts", "stage-npm.js")], { encoding: "utf8", cwd: REPO }).stdout).trim().split("\n").filter(Boolean).pop();
  trash.push(STAGE);
  const packed = spawnSync("npm", ["pack", "--json"], { encoding: "utf8", cwd: STAGE, shell: true });
  let files = [], tarball = null;
  try { const j = JSON.parse(packed.stdout); files = (j[0].files || []).map((f) => f.path); tarball = path.join(STAGE, j[0].filename); } catch {}
  ck("stage + pack: clean tarball built", !!(STAGE && tarball && fs.existsSync(tarball) && files.length), JSON.stringify({ STAGE, n: files.length }));

  // 3) privacy gate — positive allowlist + explicit deny
  const DENY = /(^|\/)(src|writing|backtest|oracle|northstar|supabase|brag-output|\.wrap-it-up)\//i;
  const DENYEXT = /\.(ts|map|vsix)$|\.test\.js$|(^|\/)tsconfig\.json$|(^|\/)electron-builder\.yml$|node_modules\//i;
  const leaked = files.filter((f) => DENY.test(f) || DENYEXT.test(f));
  ck("privacy: no source/private/map files in tarball", leaked.length === 0, "leaked: " + leaked.join(", "));

  // 3b) the staged manifest ships NO runtime deps (headless must be Electron-free) + carries the pin
  { const m = JSON.parse(fs.readFileSync(path.join(STAGE, "package.json"), "utf8"));
    ck("manifest: no dependencies; electron pin under wrapItUp", !m.dependencies && !!(m.wrapItUp && /^\d+\.\d+\.\d+/.test(String(m.wrapItUp.electron))), JSON.stringify({ deps: m.dependencies, wrapItUp: m.wrapItUp })); }

  // 4) install the tarball into a throwaway project — with no deps this is small and fast
  const PROJ = tmp("inst"); trash.push(PROJ);
  fs.writeFileSync(path.join(PROJ, "package.json"), JSON.stringify({ name: "wiu-npx-test", version: "1.0.0", private: true }));
  const t0 = Date.now();
  const inst = spawnSync("npm", ["install", tarball, "--no-audit", "--no-fund"], { encoding: "utf8", cwd: PROJ, shell: true, timeout: 480000 });
  const installMs = Date.now() - t0;
  const wiuRoot = path.join(PROJ, "node_modules", "wrap-it-up");
  const engine = path.join(wiuRoot, "out", "cli.js");
  const installedBin = path.join(wiuRoot, "bin", "wrap-it-up.js");
  const installedMain = path.join(wiuRoot, "widget-lookfeel", "desktop-widget", "main.js");
  const binShim = path.join(PROJ, "node_modules", ".bin", "wrap-it-up" + (process.platform === "win32" ? ".cmd" : ""));
  ck("install: package + engine + bin shim present", inst.status === 0 && fs.existsSync(engine) && fs.existsSync(binShim), JSON.stringify({ status: inst.status, err: String(inst.stderr).slice(-280) }));
  const noElectron = () => !fs.existsSync(path.join(PROJ, "node_modules", "electron"));
  ck(`install: NO electron pulled (headless stays light; took ${installMs}ms)`, noElectron(), "electron dir exists in test project");

  // The widget checks reuse the DEV REPO's electron via the bin's WRAPITUP_ELECTRON override — the
  // smoke must never exercise the ~150MB lazy download. Headless checks run WITHOUT the override.
  const devElectron = require("electron"); // string: the dev repo's binary path
  const run = (file, args, ms, extra) => collect(spawn("node", [file, ...args, "--user-data-dir=" + tmp("ud")], { cwd: PROJ, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRAPITUP_ELECTRON: devElectron }, ...extra }), ms);

  // 5) launcher boots the widget (tray decodes, clean exit) — proves engine-path geometry + assets
  { const { out, code, err } = await run(installedBin, ["--smoke=boot"], 60000); const j = lastJson(out); ck("launcher: boot ok + tray + exit 0", !!(j && j.ok && j.check === "boot" && j.tray) && code === 0, JSON.stringify({ code, j, err: String(err).slice(-160) })); }

  // 6) menu builds headlessly (+ carries the auto-wrap checkbox for the seeded local project)
  { const { out } = await run(installedBin, ["--smoke=menudump"], 60000); const j = lastJson(out);
    ck("launcher: menu builds (items present)", !!(j && j.ok && j.check === "menudump" && Array.isArray(j.items) && j.items.length > 3), JSON.stringify({ n: j && j.items && j.items.length }));
    const aw = j && Array.isArray(j.items) ? j.items.find((i) => /^Auto-wrap on session end/.test(String(i.label || ""))) : null;
    ck("menu: auto-wrap checkbox present + unchecked on a fresh project", !!(aw && aw.type === "checkbox" && aw.checked === false), JSON.stringify({ aw })); }

  // 6b) the checkbox's real path (dialog skipped; the smoke is the consent): widget → engine
  // `hooks install/uninstall --yes` → state verified from the settings file on disk. Install must
  // pass the engine's armed-net dry-run; uninstall must restore the project byte-clean.
  { const { out } = await run(installedBin, ["--smoke=hookstoggle"], 120000); const j = lastJson(out); ck("hooks toggle: install arms + uninstall restores (via widget)", !!(j && j.ok && j.check === "hookstoggle" && j.on && !j.off), JSON.stringify({ j })); }

  // 7) --project seeds the cwd as the watched folder + identity unified to 'wrap-it-up'
  { const { out } = await run(installedBin, ["--smoke=udpath"], 60000); const j = lastJson(out); ck("launcher: --project seeds cwd + name 'wrap-it-up'", !!(j && j.ok && j.folder && path.resolve(j.folder) === path.resolve(PROJ) && j.name === "wrap-it-up"), JSON.stringify({ j })); }

  // 8) guard: running main.js WITHOUT --project (the installed-app case) writes no folder
  { const { out } = await collect(spawn(devElectron, [installedMain, "--smoke=udpath", "--user-data-dir=" + tmp("ud")], { cwd: os.tmpdir(), stdio: ["ignore", "pipe", "pipe"] }), 60000); const j = lastJson(out); ck("guard: no --project ⇒ no folder written", !!(j && j.ok && !j.folder), JSON.stringify({ j })); }

  // 9) the npm-generated bin shim (.cmd on Windows) launches
  { const r = await collect(spawn(binShim, ["--smoke=boot", "--user-data-dir=" + tmp("ud")], { cwd: PROJ, stdio: ["ignore", "pipe", "pipe"], shell: true }), 60000); const j = lastJson(r.out); ck("npm bin shim launches", !!(j && j.ok && j.check === "boot"), JSON.stringify({ code: r.code, j, err: String(r.err).slice(-160) })); }

  // 10) the SHIPPED engine produces a real wrap (deterministic, no network)
  { const G = tmp("git"); trash.push(G); try { execSync("git init -q", { cwd: G, stdio: "ignore" }); execSync('git config user.email t@t.t', { cwd: G, stdio: "ignore" }); execSync('git config user.name t', { cwd: G, stdio: "ignore" }); fs.writeFileSync(path.join(G, "a.txt"), "v1\n"); execSync("git add -A", { cwd: G, stdio: "ignore" }); execSync('git commit -qm init', { cwd: G, stdio: "ignore" }); fs.writeFileSync(path.join(G, "a.txt"), "v2 changed\n"); } catch {}
    const w = spawnSync("node", [engine, "wrap", "--cwd", G, "--source", "git"], { encoding: "utf8", env: { ...process.env, WRAPITUP_NO_LLM: "1", ELECTRON_RUN_AS_NODE: "1" }, timeout: 60000 });
    const j = lastJson(w.stdout); ck("shipped engine: wrote a wrap note", !!(j && j.ok && j.file && fs.existsSync(j.file)), JSON.stringify({ status: w.status, j, err: String(w.stderr).slice(-160) }));

    // 11) the HEADLESS remote path: engine subcommands route through the installed bin under plain
    // node, with NO electron installed and NO override — proves `npx wrap-it-up wrap` on a devbox.
    const h = spawnSync("node", [installedBin, "wrap", "--cwd", G, "--source", "git", "--json"], { encoding: "utf8", cwd: PROJ, env: { ...process.env, WRAPITUP_NO_LLM: "1" }, timeout: 60000 });
    const hj = lastJson(h.stdout);
    ck("headless: bin routes `wrap --json` without electron", !!(hj && hj.ok && hj.wrap && hj.markdown && fs.existsSync(hj.file)) && noElectron(), JSON.stringify({ status: h.status, ok: hj && hj.ok, err: String(h.stderr).slice(-160) }));
    const s = spawnSync("node", [installedBin, "show", "--cwd", G], { encoding: "utf8", cwd: PROJ, timeout: 60000 });
    ck("headless: `show` prints the latest note", s.status === 0 && /## ▶ Here is where to pick up/.test(String(s.stdout)), JSON.stringify({ status: s.status }));

    // 12) context-aware BARE invocation: on a headless box (forced here) it must go terminal-mode —
    // wrap the cwd and emit the JSON line (non-TTY ⇒ no prompts, no hang) — and still no electron.
    const b = spawnSync("node", [installedBin], { encoding: "utf8", cwd: G, env: { ...process.env, WRAPITUP_FORCE_HEADLESS: "1", WRAPITUP_NO_LLM: "1" }, timeout: 60000 });
    const bj = lastJson(b.stdout);
    ck("headless: bare run = terminal mode (wraps cwd, no widget, no electron)", b.status === 0 && !!(bj && bj.ok && bj.file && fs.existsSync(bj.file)) && noElectron(), JSON.stringify({ status: b.status, ok: bj && bj.ok, err: String(b.stderr).slice(-160) })); }

  for (const d of trash) try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  console.log(fail ? `\nNPX SMOKE: ${fail} check(s) FAILED` : "\nNPX SMOKE: all checks passed");
  process.exit(fail ? 1 : 0);
})();
