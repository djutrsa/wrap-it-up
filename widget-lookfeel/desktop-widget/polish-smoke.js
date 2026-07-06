#!/usr/bin/env node
"use strict";
// Headless gate for the detached-polish choreography — proves the "wrapped ✓ — polishing…" loop
// without a model, a wrap, or a click:  node widget-lookfeel/desktop-widget/polish-smoke.js
// (npm run smoke:polish). Drives main.js --smoke=polishwatch (the REAL renderer + REAL watcher):
//   --flip=complete → ring up after the ✓ pop, note flips on disk, ring→one glow pulse→rest
//   --flip=failed   → ring up, note flips to failed, ring off + honest tooltip, a widget.log memo,
//                     and lastWrapFail UNTOUCHED (the tray ⚠ line is reserved for real wrap failures).
// WRAPITUP_NO_LLM=1 keeps the hydrate self-heal spawn inert — the run is spawn-free.
const { spawn, execSync } = require("child_process");
const path = require("path");
const os = require("os");
const fs = require("fs");

const REPO = path.join(__dirname, "..", "..");
const MAIN = path.join(__dirname, "main.js");
const electron = require("electron"); // string: the dev repo's binary (driver runs under plain node)

const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), "wiu-polish-" + tag + "-"));
function lastJson(s) { const L = String(s).trim().split("\n").filter(Boolean); for (let i = L.length - 1; i >= 0; i--) { try { return JSON.parse(L[i]); } catch { /* keep looking */ } } return null; }
function collect(child, ms) { return new Promise((res) => { let out = "", err = ""; child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (err += d)); const t = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } res({ timedOut: true, out, err, code: null }); }, ms); child.on("close", (c) => { clearTimeout(t); res({ timedOut: false, out, err, code: c }); }); }); }

(async () => {
  let fail = 0;
  const trash = [];
  const ck = (l, c, x) => { console.log((c ? "  PASS  " : "  FAIL  ") + l + (!c && x ? "  " + x : "")); if (!c) fail++; };

  // Build the engine fresh — out/ is gitignored, never assume it's current.
  execSync("npm run build", { cwd: REPO, stdio: "ignore" });

  // The project: one pending note on disk — exactly what a --detach wrap leaves behind.
  const PROJ = tmp("proj"); trash.push(PROJ);
  const wrapsDir = path.join(PROJ, ".wrap-it-up", "wrapups");
  fs.mkdirSync(wrapsDir, { recursive: true });
  const NOTE = path.join(wrapsDir, "2026-01-01T00-00-00-000Z.md");
  const seedPending = () => fs.writeFileSync(NOTE, [
    "---", "schemaVersion: 1", "source: wrap-it-up-recorder", "status: Unknown",
    "enrichment: pending", "branch: main", "span: 2026-01-01 00:00 -> 2026-01-01 00:05", "---",
    "", "# Seeded pending note (polish smoke)", "", "## Summary", "Local capture awaiting polish.", "",
  ].join("\n"), "utf8");

  const UD = tmp("ud"); trash.push(UD);
  const cfgPath = path.join(UD, "wrapitup-widget.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ folder: PROJ }));
  const widgetLog = () => { try { return fs.readFileSync(path.join(PROJ, ".wrap-it-up", "widget.log"), "utf8"); } catch { return ""; } };

  const run = (flip) => collect(spawn(electron, [MAIN, "--smoke=polishwatch", "--flip=" + flip, "--user-data-dir=" + UD], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, WRAPITUP_NO_LLM: "1" },
  }), 90000);

  // 1) the happy path: ring while pending, glow when the polish lands, tooltip stays clean
  {
    seedPending();
    const { out, err } = await run("complete");
    const j = lastJson(out);
    ck("complete: ring → glow → rest (real renderer, real watcher)", !!(j && j.ok), (j ? JSON.stringify(j) : "no JSON") + "  " + err.slice(0, 200));
    ck("complete: watcher released", !!(j && j.watcherStopped), j && JSON.stringify(j));
  }

  // 2) the honest-failure path: ring off, calm tooltip, a memo — and NO tray ⚠ state
  {
    seedPending();
    const before = widgetLog();
    const { out, err } = await run("failed");
    const j = lastJson(out);
    ck("failed: ring → honest tooltip (plain capture stands)", !!(j && j.ok), (j ? JSON.stringify(j) : "no JSON") + "  " + err.slice(0, 200));
    const appended = widgetLog().slice(before.length);
    ck("failed: widget.log carries the memo", /polish didn't finish/.test(appended), appended.slice(0, 200));
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")); } catch { /* unreadable = fail below */ }
    ck("failed: lastWrapFail untouched (tray ⚠ reserved for real wrap failures)", !cfg.lastWrapFail, JSON.stringify(cfg.lastWrapFail || null));
  }

  for (const d of trash) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } }
  console.log(fail ? `polish smoke: ${fail} FAILED` : "polish smoke: all passed");
  process.exit(fail ? 1 : 0);
})();
