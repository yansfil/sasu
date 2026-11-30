import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { REQUIRED_HIDE_CONTRACT, compareHideContract, inspectHideCompatibility } from "../../dist/hide-compatibility.js";
import { runDoctor } from "../../dist/doctor.js";
import { scratchDir } from "../scratch.mjs";

// Projections of the real `contracts/hide-cli.json` of Hide 1.2.13 (contract
// format 1) and of the candidate of Hide 1.3.0 (format 2), made by
// scripts/project-hide-contract.mjs; fixtures/hide-contract/provenance.json
// names their sources. The published-0.1.0 projection is an old export that
// lacks the guarantees sasu needs, kept to show the check still refuses it.
const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`../fixtures/hide-contract/${name}`, import.meta.url), "utf8"));
const provenance = fixture("provenance.json");
const legacy = fixture("published-0.1.0.json");
const legacyVersion = { version: "0.1.0", commit: "72c2113f29b74d60897e62c33031f32a977c6118", contract: legacy.digest };
const published = fixture("hide-1.2.13.json");
const version = { version: "1.2.13", commit: provenance["hide-1.2.13.json"].sourceCommit, contract: published.digest };
const candidate = fixture("hide-1.3.0-candidate.json");
const candidateVersion = { version: "1.3.0-candidate", commit: provenance["hide-1.3.0-candidate.json"].sourceCommit, contract: candidate.digest };
const baselineIssues = [
  "missing or malformed command: agent show here",
  "unsupported command signature: request send",
  "missing or unsupported answer schema: agent",
  "missing or unsupported answer schema: agent_show",
  "missing or unsupported answer schema: agent_list",
  "missing or unsupported answer schema: inbox",
];

test("old public export fails; the contract of Hide 1.2.13 (format 1) and the candidate of 1.3.0 (format 2) pass", () => {
  const report = compareHideContract(legacyVersion, legacy);
  assert.equal(report.compatible, false);
  assert.equal(report.code, "HIDE_CONTRACT_UNSUPPORTED");
  assert.deepEqual(report.installed, legacyVersion);
  assert.deepEqual(report.issues, baselineIssues);
  const supported = compareHideContract(version, published);
  assert.equal(supported.compatible, true);
  assert.equal(supported.code, "HIDE_COMPATIBLE");
  assert.deepEqual(supported.issues, []);
  assert.deepEqual(supported.installed, version);
  const next = compareHideContract(candidateVersion, candidate);
  assert.equal(next.code, "HIDE_COMPATIBLE");
  assert.deepEqual(next.issues, []);
  assert.deepEqual(next.installed, candidateVersion);
});

test("each format is read in its own names, and a contract mixing the two is refused", () => {
  assert.equal(published.format, 1);
  assert.equal(candidate.format, 2);
  const issuesOf = (v, c) => compareHideContract(v, c).issues;
  // Format 2 names the device `device_id`, answers letters under `value`, and has a `bot` section sasu never reads.
  const withBot = { ...structuredClone(candidate), bot: { choose: "HIDE_BOT", modes: [], refusals: ["bot_ambiguous"] }, renamed: { codes: {} } };
  assert.equal(compareHideContract(candidateVersion, withBot).compatible, true);
  assert.deepEqual(issuesOf(version, { ...structuredClone(published), format: 2 }).sort(), [
    "missing or unsupported answer schema: agent", "missing or unsupported answer schema: agent_list", "missing or unsupported answer schema: agent_show",
    "unsupported response envelope: inbox", "unsupported response envelope: request",
  ].sort());
  assert.deepEqual(issuesOf(candidateVersion, { ...structuredClone(candidate), format: 1 }).sort(), [
    "missing or unsupported answer schema: agent", "missing or unsupported answer schema: agent_list", "missing or unsupported answer schema: agent_show",
    "unsupported response envelope: inbox", "unsupported response envelope: request",
  ].sort());
  // The letter topics keep `result`/`reason` in format 1 only.
  const reversed = structuredClone(candidate);
  reversed.envelopes.request = { ok: "ok", answer: "result", code: "reason" };
  assert.deepEqual(issuesOf(candidateVersion, reversed), ["unsupported response envelope: request"]);
});

test("the answer of `agent show here` is `agent_show` and `request send` also answers `queued`", () => {
  for (const [v, c] of [[version, published], [candidateVersion, candidate]]) {
    assert.deepEqual(c.commands.find((entry) => entry.command === "agent show here").answers, ["agent_show"]);
    assert.deepEqual(c.commands.find((entry) => entry.command === "request send").answers, ["letter", "queued"]);
    const dropped = structuredClone(c);
    dropped.commands.find((entry) => entry.command === "request send").answers = ["letter"];
    assert.deepEqual(compareHideContract(v, dropped).issues, ["unsupported command signature: request send"]);
  }
});

test("a Hide whose agents may be asleep or closed is compatible, narrower runtime lists too", () => {
  for (const [v, c] of [[version, published], [candidateVersion, candidate]]) {
    assert.deepEqual(c.answers.agent_list.definitions.Runtime.enum, ["running", "asleep", "closed", "ended"]);
    const narrow = structuredClone(c);
    narrow.answers.agent_list.definitions.Runtime.enum = ["running", "ended"];
    assert.equal(compareHideContract(v, narrow).compatible, true);
  }
});

