import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HideCallFailed, assertNotImplementor, listParticipants } from "../../dist/implement/hide.js";

// Real answers of `hide agent list` and `hide agent show here`, captured from
// Hide 1.2.13 and from the candidate of Hide 1.3.0 (contract format 2); see
// fixtures/hide-answers/provenance.json. A fake `hide` replays them byte for
// byte, so what is read here is what each Hide printed.
const answer = (format, name) => JSON.parse(fs.readFileSync(new URL(`../fixtures/hide-answers/${format}/${name}.json`, import.meta.url), "utf8"));
const FORMATS = ["1.2.13", "format-2"];

function replay(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hide-answers-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const table = {
    "agent list": files.list,
    "agent show": files.show,
  };
  const bin = path.join(root, "hide");
  fs.writeFileSync(bin, `#!${process.execPath}\nconst t = ${JSON.stringify(table)};\nconst a = t[process.argv.slice(2, 4).join(" ")];\nprocess.stdout.write(JSON.stringify(a.stdout));\nprocess.exit(a.status);\n`, { mode: 0o755 });
  return { PATH: `${root}${path.delimiter}${process.env.PATH ?? ""}`, HERDR_ENV: "1" };
}
const refusal = (code) => (error) => error instanceof HideCallFailed && error.code === code;

for (const format of FORMATS) {
  test(`${format}: agents are read from the real agent list and caller answer`, (t) => {
    const env = replay(t, { list: answer(format, "agent-list"), show: answer(format, "agent-show-here") });
    const agents = listParticipants(env);
    assert.deepEqual(agents.map((agent) => [agent.name, agent.runtime, agent.registered]), [["cap-a", "running", true], ["cap-b", "running", true]]);
    // `machine` (1.2.13) and `device_id` (format 2) both arrive as the one `deviceId`.
    assert.equal(agents[0].deviceId, "<id-1>");
    assert.equal(agents[1].deviceId, agents[0].deviceId);
    assert.equal(agents[0].hostScope, "<root>/hs/engine");
    assert.doesNotThrow(() => assertNotImplementor([{ implementorName: "cap-a", projectRoot: "/fixture/project" }], env));
  });

  test(`${format}: a refusal is read by its code`, (t) => {
    const outside = answer(format, "agent-list-outside");
    assert.equal(outside.status, 2);
    const env = replay(t, { list: outside, show: outside });
    assert.throws(() => listParticipants(env), refusal("agent_pane_required"));
    // A caller outside every agent pane is no run child, so a specification gate runs for it.
    assert.doesNotThrow(() => assertNotImplementor([{ implementorName: "cap-a", projectRoot: "/fixture/project" }], env));
  });
}

test("an ended agent is listed by Hide 1.2.13 and not by format 2, and sasu reads either list", (t) => {
  const before = listParticipants(replay(t, { list: answer("1.2.13", "agent-list-after-end"), show: answer("1.2.13", "agent-show-here") }));
  assert.deepEqual(before.map((agent) => [agent.name, agent.runtime]), [["cap-a", "running"], ["cap-b", "ended"]]);
  const after = listParticipants(replay(t, { list: answer("format-2", "agent-list-after-end"), show: answer("format-2", "agent-show-here") }));
  assert.deepEqual(after.map((agent) => [agent.name, agent.runtime]), [["cap-a", "running"]]);
});

test("a closed agent in the list is read, not refused as an unusable list", (t) => {
  // Format 2 lists every live agent, closed ones included; no capture holds one, so one real agent's runtime is changed.
  for (const format of FORMATS) {
    const list = structuredClone(answer(format, "agent-list"));
    list.stdout.value.items[1].runtime = "closed";
    const agents = listParticipants(replay(t, { list, show: answer(format, "agent-show-here") }));
    assert.deepEqual(agents.map((agent) => agent.runtime), ["running", "closed"]);
  }
});

test("the new device name is read first; an agent with neither is unusable", (t) => {
  const list = structuredClone(answer("format-2", "agent-list"));
  list.stdout.value.items[0].machine = "an-old-name";
  assert.equal(listParticipants(replay(t, { list, show: answer("format-2", "agent-show-here") }))[0].deviceId, "<id-1>");
  delete list.stdout.value.items[0].device_id;
  delete list.stdout.value.items[0].machine;
  assert.throws(() => listParticipants(replay(t, { list, show: answer("format-2", "agent-show-here") })), refusal("invalid_response"));
});
