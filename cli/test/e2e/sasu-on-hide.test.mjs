// Actual commands descend from native panes of a private daemon and HOME.
// Sasu prepares instructions; the Observer invokes Hide's public commands.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { CLI, PRD_PATH, STATE_PATH } from "../helpers/implement-fixture.mjs";
import { nativeHideFixture, paneFile, waitFor } from "../helpers/native-hide.mjs";

// Contract format 2: every answer is {"ok":true,"value":…} or {"ok":false,"error":{"code","message"}}.
const success = (run) => { assert.equal(run.status, 0, run.text); assert.equal(run.json?.ok, true, run.text); return run.json; };
const value = (run) => success(run).value;
const PACKET = "ROLE: Implementor.\nPIPELINE: implement\nSOURCE: approved native fixture\nRETURN CONTRACT: report the current status";

test("native Hide owns lineage, retry convergence, watches and direct letters for the sealed run", async (t) => {
  const fixture = await nativeHideFixture(t), lead = await fixture.startObserver("lead");
  // Hide registers a spawned agent with its parent and watch once the agent reports its native session;
  // until then the same command with the same intent answers `native_identity_unavailable`.
  const spawned = async (pane, argv) => {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const run = await fixture.hide(pane, argv);
      if (run.json?.ok !== false || run.json.error?.code !== "native_identity_unavailable" || Date.now() > deadline) return value(run);
      await delay(250);
    }
  };
  const inbox = async (pane) => value(await fixture.hide(pane, ["inbox"]));
  const inboxIds = (answer) => answer.letters.map((letter) => letter.id);
  const branch = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: fixture.root, encoding: "utf8" }).stdout.trim();
  const observerArgs = ["agent", "spawn", "--parent", "here", "--name", "observer", "--intent", "native-observer", "--kind", "claude", "--repo", fixture.root, "--branch", branch, "--path", fixture.root];
  const parent = await spawned(lead, observerArgs);
  assert.ok(parent.parent); assert.ok(parent.watch);
  const observer = parent.pane;
  success(await fixture.sasu(observer, ["implement", "start", "--prd", PRD_PATH, "--dirty-attribution", "run-owned"]));
  const prepared = success(await fixture.sasu(observer, ["implement", "dispatch", "--name", "impl"], { input: PACKET })).detail;
  const state = () => JSON.parse(fs.readFileSync(path.join(fixture.root, STATE_PATH), "utf8"));
  assert.equal(state().schema, "sasu.implement.state.v14.current-git");
  for (const key of ["ownerSessionId", "supervision", "pendingDispatch", "dispatches"]) assert.equal(key in state(), false);
  assert.equal(value(await fixture.hide(observer, ["agent", "list"])).items.some((item) => item.name === "impl"), false, "preparation never starts a process");
  const child = await spawned(observer, prepared.argv);
  assert.equal(child.parent, parent.id);
  assert.equal(child.watch.parent.pane_id, observer);
  assert.equal(child.watch.target.pane_id, child.pane);
  const nativeArgs = fs.readFileSync(path.join(fixture.runRoot, "commands", `${paneFile(child.pane)}.argv`), "utf8").split("\0").filter(Boolean);
  assert.ok(nativeArgs.includes(prepared.prompt), "first prompt is one native argument");
  assert.equal(nativeArgs[nativeArgs.indexOf("--effort") + 1], "high");
  assert.match(fs.readFileSync(prepared.promptPath, "utf8"), /hide request send/);

  const repeated = success(await fixture.sasu(observer, ["implement", "dispatch"], { env: { CODEX_THREAD_ID: "after-compaction" } })).detail;
  assert.equal(repeated.reused, true);
  assert.deepEqual(repeated.argv, prepared.argv);
  const sameChild = await spawned(observer, repeated.argv);
  assert.equal(sameChild.id, child.id); assert.equal(sameChild.pane, child.pane);
  const keptParent = value(await fixture.hide(lead, ["agent", "show", parent.id]));
  assert.equal(keptParent.parent, parent.parent); assert.equal(keptParent.watch.id, parent.watch.id);

  for (const args of [["gate", "gap-audit", "--slug", "fixture", "--qa-log", "missing.md"], ["implement", "escalate", "--intent", "child-escape", "--reason", "blocked"]]) {
    const refused = await fixture.sasu(child.pane, args);
    assert.notEqual(refused.status, 0, refused.text);
    assert.match(refused.text, /run child in Hide/);
  }

  // Only a run child is refused: a plain shell pane, which runs no agent Hide knows, and the lead,
  // a live agent that is no run child, still run a specification gate (it fails on its own input).
  const plainShell = await fixture.inShell([process.execPath, CLI, "gate", "gap-audit", "--slug", "fixture", "--qa-log", "missing.md"]);
  const leadGate = await fixture.sasu(lead, ["gate", "gap-audit", "--slug", "fixture", "--qa-log", "missing.md"]);
  for (const ran of [plainShell, leadGate]) {
    assert.doesNotMatch(ran.text, /refused/, ran.text);
    assert.match(ran.text, /qa-log not found/, ran.text);
  }

  // The letters are typed in the spelling sasu's prompts and skills teach (`hide request …`), which Hide keeps.
  const block = value(await fixture.hide(child.pane, ["request", "send", parent.id, "--intent", "native-block", "--kind", "block", "--body", "Which approved behavior applies?"]));
  assert.ok(inboxIds(await inbox(observer)).includes(block.id));
  value(await fixture.hide(observer, ["request", "reply", block.id, "--intent", "native-answer", "--body", "Use the sealed behavior"]));
  assert.equal(value(await fixture.hide(child.pane, ["request", "show", block.id])).waiting_answer, false);

  // A Claude Code agent takes its letters when Hide's doorbell types a line into its input and the
  // agent submits it: its prompt hook, given that line, takes the bundle and confirms it once printed,
  // and its Stop hook ends the turn. Hide's own delivery test drives the hooks the same way.
  const hook = async (event, payload) => {
    const run = await fixture.command(observer, fixture.candidate.hooks, ["hook", "--runtime", "claude-code", "--event", event],
      { input: JSON.stringify({ session_id: fixture.session(observer), hook_event_name: event, ...payload }) });
    assert.equal(run.status, 0, run.text); return run.stdout;
  };
  const claim = async (id, body) => {
    assert.ok(inboxIds(await inbox(observer)).includes(id));
    // At rest one bell names every waiting letter; it is typed for one of them.
    let waiting;
    const bell = await waitFor(async () => (waiting = await inbox(observer)).letters.find((letter) => letter.bell_line)?.bell_line, `the doorbell for ${id}`, 90_000)
      .catch((error) => { throw new Error(`${error.message}: ${JSON.stringify(waiting)}${fixture.diagnose()}`); });
    assert.ok((await hook("UserPromptSubmit", { prompt: bell, cwd: fixture.root })).includes(body));
    assert.equal((await fixture.finishTurn(observer, bell)).status, 0);
    await hook("Stop", { stop_hook_active: false });
    assert.equal(inboxIds(await inbox(observer)).includes(id), false, "the prompt hook took the letter");
  };
  const advice = success(await fixture.sasu(observer, ["implement", "escalate", "--intent", "diagnose", "--reason", "Inspect the failed product flow"])).detail;
  const advisor = await spawned(observer, advice.argv);
  assert.equal(advisor.parent, parent.id); assert.ok(advisor.watch);
  const answer = value(await fixture.hide(advisor.pane, ["request", "send", parent.id, "--intent", "diagnosis-report", "--kind", "report", "--body", "Observed the boundary; retry the sealed suite"]));
  await claim(answer.id, "Observed the boundary; retry the sealed suite");
  assert.equal(value(await fixture.hide(observer, ["agent", "show", advisor.id])).watch, null);

  const report = value(await fixture.hide(child.pane, ["request", "send", parent.id, "--intent", "native-report", "--kind", "report", "--body", "Native flow checked"]));
  assert.ok(inboxIds(await inbox(observer)).includes(report.id));
  assert.ok(value(await fixture.hide(observer, ["agent", "show", child.id])).watch, "reading the inbox alone does not claim delivery");
  await claim(report.id, "Native flow checked");
  assert.equal(value(await fixture.hide(observer, ["agent", "show", child.id])).watch, null);
  assert.equal(state().escalations.length, 1);
  fs.writeFileSync(path.join(fixture.runRoot, "acceptance.json"), JSON.stringify({ schema: "sasu.native-hide.acceptance.v3", printOnlyDispatch: true, nativePrompt: true, sameIntentSameChild: true, nestedObserverLineage: true, childRolesRefused: true, directBlockReply: true, visibleAdvisor: true, claimedReportEndsWatch: true }) + "\n");
});
