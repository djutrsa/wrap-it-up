#!/usr/bin/env node
"use strict";
// Headless gate for the REMOTE project path (Stage 2) — proves the widget's ssh wrap loop without a
// network, a devbox, or a click:  node widget-lookfeel/desktop-widget/remote-smoke.js  (npm run smoke:remote)
// Drives main.js --smoke=remotewrap (the same doWrapPress the button uses) against fake-ssh.js:
//   ok      → note fetched, persisted under the entry's LOCAL namespace, resume works on the copy
//   garbage → honest "couldn't reach … (no wrap came back)" (never a fabricated note)
//   down    → honest "couldn't reach …" on a refused connection
//   hang    → the timeout fires (honest failure, bounded wait), and a RETRY after failure succeeds
// Plus: the seeded config shows up in the menu (menudump) as the active (ssh) project, and the
// stored session-reading consent governs the ssh path (persisted "always git only" → the remote
// command carries --source git --session-off and the fetched note says so in its header).
const { spawnSync, spawn, execSync } = require("child_process");
const path = require("path");
const os = require("os");
const fs = require("fs");

const REPO = path.join(__dirname, "..", "..");
const MAIN = path.join(__dirname, "main.js");
const FAKE_SSH = path.join(__dirname, "fake-ssh.js");
const ENGINE = path.join(REPO, "out", "cli.js");
const electron = require("electron"); // string: the dev repo's binary (driver runs under plain node)

const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), "wiu-remote-" + tag + "-"));
function lastJson(s) { const L = String(s).trim().split("\n").filter(Boolean); for (let i = L.length - 1; i >= 0; i--) { try { return JSON.parse(L[i]); } catch { /* keep looking */ } } return null; }
function collect(child, ms) { return new Promise((res) => { let out = "", err = ""; child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (err += d)); const t = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } res({ timedOut: true, out, err, code: null }); }, ms); child.on("close", (c) => { clearTimeout(t); res({ timedOut: false, out, err, code: c }); }); }); }

