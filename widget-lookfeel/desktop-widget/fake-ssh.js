#!/usr/bin/env node
"use strict";
// Fake `ssh` for the remote-wrap smoke (remote-smoke.js). Receives EXACTLY the argv the widget
// would hand a real ssh — ['-o','BatchMode=yes', host, '--', remoteCmd] — validates it, then plays
// one of four remote-box personalities picked by FAKE_SSH_MODE:
//   ok      → runs the REAL local engine on FAKE_SSH_FIXTURE and forwards its --json line
//             (a healthy devbox with wrap-it-up installed)
//   garbage → prints non-JSON on exit 0 (a box where the command exists but emits nonsense)
//   down    → stderr + exit 255, like a refused connection
//   hang    → produces nothing until killed (a dead network; the widget's timeout must fire)
// Test-only: never shipped (the stage-npm allowlist doesn't include it).
const { spawnSync } = require("child_process");
const path = require("path");

const args = process.argv.slice(2);
const mode = process.env.FAKE_SSH_MODE || "ok";

// The contract the widget must uphold no matter the mode: BatchMode (never hang on a password
// prompt), a host, `--`, and one remote command string.
if (args[0] !== "-o" || args[1] !== "BatchMode=yes" || !args[2] || args[3] !== "--" || !args[4]) {
  process.stderr.write("fake-ssh: unexpected argv: " + JSON.stringify(args) + "\n");
  process.exit(64);
}
const remoteCmd = args[4];

if (mode === "down") {
  process.stderr.write("ssh: connect to host fakebox port 22: Connection refused\n");
  process.exit(255);
}
if (mode === "garbage") {
  process.stdout.write("Welcome to fakebox!\nwrap-it-up: command not found... just kidding, here is no JSON.\n");
  process.exit(0);
}
if (mode === "hang") {
  setInterval(() => {}, 1000); // stay alive until the widget's timeout kills us
} else {
  // ok: the remote command must be the engine wrap with the entry's (quoted) path and --json,
  // optionally carrying the widget's consent decision (' --source git[ --session-off]') — which
  // gets forwarded to the real engine so the smoke proves consent crosses the wire.
  if (!/^wrap-it-up wrap --cwd '.+' --json( --source git( --session-off)?)?$/.test(remoteCmd)) {
    process.stderr.write("fake-ssh: unexpected remote command: " + remoteCmd + "\n");
    process.exit(64);
  }
  const extra = [];
  if (remoteCmd.includes(" --source git")) extra.push("--source", "git");
  if (remoteCmd.includes(" --session-off")) extra.push("--session-off");
  const engine = path.join(__dirname, "..", "..", "out", "cli.js");
  const r = spawnSync(process.execPath, [engine, "wrap", "--cwd", process.env.FAKE_SSH_FIXTURE, "--json", ...extra], {
    encoding: "utf8",
    env: { ...process.env, WRAPITUP_NO_LLM: "1" },
    timeout: 60000,
  });
  process.stdout.write(String(r.stdout || ""));
  process.stderr.write(String(r.stderr || ""));
  process.exit(r.status == null ? 1 : r.status);
}
