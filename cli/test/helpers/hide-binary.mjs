import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** No operator executable is ever discovered by a fake suite. */
export function installFakeHide(root) {
  const bin = path.join(root, "fake-bin"); fs.mkdirSync(bin, { recursive: true });
  const source = fileURLToPath(new URL("./fake-hide.cjs", import.meta.url));
  fs.writeFileSync(path.join(bin, "hide"), `#!${process.execPath}\nrequire(${JSON.stringify(source)});\n`, { mode: 0o755 });
  const state = path.join(root, "hide-fixture.json"), log = path.join(root, "hide-argv.log");
  return { bin, state, log, env: { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, HIDE_FAKE_STATE: state, HIDE_FAKE_LOG: log }, argv: () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [] };
}

/** A missing real candidate is a test failure; it never selects an installed app. */
export function requireRealHide() {
  const candidate = process.env.SASU_TEST_HIDE;
  if (!candidate || !path.isAbsolute(candidate)) throw new Error("SASU_TEST_HIDE must name the exact pinned candidate hide executable");
  fs.accessSync(candidate, fs.constants.X_OK);
  const resources = path.dirname(candidate);
  // A candidate built from another pin, such as a stale cache entry, is not the Hide this tree pins.
  const pin = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../hide-source.json", import.meta.url)), "utf8"));
  const built = JSON.parse(fs.readFileSync(path.join(resources, "sasu-hide-candidate.json"), "utf8"));
  if (built.repo !== pin.repo || built.ref !== pin.ref) throw new Error(`SASU_TEST_HIDE was built from ${built.repo}@${built.ref}, not the pinned ${pin.repo}@${pin.ref}`);
  for (const executable of ["hided", "hide-agent-hooks", "hide-holder"]) fs.accessSync(path.join(resources, executable), fs.constants.X_OK);
  return { hide: candidate, hided: path.join(resources, "hided"), hooks: path.join(resources, "hide-agent-hooks"), resources };
}