(async () => {
  let fail = 0;
  const trash = [];
  const ck = (l, c, x) => { console.log((c ? "  PASS  " : "  FAIL  ") + l + (!c && x ? "  " + x : "")); if (!c) fail++; };

  // Build the engine fresh — out/ is gitignored, never assume it's current.
  execSync("npm run build", { cwd: REPO, stdio: "ignore" });

  // The "devbox project": a local git fixture the fake ssh wraps with the real engine.
  const FIXTURE = tmp("fixture"); trash.push(FIXTURE);
  execSync("git init -q", { cwd: FIXTURE, stdio: "ignore" });
  execSync("git config user.email t@t.t", { cwd: FIXTURE, stdio: "ignore" });
  execSync("git config user.name t", { cwd: FIXTURE, stdio: "ignore" });
  fs.writeFileSync(path.join(FIXTURE, "a.txt"), "v1\n");
  execSync("git add -A", { cwd: FIXTURE, stdio: "ignore" });
  execSync("git commit -qm init", { cwd: FIXTURE, stdio: "ignore" });
  fs.writeFileSync(path.join(FIXTURE, "a.txt"), "v2 changed\n");

  // One user-data dir, pre-seeded with an ACTIVE remote entry — exactly what "Add remote project…"
  // followed by the radio pick would have written.
  const UD = tmp("ud"); trash.push(UD);
  const ENTRY = { id: "r_test", host: "dev@fakebox", path: "/home/dev/proj", label: "fakebox" };
  fs.writeFileSync(path.join(UD, "wrapitup-widget.json"), JSON.stringify({ remoteProjects: [ENTRY], activeRemoteId: "r_test", sessionConsent: true }));
  const NS = path.join(UD, "remote", "r_test");
  const notesDir = () => { try { return fs.readdirSync(path.join(NS, ".wrap-it-up", "wrapups")).filter((f) => f.endsWith(".md")); } catch { return []; } };

  const run = (mode, extraEnv, ms) => collect(spawn(electron, [MAIN, "--smoke=remotewrap", "--user-data-dir=" + UD], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, FAKE_SSH_MODE: mode, WRAPITUP_SSH_BIN: FAKE_SSH, FAKE_SSH_FIXTURE: FIXTURE, WRAPITUP_NO_LLM: "1", ...(extraEnv || {}) },
  }), ms || 90000);

  // 1) a reachable box: the note comes back, lands in the LOCAL namespace, and reads like a wrap
  { const { out, err } = await run("ok");
    const j = lastJson(out);
    const saved = j && j.ok && j.file && fs.existsSync(j.file) && path.resolve(j.file).startsWith(path.resolve(NS));
    const md = saved ? fs.readFileSync(j.file, "utf8") : "";
    ck("remote wrap: fetched + persisted under the entry's local namespace", !!saved, JSON.stringify({ j, err: String(err).slice(-200) }));
    ck("remote wrap: the local copy is the real note (pick-up section present)", /## ▶ Here is where to pick up/.test(md));
    ck("remote wrap: result is labeled with the entry, not a path", !!(j && j.remote === "fakebox" && j.title));
    ck("consent on: no 'session reading off' mark on the note", !!md && !/Session reading off/.test(md)); }

  // 2) "Where was I?" on the remote entry = the LOCAL engine on the namespace copy
  { const r = spawnSync(process.execPath, [ENGINE, "resume", "--cwd", NS], { encoding: "utf8", timeout: 30000 });
    const j = lastJson(r.stdout);
    ck("where-was-i: resume works on the fetched copy (prompt ready)", !!(j && j.ok && j.wrapId && (j.nextPrompt || j.nextMove)), JSON.stringify({ j })); }

  // 3) a box that answers nonsense: honest failure, never a fabricated note
  { const before = notesDir().length;
    const { out } = await run("garbage");
    const j = lastJson(out);
    ck("garbage output: honest \"couldn't reach\" + no note written", !!(j && j.ok === false && /couldn't reach fakebox \(no wrap came back\)/.test(j.reason || "")) && notesDir().length === before, JSON.stringify({ j })); }

  const cfgNow = () => { try { return JSON.parse(fs.readFileSync(path.join(UD, "wrapitup-widget.json"), "utf8")); } catch { return {}; } };
  const wlog = () => { try { return fs.readFileSync(path.join(NS, ".wrap-it-up", "widget.log"), "utf8"); } catch { return ""; } };

  // 4) a refused connection: same honesty — and the wrap receipt's memo half records it
  { const { out } = await run("down");
    const j = lastJson(out);
    ck("host down: honest \"couldn't reach\"", !!(j && j.ok === false && /couldn't reach fakebox/.test(j.reason || "")), JSON.stringify({ j }));
    const f = cfgNow().lastWrapFail;
    ck("receipt memo: failure persisted to config + widget.log", !!(f && /couldn't reach fakebox/.test(f.reason || "") && f.label === "fakebox") && /wrap FAILED — couldn't reach fakebox/.test(wlog()), JSON.stringify({ f, logTail: wlog().slice(-160) }));
    const md = await collect(spawn(electron, [MAIN, "--smoke=menudump", "--user-data-dir=" + UD], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } }), 60000);
    const mj = lastJson(md.out);
    ck("receipt memo: ⚠ line shows in the menu while the failure stands", !!(mj && mj.ok && mj.items.some((i) => /Last wrap failed .*fakebox.*couldn't reach/.test(i.label))), JSON.stringify({ labels: mj && mj.items ? mj.items.map((i) => i.label).slice(0, 4) : null })); }

  // 5) a dead network: the timeout fires within its bound (no infinite spinner)…
  { const t0 = Date.now();
    const { out } = await run("hang", { WRAPITUP_SSH_TIMEOUT_MS: "3000" }, 60000);
    const j = lastJson(out);
    ck("network hang: timeout → honest \"timed out\" within bounds", !!(j && j.ok === false && /timed out/.test(j.reason || "")) && Date.now() - t0 < 45000, JSON.stringify({ j, ms: Date.now() - t0 })); }

  // 6) …and a retry after the failure succeeds (the brief's kill-the-network acceptance),
  //    which also clears the receipt's failure trace
  { const before = notesDir().length;
    const { out } = await run("ok");
    const j = lastJson(out);
    ck("retry after failure: succeeds and adds a fresh note", !!(j && j.ok) && notesDir().length === before + 1, JSON.stringify({ j }));
    ck("receipt memo: success clears the ⚠ trace + logs 'wrap ok'", !cfgNow().lastWrapFail && /wrap ok/.test(wlog()), JSON.stringify({ lastWrapFail: cfgNow().lastWrapFail, logTail: wlog().slice(-120) })); }

  // 7) the menu reflects the remote entry (active line + switch/remove items) — and after the
  //    recovery above, NO stale ⚠ line (a cleared failure must not linger in the menu)
  { const { out } = await collect(spawn(electron, [MAIN, "--smoke=menudump", "--user-data-dir=" + UD], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } }), 60000);
    const j = lastJson(out);
    const labels = j && j.items ? j.items.map((i) => i.label) : [];
    ck("menu: active remote shown + switch/remove present", j && j.ok && labels.includes("Wrapping: fakebox (ssh)") && labels.includes("Switch project") && labels.includes("Remove remote project"), JSON.stringify({ labels }));
    ck("menu: no stale ⚠ line after recovery", !labels.some((l) => /Last wrap failed/.test(l)), JSON.stringify({ labels }));
    const rd = j && j.items ? j.items.find((i) => i.label === "Read AI session when wrapping") : null;
    ck("menu: 'Read AI session' toggle present + reflects the seeded consent", !!(rd && rd.type === "checkbox" && rd.checked === true), JSON.stringify({ rd })); }

  // 8) the receipt's failure face in the renderer: inject ok:false → ✗ shown, dot armed, reason on
  //    tooltip — and the dot's resolved color follows the theme (3 distinct, opaque per-theme ambers)
  { const { out } = await collect(spawn(electron, [MAIN, "--smoke=failrender", "--user-data-dir=" + UD], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } }), 60000);
    const j = lastJson(out);
    ck("failrender: ✗ state + walk-away dot + tooltip reason", !!(j && j.ok && j.fail && j.dot && /test failure/.test(j.title || "")), JSON.stringify({ j }));
    const dc = (j && j.dotColors) || {};
    const vals = ["honey", "purple", "space-blue"].map((t) => dc[t]);
    ck("failrender: dot color is theme-relative (3 distinct opaque values)", vals.every((v) => v && !/rgba?\(0, 0, 0, 0\)/.test(v)) && new Set(vals).size === 3, JSON.stringify({ dotColors: dc })); }

  // 9) the zombie-card race stays dead: open → close → immediately reopen must leave exactly ONE
  //    live card window with the main-process reference still tracking it (the 2026-07-03 orphan
  //    race let an old card's late 'closed' event null the new card's reference — votes got
  //    swallowed while the renderer claimed "feedback logged").
  { const { out } = await collect(spawn(electron, [MAIN, "--smoke=cardstack", "--user-data-dir=" + UD], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } }), 60000);
    const j = lastJson(out);
    ck("cardstack: one live card + reference tracks it after rapid close/reopen", !!(j && j.ok && j.cardWindows === 1 && j.refAlive), JSON.stringify({ j })); }

  // 10) consent governs the WIRE: with the persisted "Always git only" choice, the remote command
  //    carries --source git --session-off (fake-ssh validates + forwards it), the wrap comes back
  //    git-sourced, and the fetched note says so in its HEADER — the ssh path can no longer bypass
  //    the stored answer.
  { const before = notesDir().length;
    fs.writeFileSync(path.join(UD, "wrapitup-widget.json"), JSON.stringify({ ...cfgNow(), sessionConsent: false }));
    const { out, err } = await run("ok");
    const j = lastJson(out);
    const files = notesDir().sort();
    const md = j && j.ok && files.length === before + 1 ? fs.readFileSync(path.join(NS, ".wrap-it-up", "wrapups", files[files.length - 1]), "utf8") : "";
    ck("consent off: remote wrap goes git-only over ssh", !!(j && j.ok && j.source === "git"), JSON.stringify({ j: j && { ok: j.ok, source: j.source, reason: j.reason }, err: String(err).slice(-200) }));
    ck("consent off: the note's header carries the honest mark", /\*\*Session reading off — git evidence only\.\*\*/.test(md), JSON.stringify({ mdHead: md.slice(0, 260) })); }

  for (const d of trash) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log(fail ? `\nREMOTE SMOKE: ${fail} check(s) FAILED` : "\nREMOTE SMOKE: all checks passed");
  process.exit(fail ? 1 : 0);
})();