test("additional commands, optional inputs, response fields and refusal codes remain compatible", () => {
  const contract = structuredClone(published);
  contract.commands.push({ command: "future command" });
  contract.commands.find((entry) => entry.command === "agent spawn").options.push({ name: "--future", value: null, required: false, requires: [] });
  contract.answers.agent.properties.future = { type: "string" };
  contract.commands.find((entry) => entry.command === "agent show here").refusals.push("future_refusal");
  assert.equal(compareHideContract({ ...version, version: "2.3.4" }, contract).compatible, true);
  // Narrowing a response is safe; omitting a required nullable field is not.
  contract.answers.agent.properties.parent.type = "string";
  assert.equal(compareHideContract(version, contract).compatible, true);
  const missingField = structuredClone(contract);
  missingField.answers.agent.required = missingField.answers.agent.required.filter((name) => name !== "parent");
  assert.ok(compareHideContract(version, missingField).issues.includes("missing or unsupported answer schema: agent"));
  contract.answers.agent.definitions.Runtime.enum.push("unknown-runtime");
  assert.ok(compareHideContract(version, contract).issues.includes("missing or unsupported answer schema: agent"));
});

test("breaking signatures, envelopes and answer fields are reported structurally", () => {
  for (const [mutate, issue] of [
    [(c) => c.commands.find((v) => v.command === "agent spawn").options.find((v) => v.name === "--path").value.type = "unsigned", "unsupported command signature: agent spawn"],
    [(c) => c.commands.find((v) => v.command === "agent list").options.push({ name: "--new-required", value: { type: "text" }, required: true, requires: [] }), "unsupported command signature: agent list"],
    [(c) => c.commands.find((v) => v.command === "request send").options.find((v) => v.name === "--kind").value.values = ["request"], "unsupported command signature: request send"],
    [(c) => c.commands.find((v) => v.command === "request reply").arguments.push({ name: "extra", value: { type: "key" } }), "unsupported command signature: request reply"],
    [(c) => c.commands.find((v) => v.command === "agent show here").arguments.push({ name: "caller", value: { type: "text" } }), "unsupported command signature: agent show here"],
    [(c) => c.commands.find((v) => v.command === "agent show here").answers = ["agent_list"], "unsupported command signature: agent show here"],
    [(c) => delete c.commands.find((v) => v.command === "agent show here").refusals, "missing or unsupported refusals: agent show here"],
    [(c) => c.commands.find((v) => v.command === "agent show here").refusals = ["new_refusal"], "missing or unsupported refusals: agent show here"],
    [(c) => c.answers.agent_list.definitions.Runtime.enum.push("new-runtime"), "missing or unsupported answer schema: agent_list"],
    [(c) => c.envelopes.agent.answer = "result", "unsupported response envelope: agent"],
    [(c) => c.answers.letter.type = "array", "missing or unsupported answer schema: letter"],
    [(c) => c.answers.inbox = { $ref: "#/definitions/Loop", definitions: { Loop: { $ref: "#/definitions/Loop" } } }, "missing or unsupported answer schema: inbox"],
  ]) {
    const contract = structuredClone(published);
    mutate(contract);
    const report = compareHideContract(version, contract);
    assert.equal(report.compatible, false, issue);
    assert.ok(report.issues.includes(issue), issue);
  }
  for (const code of REQUIRED_HIDE_CONTRACT.commands.find((entry) => entry.command === "agent show here").refusals) {
    const contract = structuredClone(published);
    const caller = contract.commands.find((entry) => entry.command === "agent show here");
    caller.refusals = caller.refusals.filter((value) => value !== code);
    const report = compareHideContract(version, contract);
    assert.equal(report.compatible, false, `required refusal ${code} cannot disappear`);
    assert.ok(report.issues.includes("missing or unsupported refusals: agent show here"));
  }
});

test("missing provenance, unknown format and mixed version/contract builds fail explicitly", () => {
  assert.equal(compareHideContract({ version: "0.1.0" }, published).code, "HIDE_VERSION_INVALID");
  assert.equal(compareHideContract(version, { ...published, format: 3 }).code, "HIDE_CONTRACT_UNSUPPORTED");
  assert.equal(compareHideContract(version, { ...published, format: 0 }).code, "HIDE_CONTRACT_UNSUPPORTED");
  assert.equal(compareHideContract(version, { ...published, digest: `sha256:${"b".repeat(64)}` }).code, "HIDE_CONTRACT_INVALID");
  assert.equal(compareHideContract(version, null).code, "HIDE_CONTRACT_INVALID");
});

test("doctor reports installed build and compatibility using only a private executable", (t) => {
  const root = scratchDir("sasu-hide-contract-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binary = path.join(root, "hide");
  fs.writeFileSync(binary, `#!${process.execPath}\nif (process.env.HIDE_CAP_REF) process.exit(9);\nconsole.log(JSON.stringify(process.argv[2] === "version" ? ${JSON.stringify(version)} : ${JSON.stringify(published)}));\n`, { mode: 0o755 });
  const report = inspectHideCompatibility({ binary, env: { ...process.env, HIDE_CAP_REF: "private-test-value" } });
  assert.equal(report.compatible, true);
  const section = runDoctor(root, { hideBinary: binary, home: root }).sections.find((s) => s.section === "contract");
  assert.equal(section.ok, true);
  assert.deepEqual(section.hide.installed, version);
  assert.match(section.lines.join("\n"), /Hide compatibility: HIDE_COMPATIBLE/);
  assert.match(section.lines.join("\n"), new RegExp(version.commit));
  assert.equal(inspectHideCompatibility({ binary: path.join(root, "missing") }).code, "HIDE_MISSING");
  fs.writeFileSync(binary, `#!${process.execPath}\nconsole.error("private-test-value"); process.exit(2);\n`);
  const failed = inspectHideCompatibility({ binary });
  assert.equal(failed.code, "HIDE_QUERY_FAILED");
  assert.equal(JSON.stringify(failed).includes("private-test-value"), false);
  fs.writeFileSync(binary, `#!${process.execPath}\nconsole.log("not JSON");\n`);
  assert.equal(inspectHideCompatibility({ binary }).code, "HIDE_VERSION_INVALID");
});
