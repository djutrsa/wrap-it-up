// Assertion test for the hook/steering installer (src/hooks.ts). Everything on temp dirs; no
// network, no real settings touched. Locks the trust-critical properties: idempotent install,
// surgical uninstall (user's own settings untouched), byte-clean restore when we created the file,
// refusal to edit unparseable JSON, and the Kiro steering lifecycle. Run via `npm test`.

import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  planClaudeHooksInstall, planClaudeHooksUninstall, planClaudeHooksReverify, applyEdit,
  claudeSettingsPath, SESSION_END_CMD, SESSION_START_CMD,
  kiroSteeringPath, kiroSteeringContent, writeKiroSteering, hasKiroSteering, removeKiroSteering,
} from "./hooks";

let failures = 0;
function check(name: string, fn: () => void) {
  try { fn(); console.log("  ok   " + name); }
  catch (e: any) { failures++; console.log("  FAIL " + name + "\n       " + (e && e.message)); }
}
const tmpProj = () => fs.mkdtempSync(path.join(os.tmpdir(), "wiu-hooks-test-"));

console.log("hooks installer test:");

// ---- fresh project: install → idempotent re-install → byte-clean uninstall ----
{
  const proj = tmpProj();
  try {
    const edit = planClaudeHooksInstall(proj);
    check("fresh install creates .claude/settings.json with both hooks", () => {
      assert.strictEqual(edit.before, null);
      assert.strictEqual(edit.changed, true);
      applyEdit(edit);
      const obj = JSON.parse(fs.readFileSync(claudeSettingsPath(proj), "utf8"));
      assert.strictEqual(obj.hooks.SessionEnd[0].hooks[0].command, SESSION_END_CMD);
      assert.strictEqual(obj.hooks.SessionStart[0].matcher, "startup");
      assert.strictEqual(obj.hooks.SessionStart[0].hooks[0].command, SESSION_START_CMD);
    });
    check("installed commands are ABSOLUTE and point at a cli.js that exists (armed net)", () => {
      for (const cmd of [SESSION_END_CMD, SESSION_START_CMD]) {
        const m = cmd.match(/^node "(.+)" hook session-(end|start)$/);
        assert.ok(m, `not the resolved form: ${cmd}`);
        assert.ok(path.isAbsolute(m![1]), `not absolute: ${m![1]}`);
        assert.ok(fs.existsSync(m![1]), `dead target: ${m![1]}`);
      }
    });
    check("re-install is a no-op (idempotent)", () => {
      const again = planClaudeHooksInstall(proj);
      assert.strictEqual(again.changed, false);
    });
    check("uninstall deletes the file we created (byte-clean tree)", () => {
      const un = planClaudeHooksUninstall(proj);
      assert.strictEqual(un.after, null);
      applyEdit(un);
      assert.strictEqual(fs.existsSync(claudeSettingsPath(proj)), false);
      assert.strictEqual(fs.existsSync(path.dirname(claudeSettingsPath(proj))), false); // .claude/ pruned too
    });
    check("uninstall with nothing installed is a no-op", () => {
      assert.strictEqual(planClaudeHooksUninstall(proj).changed, false);
    });
  } finally { fs.rmSync(proj, { recursive: true, force: true }); }
}

// ---- pre-existing settings: the user's own content must survive install→uninstall ----
{
  const proj = tmpProj();
  try {
    const file = claudeSettingsPath(proj);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const userSettings = {
      permissions: { allow: ["Bash(npm test)"] },
      hooks: { SessionEnd: [{ hooks: [{ type: "command", command: "their-own-tool --flag" }] }] },
    };
    fs.writeFileSync(file, JSON.stringify(userSettings, null, 4) + "\n", "utf8"); // note: THEIR formatting
    const edit = planClaudeHooksInstall(proj);
    applyEdit(edit);
    check("install appends ours next to a foreign SessionEnd hook", () => {
      const obj = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.strictEqual(obj.hooks.SessionEnd.length, 2);
      assert.strictEqual(obj.hooks.SessionEnd[0].hooks[0].command, "their-own-tool --flag");
    });
    check("uninstall removes exactly ours; user's settings object survives intact", () => {
      const un = planClaudeHooksUninstall(proj);
      applyEdit(un);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, "utf8")), userSettings);
    });
  } finally { fs.rmSync(proj, { recursive: true, force: true }); }
}

// ---- never guess-edit a broken settings file ----
{
  const proj = tmpProj();
  try {
    const file = claudeSettingsPath(proj);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json", "utf8");
    check("install refuses to touch unparseable settings", () => {
      assert.throws(() => planClaudeHooksInstall(proj), /not valid JSON/);
      assert.strictEqual(fs.readFileSync(file, "utf8"), "{ not json"); // untouched
    });
  } finally { fs.rmSync(proj, { recursive: true, force: true }); }
}

