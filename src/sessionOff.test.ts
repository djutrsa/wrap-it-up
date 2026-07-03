// Headless test for `wrap --session-off` — the engine half of the persisted "Always git only"
// choice (deep-dive ⑤, "remembered answer"). Locks four properties:
//   1. --session-off wraps git-only AND puts the honest mark in the note's HEADER (above the
//      pick-up section), not just the footer;
//   2. a plain `--source git` (the "Git only this time" decline) carries NO mark — a one-time
//      decline must not brand the note as a persisted posture;
//   3. --session-off beats a conflicting --source (a widget bug passing both can never leak a
//      session read);
//   4. the ctx sidecar keeps the flag, so a later regenerate re-renders the same honest line.
// Run via `npm test`.

import * as assert from "assert";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const CLI = path.join(__dirname, "cli.js");
const MARK = "**Session reading off — git evidence only.**";

let failures = 0;
function check(name: string, fn: () => void) {
  try { fn(); console.log("  ok   " + name); }
  catch (e: any) { failures++; console.log("  FAIL " + name + "\n       " + (e && e.message)); }
}

// Isolated home (no real transcripts can leak into --source auto) + a bare project folder.
function world(tag: string): { home: string; proj: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `wiu-so-${tag}-home-`));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), `wiu-so-${tag}-proj-`));
  fs.writeFileSync(path.join(proj, "a.txt"), "hello\n", "utf8");
  return { home, proj };
}

function runWrap(home: string, proj: string, extra: string[]) {
  return spawnSync(process.execPath, [CLI, "wrap", "--cwd", proj, "--json", ...extra], {
    env: { ...process.env, USERPROFILE: home, HOME: home, WRAPITUP_NO_LLM: "1" },
    encoding: "utf8",
    timeout: 60_000,
  });
}
function lastJson(s: string): any {
  const L = String(s).trim().split("\n").filter(Boolean);
  for (let i = L.length - 1; i >= 0; i--) { try { return JSON.parse(L[i]); } catch { /* keep looking */ } }
  return null;
}

console.log("session-off wrap test:");

// ---- 1 + 4: --session-off → git-only, mark in the HEADER, flag persisted in the sidecar ----
{
  const { home, proj } = world("on");
  try {
    const r = runWrap(home, proj, ["--session-off"]);
    const j = lastJson(r.stdout);
    check("--session-off wraps ok and git-only", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(j && j.ok, "no ok JSON: " + r.stdout.slice(-300));
      assert.strictEqual(j.source, "git");
    });
    check("the honest mark sits in the header, above the pick-up section", () => {
      const at = j.markdown.indexOf(MARK);
      assert.ok(at >= 0, "mark missing from the note");
      assert.ok(at < j.markdown.indexOf("## ▶ Here is where to pick up"), "mark rendered below the pick-up section");
    });
    check("the ctx sidecar keeps the flag (regenerate re-renders the same line)", () => {
      const ctx = JSON.parse(fs.readFileSync(String(j.file).replace(/\.md$/i, ".ctx.json"), "utf8"));
      assert.strictEqual(ctx.sessionReadingOff, true);
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 2: a one-time `--source git` decline carries NO mark ----
{
  const { home, proj } = world("once");
  try {
    const r = runWrap(home, proj, ["--source", "git"]);
    const j = lastJson(r.stdout);
    check("plain --source git stays unmarked (this-time decline is not a posture)", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(j && j.ok, "no ok JSON: " + r.stdout.slice(-300));
      assert.strictEqual(j.source, "git");
      assert.ok(!/Session reading off/.test(j.markdown), "one-time git wrap got the persisted mark");
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

// ---- 3: --session-off wins over a conflicting --source ----
{
  const { home, proj } = world("beats");
  try {
    const r = runWrap(home, proj, ["--source", "auto", "--session-off"]);
    const j = lastJson(r.stdout);
    check("--session-off forces git even when --source says auto", () => {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(j && j.ok, "no ok JSON: " + r.stdout.slice(-300));
      assert.strictEqual(j.source, "git");
      assert.ok(j.markdown.includes(MARK), "mark missing when the flag had to override --source");
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
}

if (failures) { console.log(`session-off wrap test: ${failures} FAILED`); process.exit(1); }
console.log("session-off wrap test: all passed");
