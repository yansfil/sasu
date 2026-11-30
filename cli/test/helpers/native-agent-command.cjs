// Runs below the real pane provider. Hide's pane identity (HIDE_PANE_ID) is
// inherited, never supplied by the test coordinator or copied from another pane.
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");

// `--session-start <hide-agent-hooks> <session> <log>`: the agent reports its
// native session the way Claude Code's SessionStart hook reports it to Hide.
if (process.argv[2] === "--session-start") {
  const [hooks, session, log] = process.argv.slice(3);
  const input = JSON.stringify({ session_id: session, hook_event_name: "SessionStart", source: "startup", cwd: process.cwd() });
  const run = spawnSync(hooks, ["hook", "--runtime", "claude-code", "--event", "SessionStart"], { input, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" });
  fs.writeFileSync(log, JSON.stringify({ status: run.status, signal: run.signal, error: run.error?.message ?? null, stdout: run.stdout ?? "", stderr: run.stderr ?? "" }) + "\n");
  process.exit(run.status === 0 ? 0 : 1);
}

const request = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const env = { ...process.env, ...(request.env || {}) };
for (const key of Object.keys(request.env || {})) if (/^(HIDE_|CLAUDE_SESSION_ID|CLAUDE_CODE_SESSION_ID)/.test(key)) throw new Error("native caller identity cannot be overridden");
const run = spawnSync(request.binary, request.argv, { cwd: request.cwd, input: request.input, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 });
const response = { status: run.status, signal: run.signal, stdout: run.stdout || "", stderr: run.stderr || "", error: run.error?.message || null };
fs.writeFileSync(`${request.response}.pending`, JSON.stringify(response));
fs.renameSync(`${request.response}.pending`, request.response);
process.exit(run.status === 0 ? 0 : 1);