// ---- Kiro steering lifecycle ----
{
  const proj = tmpProj();
  try {
    check("placeholder content explains itself before the first wrap", () => {
      assert.ok(kiroSteeringContent(null).includes("No wrap yet"));
    });
    check("write → exists, carries the hand-off body + the maintained-by marker", () => {
      writeKiroSteering(proj, "Title: fix login\nStatus: Working");
      assert.strictEqual(hasKiroSteering(proj), true);
      const text = fs.readFileSync(kiroSteeringPath(proj), "utf8");
      assert.ok(text.includes("Status: Working"));
      assert.ok(text.includes("Maintained by Wrap It Up"));
      assert.ok(!text.startsWith("---"), "steering must stay frontmatter-less (always-included on both Kiro surfaces)");
    });
    check("remove → gone, empty .kiro tree pruned", () => {
      assert.strictEqual(removeKiroSteering(proj), true);
      assert.strictEqual(hasKiroSteering(proj), false);
      assert.strictEqual(fs.existsSync(path.join(proj, ".kiro")), false);
    });
  } finally { fs.rmSync(proj, { recursive: true, force: true }); }
}

// ---- armed net: legacy (pre-0.0.19) bare commands are still OURS for install/uninstall ----
{
  const proj = tmpProj();
  try {
    const file = claudeSettingsPath(proj);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const legacy = {
      hooks: {
        SessionEnd: [{ hooks: [{ type: "command", command: "wrap-it-up hook session-end" }] }],
        SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "wrap-it-up hook session-start" }] }],
      },
    };
    fs.writeFileSync(file, JSON.stringify(legacy, null, 2) + "\n", "utf8");
    check("install over a legacy install is a no-op (no double hooks)", () => {
      assert.strictEqual(planClaudeHooksInstall(proj).changed, false);
    });
    check("uninstall removes legacy bare commands too", () => {
      const un = planClaudeHooksUninstall(proj);
      assert.strictEqual(un.changed, true);
      assert.strictEqual(un.after, null); // nothing of the user's left → byte-clean delete
    });
  } finally { fs.rmSync(proj, { recursive: true, force: true }); }
}

// ---- armed net: re-verify re-points verifiably-dead commands, leaves live/foreign ones alone ----
{
  const proj = tmpProj();
  try {
    const file = claudeSettingsPath(proj);
    check("reverify with no settings file is a no-op", () => {
      assert.strictEqual(planClaudeHooksReverify(proj).changed, false);
    });
    check("reverify leaves a live fresh install untouched", () => {
      applyEdit(planClaudeHooksInstall(proj));
      assert.strictEqual(planClaudeHooksReverify(proj).changed, false);
    });
    check("reverify re-points a resolved command whose cli.js is gone", () => {
      const deadPath = path.join(proj, "no-such-dir", "cli.js");
      const obj = {
        hooks: {
          SessionEnd: [{ hooks: [{ type: "command", command: `node "${deadPath}" hook session-end` }] }],
          SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: `node "${deadPath}" hook session-start` }] }],
        },
      };
      fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n", "utf8");
      const edit = planClaudeHooksReverify(proj);
      assert.strictEqual(edit.changed, true);
      applyEdit(edit);
      const after = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.strictEqual(after.hooks.SessionEnd[0].hooks[0].command, SESSION_END_CMD);
      assert.strictEqual(after.hooks.SessionStart[0].hooks[0].command, SESSION_START_CMD);
      assert.strictEqual(after.hooks.SessionStart[0].matcher, "startup"); // group shape untouched
    });
    check("reverify re-points a legacy bare command when wrap-it-up is NOT on PATH", () => {
      const obj = { hooks: { SessionEnd: [{ hooks: [{ type: "command", command: "wrap-it-up hook session-end" }] }] } };
      fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n", "utf8");
      const oldPath = process.env.PATH;
      process.env.PATH = ""; // nothing on PATH ⇒ the bare name is verifiably dead
      try {
        const edit = planClaudeHooksReverify(proj);
        assert.strictEqual(edit.changed, true);
        applyEdit(edit);
        assert.strictEqual(JSON.parse(fs.readFileSync(file, "utf8")).hooks.SessionEnd[0].hooks[0].command, SESSION_END_CMD);
      } finally { process.env.PATH = oldPath; }
    });
    check("reverify leaves a legacy bare command alone while wrap-it-up IS on PATH", () => {
      const obj = { hooks: { SessionEnd: [{ hooks: [{ type: "command", command: "wrap-it-up hook session-end" }] }] } };
      fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n", "utf8");
      const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "wiu-fake-bin-"));
      const oldPath = process.env.PATH;
      try {
        fs.writeFileSync(path.join(binDir, "wrap-it-up"), "", "utf8"); // POSIX lookup
        fs.writeFileSync(path.join(binDir, "wrap-it-up.cmd"), "", "utf8"); // Windows lookup
        process.env.PATH = binDir;
        assert.strictEqual(planClaudeHooksReverify(proj).changed, false);
      } finally {
        process.env.PATH = oldPath;
        fs.rmSync(binDir, { recursive: true, force: true });
      }
    });
    check("reverify never touches a foreign hook, even a dead-looking one", () => {
      const obj = { hooks: { SessionEnd: [{ hooks: [{ type: "command", command: "their-tool hook session-end" }] }] } };
      fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n", "utf8");
      assert.strictEqual(planClaudeHooksReverify(proj).changed, false);
    });
  } finally { fs.rmSync(proj, { recursive: true, force: true }); }
}

if (failures) { console.log(`hooks installer test: ${failures} FAILED`); process.exit(1); }
console.log("hooks installer test: all passed");
