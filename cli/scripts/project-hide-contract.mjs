// Project the consumed surface of a Hide `contracts/hide-cli.json` into a test
// fixture: the commands, envelopes and answer schemas src/hide-compatibility.ts
// reads, copied byte for byte, with the original digest kept so the fixture
// still agrees with its version. Usage:
//   node scripts/project-hide-contract.mjs <contract.json> <out.json>
import crypto from "node:crypto";
import fs from "node:fs";

const [source, out] = process.argv.slice(2);
if (!source || !out) { process.stderr.write("usage: project-hide-contract.mjs <contract.json> <out.json>\n"); process.exit(2); }
const raw = fs.readFileSync(source);
const contract = JSON.parse(raw);
const commands = ["agent show here", "agent list", "agent spawn", "request send", "request reply", "inbox"];
const envelopes = ["agent", "request", "inbox", "letter"];
const answers = ["agent", "agent_show", "agent_list", "letter", "inbox", "queued"];
const pick = (map, names) => Object.fromEntries(names.filter((name) => name in map).map((name) => [name, map[name]]));
const projection = {
  answers: pick(contract.answers, answers),
  commands: commands.map((name) => contract.commands.find((entry) => entry.command === name)),
  digest: contract.digest,
  envelopes: pick(contract.envelopes, envelopes),
  format: contract.format,
};
fs.writeFileSync(out, `${JSON.stringify(projection, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ sourceFileSha256: crypto.createHash("sha256").update(raw).digest("hex"), contractDigest: contract.digest, projectionSha256: crypto.createHash("sha256").update(fs.readFileSync(out)).digest("hex") }, null, 2)}\n`);
