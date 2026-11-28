#!/usr/bin/env node
"use strict";

const fs = require("fs");
const crypto = require("node:crypto");
const os = require("os");
const path = require("path");
const childProcess = require("child_process");
const { isDeepStrictEqual } = require("node:util");

// Current CLI run paths are fixed under agents/runs. Keeping a configurable
// reader here would select a different completion authority from implement.
const NAMESPACE_ROOT = "agents";
const AGENT_FILL_PATTERN = /<!--\s*AGENT-FILL/i;
const ATTRIBUTION_PATTERNS = [
  /co-authored-by:.*\b(claude|codex|copilot|cursor|chatgpt|gpt|openai|anthropic|gemini)\b/i,
  /generated (?:by|with)\s+(?:an?\s+)?(?:ai\b|claude|codex|copilot|cursor|chatgpt|gpt|openai|anthropic|gemini)/i,
  /\u{1F916}/u,
];
const DEFAULT_CI_TIMEOUT_SECONDS = 240;
const DEFAULT_CI_INTERVAL_SECONDS = 15;

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const options = parseArgs(rest);
  try {
    if (options["allow-stale"]) throw new Error("--allow-stale is retired; delivery requires a current deterministic verification report");
    if (command === "preflight") return cmdPreflight(options);
    if (command === "body") return cmdBody(options);
    if (command === "screenshots") return cmdScreenshots(options);
    if (command === "local") return cmdLocal(options);
    if (command === "ship") return cmdShip(options);
    if (command === "watch-ci") return cmdWatchCi(options);
    if (command === "merge") return cmdMerge(options);
    if (command === "status") return cmdStatus(options);
    usage(1);
  } catch (error) {
    process.stderr.write(`${error && error.message ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

function usage(exitCode) {
  process.stderr.write(`Usage:
  node prd_ship.js preflight [--state <state.json>]
  node prd_ship.js body [--state <state.json>] [--output <file>] [--force]
  node prd_ship.js screenshots [--state <state.json> | --no-run] --file <image> [--caption <text>] ... [--assets-repo <owner/name>] [--body <file>]
  node prd_ship.js local [--state <state.json>] [--commit-message <message>] [--no-gpg-sign] [--include <path>] [--skip-rules --reason <why>]
  node prd_ship.js ship [--state <state.json>] [--title <title>] [--body <file>] [--branch <branch>] [--base <base>] [--draft] [--no-watch] [--no-gpg-sign] [--include <path>] [--override-mode --reason <why>] [--allow-stale-base --reason <why>] [--skip-rules --reason <why>]
  node prd_ship.js watch-ci [--state <state.json>] [--pr <number-or-url>] [--timeout <seconds>] [--interval <seconds>]
  node prd_ship.js merge [--state <state.json>] [--pr <number-or-url>] --approval <verbatim-user-approval> [--method squash|merge|rebase] [--delete-branch]
  node prd_ship.js status [--state <state.json>] [--pr <number-or-url>]

Exit codes: 0 ok, 1 error/refused, 2 CI failed, 3 CI still pending at timeout.
`);
  process.exit(exitCode);
}

function parseArgs(args) {
  const out = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) {
      if (!out._) out._ = [];
      out._.push(arg);
      continue;
    }
    const key = arg.slice(2);
    const next = args[index + 1];
    if (next === undefined || next.startsWith("--")) {
      appendOption(out, key, true);
    } else {
      appendOption(out, key, next);
      index += 1;
    }
  }
  return out;
}

function appendOption(out, key, value) {
  if (Object.prototype.hasOwnProperty.call(out, key)) {
    if (Array.isArray(out[key])) out[key].push(value);
    else out[key] = [out[key], value];
    return;
  }
  out[key] = value;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text.endsWith("\n") ? text : `${text}\n`);
}

function appendJsonl(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`);
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function resolveInput(input, baseDir = process.cwd()) {
  if (!input || typeof input !== "string") throw new Error("path argument is required");
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
  return path.resolve(baseDir, input);
}

function canonical(input) {
  const resolved = path.resolve(input);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function toRepoRelative(absPath, repoRoot) {
  const rel = path.relative(canonical(repoRoot), canonical(absPath));
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : absPath;
}

function run(command, args, options = {}) {
  const result = childProcess.spawnSync(command, args, {
    cwd: options.cwd || process.cwd(),
    shell: false,
    encoding: "utf8",
    maxBuffer: options.maxBuffer || 20 * 1024 * 1024,
  });
  if (!options.allowFailure && result.status !== 0) {
    throw new Error([
      `Command failed: ${[command, ...args].join(" ")}`,
      `cwd: ${options.cwd || process.cwd()}`,
      `exitCode: ${typeof result.status === "number" ? result.status : "unknown"}`,
      result.stdout ? `stdout:\n${result.stdout}` : "",
      result.stderr ? `stderr:\n${result.stderr}` : "",
      result.error && result.error.message ? `error: ${result.error.message}` : "",
    ].filter(Boolean).join("\n"));
  }
  return result;
}

function findGitRoot(startDir) {
  const result = run("git", ["rev-parse", "--show-toplevel"], { cwd: startDir, allowFailure: true });
  if (result.status !== 0) throw new Error(`Not inside a git repository: ${startDir}`);
  return result.stdout.trim();
}

function currentBranch(repoRoot) {
  return run("git", ["branch", "--show-current"], { cwd: repoRoot }).stdout.trim();
}

function currentHead(repoRoot) {
  return run("git", ["rev-parse", "HEAD"], { cwd: repoRoot }).stdout.trim();
}

function gitStatus(repoRoot) {
  return run("git", ["status", "--short"], { cwd: repoRoot }).stdout.trim();
}

function baseFreshness(repoRoot, baseBranch) {
  const base = baseBranch || "main";
  const remotes = run("git", ["remote"], { cwd: repoRoot }).stdout.trim().split("\n");
  const origin = remotes.includes("origin");
  const baseRef = origin ? `refs/remotes/origin/${base}` : `refs/heads/${base}`;
  if (origin) run("git", ["fetch", "origin", base], { cwd: repoRoot });
  const counts = run("git", ["rev-list", "--left-right", "--count", `${baseRef}...HEAD`], { cwd: repoRoot });
  const [behindBy, aheadBy] = counts.stdout.trim().split(/\s+/).map(Number);
  if (!Number.isInteger(behindBy) || !Number.isInteger(aheadBy)) throw new Error(`Cannot compare the current delivery base ${baseRef}`);
  return {
    base, baseRef, fetched: origin, behindBy, aheadBy, fresh: behindBy === 0,
    note: behindBy === 0 ? `Branch includes the current delivery base ${baseRef}.` : `Branch is ${behindBy} commit(s) behind ${baseRef}; merge ${baseRef} into the branch and rerun verification before delivery, unless the base is protected by a merge queue.`,
  };
}

// A merge queue tests every pull request on top of the base as it is when its turn comes,
// so a branch behind the base needs no update before it ships. GitHub names the queue as a
// rule of type merge_queue in the base branch's active rules; asking GitHub keeps this free
// of any repository's name. `{owner}` and `{repo}` are filled by gh from the checkout's remote.
// A failed answer throws with its reason: the caller keeps the stale-base refusal rather than
// assuming either way.
function baseHasMergeQueue(repoRoot, baseBranch) {
  const endpoint = `repos/{owner}/{repo}/rules/branches/${encodeURIComponent(baseBranch)}`;
  const result = run("gh", ["api", endpoint], { cwd: repoRoot, allowFailure: true });
  if (result.status !== 0) {
    const reason = (result.stderr || result.stdout || (result.error && result.error.message) || "").trim() || `exit code ${result.status}`;
    throw new Error(`gh api ${endpoint} failed: ${reason}`);
  }
  let rules;
  try { rules = JSON.parse(result.stdout); } catch { throw new Error(`gh api ${endpoint} did not return JSON`); }
  if (!Array.isArray(rules)) throw new Error(`gh api ${endpoint} did not return a list of rules`);
  return rules.some(rule => rule && rule.type === "merge_queue");
}

function gitStatusPaths(repoRoot) {
  const result = run("git", ["status", "--porcelain=v1", "-z", "-uall"], { cwd: repoRoot });
  const entries = result.stdout.split("\0").filter(Boolean);
  const paths = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const status = entry.slice(0, 2);
    const file = entry.slice(3);
    if (!file) continue;
    if (status.includes("R") || status.includes("C")) {
      const target = entries[index + 1];
      if (target) {
        paths.push(normalizeRepoPath(file));
        paths.push(normalizeRepoPath(target));
        index += 1;
      } else {
        paths.push(normalizeRepoPath(file));
      }
    } else {
      paths.push(normalizeRepoPath(file));
    }
  }
  return Array.from(new Set(paths.filter(Boolean))).sort();
}

function resolveState(options) {
  const repoRoot = findGitRoot(process.cwd());
  const statusArgs = ["implement", "status", ...(options.state ? ["--state", resolveInput(options.state, repoRoot)] : []), "--json"];
  const status = run("sasu", statusArgs, { cwd: repoRoot, allowFailure: true });
  let parsed;
  try { parsed = JSON.parse(status.stdout); } catch { throw new Error(`sasu implement status did not return JSON: ${(status.stderr || status.stdout).trim()}`); }
  if (status.status !== 0 || parsed.ok !== true) throw new Error(parsed.message || status.stderr || "Cannot resolve the current run");
  const detail = parsed.detail || {};
  if (typeof detail.statePath !== "string" || typeof detail.recordRoot !== "string") throw new Error("sasu implement status did not return validated run context; use the matching current CLI");
  const statePath = canonical(detail.statePath);
  const recordRoot = canonical(detail.recordRoot);
  if (path.resolve(recordRoot, "agents", "runs", path.basename(path.dirname(statePath)), "state.json") !== statePath) throw new Error("run record path disagrees with validated record checkout");
  const state = readJson(statePath);
  assertSchema(state, "sasu.implement.state.v14.current-git", "state");
  const stateDir = path.dirname(statePath);
  const reportPath = path.join(stateDir, "verification-report.json");
  const resultPath = path.join(stateDir, "verification-report.md");
  if (!fs.existsSync(reportPath)) throw new Error(`Verification report not found: ${reportPath}. Run sasu implement verify first.`);
  const reportText = fs.readFileSync(reportPath, "utf8");
  const report = JSON.parse(reportText);
  assertSchema(report, "sasu.verification-report.v1", "verification report");
  return {
    repoRoot: recordRoot,
    git: detail.currentGit,
    statePath,
    stateDir,
    state,
    reportPath,
    report,
    reportSha256: crypto.createHash("sha256").update(reportText).digest("hex"),
    resultPath,
  };
}

const LAST_SUPPORTED_COMMIT = "9149d982";

function assertSchema(value, expected, label) {
  if (value?.schema !== expected) {
    const supported = value?.schema === "sasu.implement.state.v13.contract-only" ? "ba58f5dfe93720d2f757ef0f55201b8845f81f06"
      : value?.schema === "sasu.implement.state.v12.hide" ? "6f75d9352e3b5b93aa7df8b81b93476246c68aaf"
      : value?.schema === "sasu.implement.state.v11.stateless-verification" ? "fbdf62913b4fbe5fde1ebce26c3e290c8eac0e92" : LAST_SUPPORTED_COMMIT;
    throw new Error(`${label} received schema ${value?.schema ?? "missing"}; expected ${expected}; last supported commit ${supported}. Finish the old run with that CLI using sasu implement status --state <old-state> and its supported delivery commands, or start a separate run with sasu implement start --prd <path> --slug <new-slug>. No automatic migration is available.`);
  }
}

function assertCurrentVerification(context) {
  if (context.report.status !== "PASS") throw new Error(`Cannot deliver verification report status '${context.report.status}'. Fix the deterministic failure and rerun verify.`);
  const verification = verifyDelivery(context);
  if (!verification.ok) throw new Error(`Verification report check failed: ${verification.violations.join("; ")}`);
}

function verificationIdentity(report, reportSha256) {
  const keys = ["schema", "inputFingerprint", "prdSha256", "baseSha", "headSha", "sourceFingerprint", "generatedAt", "status", "jsonPath", "markdownPath"];
  return { ...Object.fromEntries(keys.map(key => [key, report[key]])), reportSha256 };
}

function projectDeliveryConfig(context) {
  const projectRoot = context.repoRoot;
  const configPath = path.join(projectRoot, "agents", "config.json");
  if (!fs.existsSync(configPath)) return {};
  let parsed;
  try {
    parsed = readJson(configPath);
  } catch {
    throw new Error(`agents/config.json is not valid JSON: ${configPath}`);
  }
  if (parsed.delivery === undefined) return {};
  if (!parsed.delivery || typeof parsed.delivery !== "object" || Array.isArray(parsed.delivery)) {
    throw new Error(`agents/config.json delivery must be an object: ${configPath}`);
  }
  return parsed.delivery;
}

function deliveryConfig(context, options = {}) {
  // The project config is the delivery contract. Verification reports contain
  // execution facts and do not silently override delivery policy.
  const delivery = projectDeliveryConfig(context);
  const staging = { ...(delivery.staging && typeof delivery.staging === "object" ? delivery.staging : {}) };
  const ci = { ...(delivery.ci && typeof delivery.ci === "object" ? delivery.ci : {}) };
  const mode = String(delivery.mode || "local").trim().toLowerCase();
  if (!["local", "pr"].includes(mode)) {
    throw new Error(`Unsupported delivery mode '${mode}'. Expected local or pr.`);
  }
  const branch = currentBranch(context.repoRoot);
  if (!branch) throw new Error("Delivery requires an attached branch in the record checkout");
  const requestedBranch = options.branch || delivery.branch;
  if (requestedBranch && requestedBranch !== branch) throw new Error(`Current branch '${branch}' does not match delivery branch '${requestedBranch}'`);
  const baseBranch = String(delivery.baseBranch || "main");
  if (options.base && options.base !== baseBranch) throw new Error("--base differs from configured delivery.baseBranch; update the policy and rerun verification");
  return {
    mode,
    branch,
    baseBranch,
    ci: {
      watch: ci.watch !== undefined ? Boolean(ci.watch) : true,
      maxFixAttempts: Number.isFinite(Number(ci.maxFixAttempts)) ? Number(ci.maxFixAttempts) : 2,
      timeoutSeconds: Number.isFinite(Number(ci.timeoutSeconds)) ? Number(ci.timeoutSeconds) : DEFAULT_CI_TIMEOUT_SECONDS,
      intervalSeconds: Number.isFinite(Number(ci.intervalSeconds)) ? Number(ci.intervalSeconds) : DEFAULT_CI_INTERVAL_SECONDS,
    },
    staging,
    premergeCheck: premergeCheckCommand(delivery.premergeCheck),
  };
}

// The repository's own check before every merge. It may let a green pull
// request that is behind its base merge without being brought up to date:
// requiring the latest base sent every other green pull request back through
// CI on each merge. The repository names the command, as an argument array; it
// receives the pull request number, exits 0 only when the merge may land now,
// and what it prints (notes such as a missing issue link) reaches the caller.
function premergeCheckCommand(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length === 0 || !value.every(part => typeof part === "string" && part.length > 0)) {
    throw new Error("delivery.premergeCheck must be a command as a non-empty array of arguments, such as [\"python3\", \"scripts/premerge-check.py\"]");
  }
  return value;
}

function runPremergeCheck(context, command, prNumber, base) {
  const args = [...command.slice(1), String(prNumber)];
  const result = run(command[0], args, { cwd: context.repoRoot, allowFailure: true });
  const tail = text => String(text || "").trim().split("\n").slice(-40).join("\n");
  if (result.status !== 0) {
    const position = base.behindBy > 0 ? `Branch is ${base.behindBy} commit(s) behind origin/${base.base}, and ` : "";
    throw new Error([
      `${position}delivery.premergeCheck refused the merge (exit ${typeof result.status === "number" ? result.status : "unknown"}):`,
      tail(result.stdout),
      tail(result.stderr),
    ].filter(Boolean).join("\n"));
  }
  process.stderr.write(result.stdout);
  return { command: [command[0], ...args], exitCode: 0, behindBy: base.behindBy, output: tail(result.stdout) };
}

function verifyDelivery(context) {
  if (context.verifiedDelivery) return context.verifiedDelivery;
  // The validated record checkout owns source and delivery. Query its exact
  // record so sibling invocation cannot select a different candidate.
  const result = run("sasu", ["implement", "status", "--state", context.statePath, "--json"], {
    cwd: context.repoRoot,
    allowFailure: true,
  });
  let parsed = null;
  try {
    parsed = result.stdout.trim() ? JSON.parse(result.stdout) : null;
  } catch {
    parsed = null;
  }
  if (!parsed) {
    return {
      ok: false,
      violations: [`sasu implement status did not return JSON (exit ${result.status}): ${(result.stderr || result.stdout || "").trim()}`],
    };
  }
  const detail = parsed.detail || {};
  const violations = [];
  if (result.status !== 0 || parsed.ok !== true) violations.push(parsed.message || `status exited ${result.status}`);
  if (detail.status === "retired") violations.push("implement run is retired");
  if (!detail.verification || detail.verification.verdict !== "PASS") {
    violations.push(`implementation verification is ${detail.verification ? detail.verification.verdict : "missing"}, not PASS`);
  }
  for (const problem of detail.artifactProblems || []) violations.push(problem);
  if (detail.delivery?.eligible !== true) violations.push(`implement delivery is ineligible: ${(detail.delivery?.reasons || ["missing eligibility"]).join("; ")}`);
  const latest = detail.verification?.latest;
  if (!latest || context.report.inputFingerprint !== latest.inputFingerprint
      || context.report.prdSha256 !== latest.prdSha256
      || context.report.sourceFingerprint !== latest.sourceFingerprint) {
    violations.push("verification report input identity does not match sasu implement status");
  }
  if (!isDeepStrictEqual(detail.verificationReport, verificationIdentity(context.report, context.reportSha256))) {
    violations.push("verification report does not match the current state identity");
  }
  const head = currentHead(context.repoRoot);
  if (context.report.headSha !== head) {
    violations.push(`verification report head ${context.report.headSha || "missing"} does not match current HEAD ${head}`);
  }
  const pending = gitStatusPaths(context.repoRoot);
  if (pending.length > 0) {
    violations.push(`Git-visible changes remain after verification: ${pending.join(", ")}. Commit them and rerun deterministic verification before delivery`);
  }
  context.verifiedDelivery = { ok: violations.length === 0, violations, status: detail };
  return context.verifiedDelivery;
}

function requireReason(options, flag) {
  const reason = typeof options.reason === "string" ? options.reason.trim() : "";
  if (!reason) throw new Error(`--${flag} requires --reason "<why this override preserves the delivery contract>"`);
  return reason;
}

// --- PR body draft ------------------------------------------------------

function summarizeEvidence(report) {
  if (!report.evidence.length) return "- Evidence: none registered separately.";
  const byKind = new Map();
  for (const artifact of report.evidence) byKind.set(artifact.kind, (byKind.get(artifact.kind) || 0) + 1);
  const kinds = [...byKind.entries()].map(([kind, count]) => `${count} ${kind}`).join(", ");
  const listing = report.evidence.map(artifact => `  - ${artifact.path}`).join("\n");
  return `- Evidence: ${report.evidence.length} registered (${kinds}); paths are local to the run directory\n${listing}`;
}

function summarizeTests(report) {
  const commands = report.requiredCommands;
  if (!commands.length) return "- Suites: none configured or detected.";
  const lines = commands.map(command => command.excluded
    ? `  - ${command.id}: EXCLUDED \`${command.command}\``
    : `  - ${command.id}: ${command.result?.status || "UNRUN"} \`${command.command}\`${command.result ? ` (exit ${command.result.exitCode})` : ""}`);
  return `- Suites:\n${lines.join("\n")}`;
}

// A count, not a listing: the PR's Files tab already lists the paths, and a
// forty-line copy of it is what made the old body unreadable.
function summarizeChangedFiles(context) {
  let paths;
  try {
    paths = verifiedPathPlan(context, deliveryConfig(context)).changed;
  } catch {
    paths = gitStatusPaths(context.repoRoot).filter(item => !item.includes("/artifacts/"));
  }
  return `- Changed paths: ${paths.length} (see Files changed)`;
}

function deliverySummary(context) {
  const delivery = deliveryConfig(context);
  const parts = [];
  if (delivery.mode) parts.push(`mode ${delivery.mode}`);
  if (delivery.branch) parts.push(`branch \`${delivery.branch}\``);
  if (delivery.baseBranch) parts.push(`base \`${delivery.baseBranch}\``);
  return parts.length ? `- Delivery: ${parts.join(", ")}` : null;
}

function agentFill(instructions) {
  return `<!-- AGENT-FILL: ${instructions} Ground it in verification-report.md and the visible native-agent review notes. Delete this comment after writing. -->`;
}

// The record is what the machine knows: identity, suites, evidence, paths.
// It is folded so it never competes with the prose a reviewer reads first,
// and it is the only place the SHAs and hashes appear.
const VERIFICATION_RECORD_SUMMARY = "Verification record";
const VERIFICATION_RECORD_PATTERN = /<details>\s*<summary>\s*Verification record\s*<\/summary>[\s\S]*?<\/details>/i;

function short(sha) {
  return typeof sha === "string" && sha.length >= 7 ? sha.slice(0, 7) : sha || "unavailable";
}

// Records live in the record tree, which is not the judged worktree when the
// run is isolated; relative to that tree the path is portable, absolute it
// names the workstation.
function recordRelative(absPath, context) {
  const roots = [context.repoRoot];
  for (const root of roots) {
    const rel = toRepoRelative(absPath, root);
    if (rel !== absPath) return rel;
  }
  return path.basename(absPath);
}

function verificationRecord(context) {
  const state = context.state;
  const report = context.report;
  const reportPath = recordRelative(context.reportPath, context);
  const resultRel = fs.existsSync(context.resultPath) ? recordRelative(context.resultPath, context) : null;
  const lines = [
    `<details><summary>${VERIFICATION_RECORD_SUMMARY}</summary>`,
    "",
    `- PRD: \`${state.prdPath || "unknown"}\` (sha256 ${report.prdSha256})`,
    `- Base ${short(report.baseSha)} → head ${short(report.headSha)}, verified ${report.generatedAt}: ${report.status}`,
    `- Verification report: \`${reportPath}\`${resultRel ? ` and \`${resultRel}\`` : ""}; source fingerprint ${report.sourceFingerprint}`,
    summarizeTests(report),
    `- Reviews: ${agentFill("One line per native reviewer (Fidelity, Code, Security when run): the head it reviewed, each Fix now finding and how it was fixed or why it stands, Follow-up improvements, or REVIEW_UNAVAILABLE with its cause. Reviews are advisory.")}`,
    summarizeEvidence(report),
    summarizeChangedFiles(context),
    deliverySummary(context),
    "",
    "</details>",
  ].filter(line => line !== null);
  return lines.join("\n");
}

// Repository PR templates, in the order GitHub and the house rules look for
// them. A repository that keeps one has decided how its reviewers read, so the
// draft takes that shape and adds only the folded record.
const PR_TEMPLATE_CANDIDATES = [
  ".github/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/PULL_REQUEST_TEMPLATE",
  "docs/pull_request_template.md",
  "docs/PULL_REQUEST_TEMPLATE.md",
  "pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
];

function repoPrTemplate(repoRoot) {
  for (const candidate of PR_TEMPLATE_CANDIDATES) {
    const full = path.join(repoRoot, candidate);
    if (!fs.existsSync(full)) continue;
    if (fs.statSync(full).isDirectory()) {
      const first = fs.readdirSync(full).filter(name => name.toLowerCase().endsWith(".md")).sort()[0];
      if (!first) continue;
      return { path: path.join(candidate, first), text: fs.readFileSync(path.join(full, first), "utf8") };
    }
    return { path: candidate, text: fs.readFileSync(full, "utf8") };
  }
  return null;
}

function relatedLine(context) {
  const prd = context.state.prdPath ? `PRD \`${context.state.prdPath}\`` : null;
  const fill = agentFill("Add the issues this PR closes and the PRs it depends on or follows, as `#123`; keep the PRD reference; delete the line if there is nothing to relate.");
  return `Related: ${prd ? `${prd} · ` : ""}${fill}`;
}

// The house shape when the repository has no template of its own: what
// changed, what needs a human, what is proven, what breaks, then the record.
function fallbackTemplate(context) {
  return [
    relatedLine(context),
    "",
    "## Summary",
    "",
    agentFill("3-5 bullets, one fact per line, for a reviewer who has not read the PRD: the problem and what changed. If the PR changes anything a user sees, follow the bullets with 2-3 inline screenshots, one caption line each (`![caption](https://github.com/user-attachments/assets/<id>)`; never a local path or raw.githubusercontent.com)."),
    "",
    "## Review",
    "",
    `- **Needs judgment**: ${agentFill("Product interpretation, copy, trade-offs, decisions that are hard to undo. One per line; only what tests cannot prove.")}`,
    `- **Files to watch**: ${agentFill("`path` - why, one line each; name the risk (locking, wire format, ownership, external contract, failure path, hot path).")}`,
    `- **Questions**: ${agentFill("Specific questions for the reviewer; delete the line when there are none.")}`,
    "",
    "## Evidence",
    "",
    `- **Confirmed**: ${agentFill("What was observed, how many, under which conditions, by what method. Not 'tests pass'.")}`,
    `- **Not confirmed**: ${agentFill("What was not exercised and why. Never leave this empty.")}`,
    `- **Generated**: ${agentFill("Large generated diffs (design canvases, lockfiles, snapshots) named in one line with where to look instead; delete the line when there are none.")}`,
    "",
    "## Breaking change",
    "",
    agentFill("What breaks for an installed copy, stored state, saved settings or a public contract, and what the operator must do. Delete the section when nothing breaks."),
    "",
    `**AI tooling**: ${agentFill("How the change was written (by hand / partly with AI tooling / mostly with AI tooling) and, for the latter two, what was checked by hand. A review input, not attribution.")}`,
    "",
    verificationRecord(context),
  ].join("\n");
}

function insertRelated(text, context) {
  const lines = text.split("\n");
  const existing = lines.findIndex(line => /^Related:/.test(line));
  if (existing !== -1) {
    lines[existing] = relatedLine(context);
    return lines.join("\n");
  }
  // Skip a leading HTML comment: the guidance stays on top, Related comes right after it.
  let index = 0;
  while (index < lines.length && lines[index].trim() === "") index += 1;
  if (lines[index] && lines[index].trimStart().startsWith("<!--")) {
    while (index < lines.length && !lines[index].includes("-->")) index += 1;
    index += 1;
  }
  lines.splice(index, 0, "", relatedLine(context), "");
  return lines.join("\n");
}

function buildBodyDraft(context) {
  const template = repoPrTemplate(context.repoRoot);
  if (!template) return fallbackTemplate(context);
  const record = verificationRecord(context);
  let body = insertRelated(template.text, context);
  body = VERIFICATION_RECORD_PATTERN.test(body)
    ? body.replace(VERIFICATION_RECORD_PATTERN, record)
    : `${body.trimEnd()}\n\n${record}\n`;
  return body;
}

// --- PR screenshots -----------------------------------------------------
//
// `gh` cannot upload user attachments, so screenshots go to a public assets
// repository through the Contents API and the body links them with ?raw=true.
// The path carries the head SHA: a new head never overwrites an image GitHub's
// proxy has cached, and nothing under the repository is ever deleted.

const MAX_SCREENSHOTS = 6;
const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const SCREENSHOT_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

function rawList(value) {
  if (value === undefined || value === null || value === true || value === false) return [];
  return (Array.isArray(value) ? value : [value]).map(item => String(item));
}

function assetsRepo(context, options) {
  const project = projectDeliveryConfig(context);
  const repo = String(options["assets-repo"] || project.assetsRepo || "").trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error("screenshots need --assets-repo <owner>/<name>, or delivery.assetsRepo in agents/config.json");
  }
  return repo;
}

function sourceRepoName(repoRoot) {
  const url = run("git", ["remote", "get-url", "origin"], { cwd: repoRoot, allowFailure: true }).stdout.trim();
  const match = url.match(/[/:]([^/:]+?)(?:\.git)?\/?$/);
  if (!match) throw new Error(`cannot name this repository from its origin '${url || "(none)"}'`);
  return match[1];
}

function screenshotEntries(context, options) {
  const files = rawList(options.file);
  const captions = rawList(options.caption);
  if (!files.length) throw new Error("screenshots need at least one --file <image>");
  if (files.length > MAX_SCREENSHOTS) throw new Error(`screenshots take at most ${MAX_SCREENSHOTS} files; a PR body shows two or three`);
  if (captions.length && captions.length !== files.length) throw new Error("pass one --caption per --file in the same order, or none");
  return files.map((file, index) => {
    const local = resolveInput(file, context.repoRoot);
    if (!fs.existsSync(local)) throw new Error(`screenshot not found: ${local}`);
    const extension = path.extname(local).toLowerCase();
    if (!SCREENSHOT_EXTENSIONS.has(extension)) throw new Error(`not an image: ${local}`);
    const bytes = fs.statSync(local).size;
    if (bytes > MAX_SCREENSHOT_BYTES) throw new Error(`${local} is ${bytes} bytes; crop or downscale it under ${MAX_SCREENSHOT_BYTES}`);
    const stem = path.basename(local, extension);
    return {
      local,
      name: `${stem.replace(/[^A-Za-z0-9._-]+/g, "-")}${extension}`,
      caption: captions[index] || stem.replace(/[-_]+/g, " ").trim(),
    };
  });
}

function assetExists(repo, assetPath) {
  const result = run("gh", ["api", `repos/${repo}/contents/${assetPath}`, "--jq", ".sha"], { allowFailure: true });
  return result.status === 0 && result.stdout.trim().length > 0;
}

function uploadAsset(repo, assetPath, local, message) {
  const payload = path.join(os.tmpdir(), `sasu-asset-${crypto.randomBytes(6).toString("hex")}.json`);
  try {
    fs.writeFileSync(payload, JSON.stringify({ message, content: fs.readFileSync(local).toString("base64") }));
    run("gh", ["api", "-X", "PUT", `repos/${repo}/contents/${assetPath}`, "--input", payload], { maxBuffer: 20 * 1024 * 1024 });
  } finally {
    fs.rmSync(payload, { force: true });
  }
}

function assetUrl(repo, assetPath) {
  return `https://github.com/${repo}/blob/main/${assetPath.split("/").map(encodeURIComponent).join("/")}?raw=true`;
}

// The images sit right under Summary, before the next heading: a reviewer
// reads three bullets and then looks. Images the body already links are left
// where they are.
function insertScreenshots(text, lines) {
  const missing = lines.filter(line => !text.includes(line));
  if (!missing.length) return text;
  const bodyLines = text.split("\n");
  const headings = bodyLines.map((line, index) => (/^## /.test(line) ? index : -1)).filter(index => index !== -1);
  let at;
  if (headings.length >= 2) {
    at = headings[1];
    while (at > 0 && bodyLines[at - 1].trim() === "") at -= 1;
  } else {
    at = bodyLines.findIndex(line => /^<details>/.test(line));
    if (at === -1) at = bodyLines.length;
  }
  bodyLines.splice(at, 0, "", ...missing.flatMap(line => [line, ""]));
  return bodyLines.join("\n").replace(/\n{3,}/g, "\n\n");
}

// A pull request opened by hand has no run record: `--no-run` uploads for the
// branch and commit the checkout is on, and the images are named by that
// commit as a run's are. Nothing is verified here; the pull request's own
// checks do that, and the screenshot gate reads the body the lines go into.
function headOnlyContext(options) {
  if (options.state) throw new Error("--no-run takes no --state; drop one of them");
  const repoRoot = findGitRoot(process.cwd());
  const headSha = run("git", ["rev-parse", "HEAD"], { cwd: repoRoot }).stdout.trim();
  const branch = currentBranch(repoRoot);
  if (!branch) throw new Error("--no-run needs a branch checked out; the images are filed under its name");
  const topicSlug = branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "work";
  return { repoRoot, report: { headSha }, state: { topicSlug }, stateDir: null };
}

function cmdScreenshots(options) {
  const headOnly = options["no-run"] === true;
  const context = headOnly ? headOnlyContext(options) : resolveState(options);
  if (!headOnly) assertCurrentVerification(context);
  const repo = assetsRepo(context, options);
  const entries = screenshotEntries(context, options);
  const head = short(context.report.headSha);
  const prefix = `${sourceRepoName(context.repoRoot)}/${context.state.topicSlug || "work"}/${head}`;
  const results = entries.map(entry => {
    const assetPath = `${prefix}/${entry.name}`;
    const existed = assetExists(repo, assetPath);
    if (!existed) uploadAsset(repo, assetPath, entry.local, `${context.state.topicSlug || "work"} ${head}: ${entry.name}`);
    const url = assetUrl(repo, assetPath);
    return { file: entry.local, path: assetPath, url, caption: entry.caption, uploaded: !existed, markdown: `![${entry.caption}](${url})` };
  });
  const bodyPath = options.body ? resolveInput(options.body, context.repoRoot) : headOnly ? null : defaultBodyPath(context);
  let bodyUpdated = false;
  if (bodyPath && fs.existsSync(bodyPath)) {
    const before = fs.readFileSync(bodyPath, "utf8");
    const after = insertScreenshots(before, results.map(result => result.markdown));
    if (after !== before) {
      writeFile(bodyPath, after);
      bodyUpdated = true;
    }
  }
  if (!headOnly) {
    appendJsonl(shipLogPath(context), {
      ts: new Date().toISOString(),
      event: "screenshots",
      repo,
      head: context.report.headSha,
      uploaded: results.filter(result => result.uploaded).map(result => result.path),
    });
  }
  process.stdout.write(JSON.stringify({
    ok: true,
    repo,
    head: context.report.headSha,
    screenshots: results,
    body: bodyPath ? { path: toRepoRelative(bodyPath, context.repoRoot), updated: bodyUpdated, exists: fs.existsSync(bodyPath) } : null,
    next: bodyUpdated
      ? (headOnly ? "The image lines sit under Summary; give each its one-line caption if the file name was not enough, then open or edit the PR with that body." : "The image lines sit under Summary; give each its one-line caption if the file name was not enough, then run ship.")
      : (headOnly ? "Paste the markdown lines under Summary in the PR body (`gh pr edit <number> --body-file`)." : "Paste the markdown lines under Summary in the PR body, then run ship."),
  }, null, 2) + "\n");
}

function defaultBodyPath(context) {
  return path.join(context.stateDir, "delivery", "pr-body.md");
}

function validateBodyText(text, bodyPath) {
  const problems = [];
  if (AGENT_FILL_PATTERN.test(text)) {
    problems.push("body still contains AGENT-FILL placeholders; write the prose sections from the verification report and visible review notes first");
  } else if (/<!--/.test(text)) {
    problems.push("body still contains template comments; delete each <!-- --> guidance comment after writing its section");
  }
  for (const pattern of ATTRIBUTION_PATTERNS) {
    if (pattern.test(text)) {
      problems.push(`body contains AI agent attribution matching ${pattern}; PR metadata must be written as project work`);
    }
  }
  if (!VERIFICATION_RECORD_PATTERN.test(text)) {
    problems.push("body has no folded 'Verification record' block; regenerate with 'body' and keep the <details> block the draft placed at the end");
  }
  if (/!\[[^\]]*\]\(\s*https:\/\/raw\.githubusercontent\.com\//i.test(text)) {
    problems.push("body embeds raw.githubusercontent.com images; use GitHub user-attachments or github.com/<owner>/<repo>/blob/<commit-or-branch>/<path>?raw=true so private repo screenshots render for reviewers");
  }
  if (problems.length) {
    throw new Error(`PR body at ${bodyPath} is not ready:\n- ${problems.join("\n- ")}`);
  }
}

function resolveBodyPath(context, options) {
  const bodyPath = options.body ? resolveInput(options.body, context.repoRoot) : defaultBodyPath(context);
  if (!fs.existsSync(bodyPath)) {
    throw new Error([
      `PR body not found: ${bodyPath}`,
      "Run 'body' to generate the draft, fill the AGENT-FILL markers and delete the template comments from the verification report and visible review notes, then rerun ship.",
    ].join("\n"));
  }
  validateBodyText(fs.readFileSync(bodyPath, "utf8"), bodyPath);
  return bodyPath;
}

// --- staging allowlist --------------------------------------------------

function defaultExcludedPaths(context) {
  const runDir = context.state.runDir || path.dirname(toRepoRelative(context.statePath, context.repoRoot));
  return [
    path.join(runDir, "artifacts"),
    // Gate state shares the unified run dir but was never delivery material:
    // it is runtime bookkeeping, never a verification input (AGENTS.md).
    path.join(runDir, "gates"),
  ];
}

function normalizeRepoPath(input) {
  return String(input || "")
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/g, "");
}

function optionList(value) {
  if (value === undefined || value === null || value === true || value === false) return [];
  const values = Array.isArray(value) ? value : [value];
  return values
    .flatMap(item => String(item).split(","))
    .map(item => normalizeRepoPath(item.trim()))
    .filter(Boolean);
}

function pathMatches(candidate, patterns) {
  const rel = normalizeRepoPath(candidate);
  return patterns.some(pattern => {
    const normalized = normalizeRepoPath(pattern);
    if (!normalized) return false;
    return rel === normalized || rel.startsWith(`${normalized}/`);
  });
}

/** Product paths come from the CLI-owned reviewed attribution, including its
 * exclusion of dirty changes that existed before this run. */
function runOwnedPaths(context) {
  if (!Array.isArray(context.report.ownedFiles)) throw new Error("verification report ownedFiles must be an array");
  return context.report.ownedFiles.map(item => {
    const normalized = normalizeRepoPath(item);
    if (!normalized || path.isAbsolute(normalized) || normalized.split("/").includes("..") || isUnsafeBroadWriteScope(normalized)
        || normalized.startsWith(`${NAMESPACE_ROOT}/`)) throw new Error(`Invalid run-owned product path: ${item}`);
    return normalized;
  });
}

function isUnsafeBroadWriteScope(item) {
  const rel = normalizeRepoPath(item);
  return rel === "." || rel === "/" || rel === NAMESPACE_ROOT;
}

function defaultAllowedPaths(context, config, options = {}) {
  const runDir = normalizeRepoPath(context.state.runDir || path.dirname(toRepoRelative(context.statePath, context.repoRoot)));
  const paths = [
    context.state.prdPath ? path.dirname(context.state.prdPath) : null,
    runDir,
    ...runOwnedPaths(context),
    ...optionList(config.staging && config.staging.include),
    ...optionList(options.include),
  ];
  return Array.from(new Set(paths.map(normalizeRepoPath).filter(Boolean)));
}

function excludedPaths(context, config, options = {}) {
  return Array.from(new Set([
    ...defaultExcludedPaths(context),
    ...optionList(config.staging && config.staging.exclude),
    ...optionList(options.exclude),
  ].map(normalizeRepoPath).filter(Boolean)));
}

function deliveryPathPolicy(context, config, options = {}) {
  const includes = Array.from(new Set([
    ...optionList(config.staging && config.staging.include),
    ...optionList(options.include),
  ].map(normalizeRepoPath).filter(Boolean)));
  const excluded = excludedPaths(context, config, options)
    .filter(item => !includes.some(include => include === item || include.startsWith(`${item}/`) || item.startsWith(`${include}/`)));
  return {
    includes,
    excluded,
    allowed: defaultAllowedPaths(context, config, options),
  };
}

function verifiedPathPlan(context, config, options = {}) {
  const policy = deliveryPathPolicy(context, config, options);
  const changed = Array.isArray(context.report.ownedFiles)
    ? context.report.ownedFiles.map(normalizeRepoPath).filter(Boolean)
    : [];
  const forbidden = changed.filter(item => pathMatches(item, policy.excluded) || !pathMatches(item, policy.allowed));
  if (forbidden.length > 0) {
    throw new Error([
      "Verified implementation includes paths outside the PRD delivery allowlist.",
      `Allowed prefixes: ${policy.allowed.length ? policy.allowed.join(", ") : "(none)"}`,
      `Excluded prefixes: ${policy.excluded.length ? policy.excluded.join(", ") : "(none)"}`,
      `Unexpected paths: ${forbidden.join(", ")}`,
      "Change the delivery policy, then rerun deterministic verification before delivery.",
    ].join("\n"));
  }
  return { changed, stage: [], ignored: [], allowed: policy.allowed, excluded: policy.excluded };
}

function baselineHead(context) {
  return context.report.baseSha || null;
}

function isAncestor(repoRoot, ancestor, descendant) {
  return run("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
    cwd: repoRoot,
    allowFailure: true,
  }).status === 0;
}

function pathsBetween(repoRoot, from, to) {
  const result = run("git", ["diff", "--name-only", from, to], {
    cwd: repoRoot,
    allowFailure: true,
  });
  if (result.status !== 0) {
    throw new Error(`Could not inspect the implementation range ${from}..${to}: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout.split(/\r?\n/).map(normalizeRepoPath).filter(Boolean);
}

function remoteRefsContainingHead(repoRoot) {
  const result = run("git", ["branch", "-r", "--contains", "HEAD"], {
    cwd: repoRoot,
    allowFailure: true,
  });
  if (result.status !== 0) return null;
  return result.stdout.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
}

function commitSubject(repoRoot) {
  return run("git", ["log", "-1", "--format=%s"], { cwd: repoRoot }).stdout.trim();
}

function commitInfo(repoRoot) {
  return {
    commit: currentHead(repoRoot),
    short: run("git", ["rev-parse", "--short", "HEAD"], { cwd: repoRoot }).stdout.trim(),
    subject: commitSubject(repoRoot),
  };
}

function assertDeliveryPaths(context, config, paths, options, label) {
  const policy = deliveryPathPolicy(context, config, options);
  const forbidden = paths.filter(item => pathMatches(item, policy.excluded) || !pathMatches(item, policy.allowed));
  if (forbidden.length > 0) {
    throw new Error([
      `${label} includes paths outside the PRD delivery allowlist.`,
      `Allowed prefixes: ${policy.allowed.length ? policy.allowed.join(", ") : "(none)"}`,
      `Excluded prefixes: ${policy.excluded.length ? policy.excluded.join(", ") : "(none)"}`,
      `Unexpected paths: ${forbidden.join(", ")}`,
      "Move unrelated changes out of the worktree or add an approved delivery include before retrying.",
    ].join("\n"));
  }
  return policy;
}

function existingVerifiedCommit(context, config, options, localOnly) {
  const baseline = baselineHead(context);
  const head = currentHead(context.repoRoot);
  if (!baseline || baseline === head) return null;
  if (!isAncestor(context.repoRoot, baseline, head)) {
    throw new Error(`Cannot record an existing local commit: HEAD ${head} is not descended from baseline ${baseline}.`);
  }
  const paths = pathsBetween(context.repoRoot, baseline, head);
  if (!paths.length) return null;
  assertDeliveryPaths(context, config, paths, options, "Existing implementation history");
  if (localOnly) {
    const remoteRefs = remoteRefsContainingHead(context.repoRoot);
    if (remoteRefs === null) {
      throw new Error("Cannot record an existing local commit because remote reachability could not be checked.");
    }
    if (remoteRefs.length > 0) {
      throw new Error(`Existing implementation HEAD is already reachable from ${remoteRefs.join(", ")}; local delivery will not claim an externally pushed commit.`);
    }
  }
  const info = commitInfo(context.repoRoot);
  return {
    committed: false,
    existing: true,
    promotedCheckpoint: false,
    commit: info.commit,
    short: info.short,
    subject: info.subject,
    staged: [],
    changed: paths,
    ignored: [],
    allowed: deliveryPathPolicy(context, config, options).allowed,
  };
}

function verifiedCommit(context, options, localOnly = false) {
  const config = deliveryConfig(context, options);
  const existing = existingVerifiedCommit(context, config, options, localOnly);
  if (existing) return existing;
  throw new Error("Delivery requires an implementation commit relative to the current delivery base. Commit the final source and evidence, then rerun deterministic verification.");
}

// --- branch / PR / CI ---------------------------------------------------

function ensureBranch(context, config) {
  const current = currentBranch(context.repoRoot);
  if (!current || current !== config.branch) throw new Error(`Current branch '${current}' does not match delivery branch '${config.branch}'`);
  return current;
}

function existingPrUrl(repoRoot, branch) {
  const result = run("gh", ["pr", "view", branch, "--json", "url", "--jq", ".url"], {
    cwd: repoRoot,
    allowFailure: true,
  });
  return result.status === 0 ? result.stdout.trim() : "";
}

function createOrUpdatePr(context, config, title, bodyPath, draft) {
  const repoRoot = context.repoRoot;
  const existing = existingPrUrl(repoRoot, config.branch);
  if (existing) {
    const editArgs = ["pr", "edit", existing, "--body-file", bodyPath];
    if (title) editArgs.push("--title", title);
    run("gh", editArgs, { cwd: repoRoot });
    return { url: existing, created: false, updated: true };
  }
  const args = [
    "pr",
    "create",
    "--base",
    config.baseBranch,
    "--head",
    config.branch,
    "--title",
    title,
    "--body-file",
    bodyPath,
  ];
  if (draft) args.push("--draft");
  const result = run("gh", args, { cwd: repoRoot });
  const url = result.stdout.trim().split(/\r?\n/).find(line => /^https?:\/\//.test(line.trim())) || result.stdout.trim();
  return { url, created: true, updated: false };
}

function prRefFromOptions(context, options) {
  if (options.pr) return String(options.pr);
  const config = deliveryConfig(context, options);
  const url = existingPrUrl(context.repoRoot, config.branch);
  return url || config.branch;
}

function fetchChecks(context, prRef) {
  const result = run("gh", ["pr", "checks", prRef, "--json", "name,state,link,bucket,workflow,startedAt,completedAt"], {
    cwd: context.repoRoot,
    allowFailure: true,
    maxBuffer: 20 * 1024 * 1024,
  });
  let checks = null;
  try {
    checks = result.stdout.trim() ? JSON.parse(result.stdout) : null;
  } catch {
    checks = null;
  }
  // gh exits 1 for both missing checks and failures, and 8 for pending checks.
  // Only its explicit absence response may substitute for a JSON check list.
  const reportedAbsent = result.status === 1 && /^no checks reported\b/i.test((result.stderr || result.stdout).trim());
  if (reportedAbsent && checks === null) checks = [];
  if (!Array.isArray(checks) || ![0, 1, 8].includes(result.status)
      || (result.status !== 0 && (classifyChecks(checks) === "pass" || (checks.length === 0 && !reportedAbsent)))) {
    throw new Error(`Could not inspect CI checks for ${prRef} (gh exit ${result.status}). Check GitHub access and retry watch-ci.\n${(result.stderr || result.stdout).trim()}`);
  }
  return { checks, noChecks: checks.length === 0, exitCode: result.status, stderr: result.stderr };
}

function classifyChecks(checks) {
  if (!Array.isArray(checks) || checks.length === 0) return "pending";
  const buckets = checks.map(check => String(check.bucket || check.state || "").toLowerCase());
  if (buckets.some(bucket => ["fail", "cancel", "failure", "cancelled"].includes(bucket))) return "fail";
  if (buckets.every(bucket => ["pass", "skipping", "success", "skipped", "neutral"].includes(bucket))) return "pass";
  return "pending";
}

function watchCi(context, options = {}) {
  const config = deliveryConfig(context, options);
  const prRef = prRefFromOptions(context, options);
  const timeoutSeconds = Number.isFinite(Number(options.timeout)) ? Number(options.timeout) : config.ci.timeoutSeconds;
  const intervalSeconds = Math.max(5, Number.isFinite(Number(options.interval)) ? Number(options.interval) : config.ci.intervalSeconds);
  const deadline = Date.now() + timeoutSeconds * 1000;
  let last = fetchChecks(context, prRef);
  let verdict = last.noChecks ? "no-checks" : classifyChecks(last.checks);
  // A push can precede check registration. Absence waits under the same
  // deadline as queued/running checks and never supplies a green verdict.
  while (["pending", "no-checks"].includes(verdict) && Date.now() < deadline) {
    sleepMs(Math.min(intervalSeconds * 1000, Math.max(0, deadline - Date.now())));
    last = fetchChecks(context, prRef);
    verdict = last.noChecks ? "no-checks" : classifyChecks(last.checks);
  }
  return {
    pr: prRef,
    verdict,
    ok: verdict === "pass",
    timedOut: ["pending", "no-checks"].includes(verdict),
    timeoutSeconds,
    intervalSeconds,
    checks: last.checks,
    noChecks: last.noChecks,
    stderr: last.stderr || null,
    note: verdict === "no-checks"
      ? "No CI checks appeared before timeout; confirm the CI workflow is enabled, then rerun watch-ci to keep waiting."
      : verdict === "pending"
        ? "Checks still pending at timeout; rerun watch-ci to keep waiting."
        : null,
  };
}

function ciExitCode(ci) {
  if (!ci || ci.ok) return 0;
  return ci.timedOut ? 3 : 2;
}

function shipLogPath(context) {
  return path.join(context.stateDir, "delivery", "ship-log.jsonl");
}

function deliveryResultPath(context) {
  return path.join(context.stateDir, "delivery", "delivery-result.json");
}

// --- commands -----------------------------------------------------------

function cmdPreflight(options) {
  const context = resolveState(options);
  assertCurrentVerification(context);
  const config = deliveryConfig(context, options);
  const gh = run("gh", ["auth", "status"], { cwd: context.repoRoot, allowFailure: true });
  const bodyPath = options.body ? resolveInput(options.body, context.repoRoot) : defaultBodyPath(context);
  let bodyStatus = "missing";
  if (fs.existsSync(bodyPath)) {
    try {
      validateBodyText(fs.readFileSync(bodyPath, "utf8"), bodyPath);
      bodyStatus = "ready";
    } catch {
      bodyStatus = "draft-unfilled-or-invalid";
    }
  }
  const freshness = verifyDelivery(context);
  const base = baseFreshness(context.repoRoot, config.baseBranch);
  delete context.verifiedDelivery;
  assertCurrentVerification(context);
  process.stdout.write(JSON.stringify({
    ok: true,
    repoRoot: context.repoRoot,
    statePath: toRepoRelative(context.statePath, context.repoRoot),
    verificationReportPath: toRepoRelative(context.reportPath, context.repoRoot),
    delivery: config,
    modeOk: config.mode === "pr",
    deliveryFreshness: freshness,
    baseFreshness: base,
    body: { path: toRepoRelative(bodyPath, context.repoRoot), status: bodyStatus },
    currentBranch: currentBranch(context.repoRoot),
    gitStatus: gitStatus(context.repoRoot),
    stagePlan: verifiedPathPlan(context, config, options),
    ghAuthOk: gh.status === 0,
  }, null, 2) + "\n");
}

function cmdBody(options) {
  const context = resolveState(options);
  assertCurrentVerification(context);
  const output = options.output ? resolveInput(options.output, context.repoRoot) : defaultBodyPath(context);
  if (fs.existsSync(output) && !options.force) {
    throw new Error(`PR body already exists: ${output}. Edit it in place, or pass --force to regenerate the draft (this discards its content).`);
  }
  writeFile(output, buildBodyDraft(context));
  const templateUsed = repoPrTemplate(context.repoRoot)?.path || null;
  process.stdout.write(JSON.stringify({
    ok: true,
    bodyPath: toRepoRelative(output, context.repoRoot),
    resultReport: fs.existsSync(context.resultPath) ? toRepoRelative(context.resultPath, context.repoRoot) : null,
    template: templateUsed,
    next: "Fill every AGENT-FILL marker and delete every template comment, working from verification-report.md and the visible native-agent review notes; keep the folded Verification record block; then run ship.",
  }, null, 2) + "\n");
}

function readDeliveryResult(context) {
  const resultPath = deliveryResultPath(context);
  if (!fs.existsSync(resultPath)) return null;
  let result;
  try {
    result = readJson(resultPath);
  } catch {
    throw new Error(`Local delivery result is not valid JSON: ${resultPath}`);
  }
  return result;
}

function localResult(context, config, freshness, commit, rules) {
  return {
    schema: "hoyeon.prd-delivery-result.v1",
    status: "committed",
    mode: "local",
    recordedAt: new Date().toISOString(),
    verificationReport: {
      path: toRepoRelative(context.reportPath, context.repoRoot),
      status: context.report.status,
      inputFingerprint: context.report.inputFingerprint,
    },
    branch: currentBranch(context.repoRoot),
    implementationHead: commit.commit,
    commit,
    freshness: {
      verified: freshness.ok,
      violations: freshness.violations || [],
    },
    rules,
  };
}

function cmdLocal(options) {
  const context = resolveState(options);
  assertCurrentVerification(context);
  const config = deliveryConfig(context, options);
  if (config.mode !== "local") {
    throw new Error([
      `Delivery mode is '${config.mode}', not 'local'.`,
      "Use PR delivery for a run explicitly configured for PRs, or change the reviewed delivery mode before running local.",
    ].join("\n"));
  }

  const freshness = verifyDelivery(context);
  if (!freshness.ok) {
    throw new Error([
      "Implementation state is not local-delivery-fresh:",
      ...(freshness.violations || []).map(item => `- ${item}`),
      "Return to implement, rerun deterministic verification for the current head, then retry local delivery.",
    ].join("\n"));
  }

  const recorded = readDeliveryResult(context);
  if (recorded) {
    if (recorded.mode !== "local" || recorded.status !== "committed" || !recorded.implementationHead) {
      throw new Error(`Existing delivery result is not a completed local delivery: ${deliveryResultPath(context)}`);
    }
    const head = currentHead(context.repoRoot);
    if (recorded.implementationHead !== head) {
      throw new Error(`Local delivery result points to ${recorded.implementationHead}, but current HEAD is ${head}; reconcile the tree before retrying.`);
    }
    const dirty = gitStatus(context.repoRoot);
    if (dirty) {
      throw new Error(`Local delivery was already recorded at ${head}, but the worktree is dirty. Review or move these changes before retrying:\n${dirty}`);
    }
    process.stdout.write(JSON.stringify({
      ok: true,
      ...recorded,
      alreadyCommitted: true,
      resultPath: toRepoRelative(deliveryResultPath(context), context.repoRoot),
    }, null, 2) + "\n");
    return;
  }

  const overrides = [];
  const rules = runRulesGate(context, options, overrides);
  const commit = verifiedCommit(context, options, true);
  const result = localResult(context, config, freshness, commit, { ...rules, overrides });
  writeFile(deliveryResultPath(context), JSON.stringify(result, null, 2));
  appendJsonl(shipLogPath(context), {
    ts: result.recordedAt,
    event: "local",
    mode: "local",
    implementationHead: result.implementationHead,
    commit: commit.commit,
    created: commit.committed,
    existing: Boolean(commit.existing),
    promotedCheckpoint: Boolean(commit.promotedCheckpoint),
    overrides,
    rules,
  });
  process.stdout.write(JSON.stringify({
    ok: true,
    ...result,
    alreadyCommitted: false,
    resultPath: toRepoRelative(deliveryResultPath(context), context.repoRoot),
  }, null, 2) + "\n");
}

function cmdShip(options) {
  const context = resolveState(options);
  assertCurrentVerification(context);
  const config = deliveryConfig(context, options);
  const overrides = [];

  if (config.mode !== "pr") {
    if (!options["override-mode"]) {
      throw new Error([
        `Delivery mode is '${config.mode}', not 'pr'. PR delivery was not approved for this run.`,
        "Set delivery mode pr at init (PRD-approved), or pass --override-mode --reason \"<verbatim user approval>\" if the user explicitly approved PR delivery now.",
      ].join("\n"));
    }
    overrides.push({ kind: "mode", from: config.mode, reason: requireReason(options, "override-mode") });
  }

  const freshness = verifyDelivery(context);
  if (!freshness.ok) {
    throw new Error([
      "Implementation state is not delivery-fresh:",
      ...(freshness.violations || []).map(item => `- ${item}`),
      "Return to implement and refresh deterministic verification for the current head before delivery.",
    ].join("\n"));
  }

  const base = baseFreshness(context.repoRoot, config.baseBranch);
  delete context.verifiedDelivery;
  assertCurrentVerification(context);
  let mergeQueue = null;
  if (base.fresh === false) {
    let queueProblem = null;
    try {
      if (baseHasMergeQueue(context.repoRoot, base.base)) mergeQueue = { base: base.base, behindBy: base.behindBy };
    } catch (error) {
      queueProblem = error.message;
    }
    if (!mergeQueue) {
      if (!options["allow-stale-base"]) {
        throw new Error([
          `Branch is ${base.behindBy} commit(s) behind origin/${base.base}. Opening the PR now will likely produce a DIRTY merge state and a wasted CI round.`,
          `Merge it in first: git merge origin/${base.base} (origin/${base.base} is already fetched), resolve conflicts, rerun the relevant verification, then rerun ship.`,
          queueProblem
            ? `Could not tell whether origin/${base.base} is protected by a merge queue, which would make this unnecessary: ${queueProblem}`
            : `origin/${base.base} has no merge queue, so the branch has to carry the base before it ships.`,
          "Or pass --allow-stale-base --reason \"<why shipping without merging the base is intended>\".",
        ].join("\n"));
      }
      overrides.push({ kind: "stale-base", behindBy: base.behindBy, base: base.base, reason: requireReason(options, "allow-stale-base") });
    }
  }

  const rulesGate = runRulesGate(context, options, overrides);

  const title = String(options.title || `Ship ${context.state.topicSlug || "PRD implementation"}`);
  const bodyPath = resolveBodyPath(context, options);
  const branch = ensureBranch(context, config);
  const commit = verifiedCommit(context, options);
  run("git", ["push", "-u", "origin", branch], { cwd: context.repoRoot });
  const pr = createOrUpdatePr(context, config, title, bodyPath, Boolean(options.draft));
  const ci = options["no-watch"] ? null : watchCi(context, { ...options, pr: pr.url });
  const ok = !ci || ci.ok;
  const result = {
    ok,
    branch,
    baseBranch: config.baseBranch,
    commit,
    pr,
    bodyPath: toRepoRelative(bodyPath, context.repoRoot),
    overrides,
    mergeQueue,
    rules: rulesGate,
    ci,
  };
  appendJsonl(shipLogPath(context), {
    ts: new Date().toISOString(),
    event: "ship",
    branch,
    commit: commit.commit,
    pr: pr.url,
    prCreated: pr.created,
    prUpdated: Boolean(pr.updated),
    ciVerdict: ci ? ci.verdict : "not-watched",
    overrides,
    mergeQueue,
    rules: rulesGate,
  });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  process.exitCode = ciExitCode(ci);
}

// Learned-invariant gate: changed files are matched against agents/rules
// triggers and each armed check runs before anything is pushed.
// Failures are fail-closed; --skip-rules needs a --reason and lands in the
// ship log like every other override.
function runRulesGate(context, options, overrides) {
  const checkArgs = ["rules", "check"];
  if (options.base) checkArgs.push("--base", String(options.base));
  const result = run("sasu", checkArgs, {
    cwd: context.repoRoot,
    allowFailure: true,
  });
  let report;
  try {
    report = JSON.parse(result.stdout.trim());
  } catch {
    if (options["skip-rules"]) {
      overrides.push({ kind: "rules-unreadable", reason: requireReason(options, "skip-rules") });
      return { ok: false, checked: 0, failures: [], pendingCount: 0, unreadable: true };
    }
    throw new Error(`rules check did not return a readable report:\n${result.stderr || result.stdout}\nFix the malformed rule/report, or pass --skip-rules --reason "<user-approved reason>".`);
  }
  const warnings = [];
  if (report.pending && report.pending.count > 0) {
    warnings.push(`agents/rules/pending/ holds ${report.pending.count} unlanded lesson(s): ${report.pending.items.map(item => item.id).join(", ")}. Land them (write the test or docs) or consciously defer.`);
  }
  for (const manual of report.manualConfirmations || []) {
    warnings.push(`Rule ${manual.id} needs human confirmation before delivery: ${manual.detail}`);
  }
  if (report.failures && report.failures.length > 0) {
    if (!options["skip-rules"]) {
      throw new Error([
        "Learned invariant checks failed for this change set:",
        ...report.failures.map(item => `- ${item.id}: ${item.summary}\n  ${item.detail}`),
        "Fix the violations, or pass --skip-rules --reason \"<why shipping despite a failed invariant is user-approved>\".",
      ].join("\n"));
    }
    overrides.push({ kind: "rules", failures: report.failures.map(item => item.id), reason: requireReason(options, "skip-rules") });
  }
  return {
    ok: report.ok,
    checked: (report.results || []).length,
    failures: (report.failures || []).map(item => item.id),
    pendingCount: report.pending ? report.pending.count : 0,
    warnings,
  };
}

function cmdWatchCi(options) {
  const context = resolveState(options);
  assertCurrentVerification(context);
  const ci = watchCi(context, options);
  appendJsonl(shipLogPath(context), {
    ts: new Date().toISOString(),
    event: "watch-ci",
    pr: ci.pr,
    ciVerdict: ci.verdict,
    timedOut: ci.timedOut,
  });
  process.stdout.write(JSON.stringify(ci, null, 2) + "\n");
  process.exitCode = ciExitCode(ci);
}

function fetchPr(context, prRef) {
  const result = run("gh", [
    "pr", "view", prRef,
    "--json", "number,url,state,isDraft,mergeStateStatus,mergeable,headRefName,headRefOid,baseRefName,statusCheckRollup,mergedAt,mergeCommit",
  ], {
    cwd: context.repoRoot,
    allowFailure: true,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`Could not inspect pull request ${prRef}: ${(result.stderr || result.stdout).trim()}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`Pull request inspection did not return JSON: ${result.stdout}`);
  }
}

function mergeMethod(options) {
  const method = String(options.method || "squash").toLowerCase();
  if (!["squash", "merge", "rebase"].includes(method)) {
    throw new Error(`Unsupported merge method '${method}'. Expected squash, merge, or rebase.`);
  }
  return method;
}

function cmdMerge(options) {
  const context = resolveState(options);
  assertCurrentVerification(context);
  const config = deliveryConfig(context, options);
  const approval = typeof options.approval === "string" ? options.approval.trim() : "";
  if (!approval) {
    throw new Error("merge requires --approval \"<verbatim user approval to merge>\"; PR creation or CI success alone is not merge approval");
  }
  const overrides = [];
  if (config.mode !== "pr") {
    if (!options["override-mode"]) {
      throw new Error([
        `Delivery mode is '${config.mode}', not 'pr'. Merge is not approved for this implementation run.`,
        "Pass --override-mode --reason \"<verbatim user approval>\" only when the user explicitly approved PR delivery after implementation.",
      ].join("\n"));
    }
    overrides.push({ kind: "mode", from: config.mode, reason: requireReason(options, "override-mode") });
  }

  const freshness = verifyDelivery(context);
  if (!freshness.ok) {
    throw new Error([
      "Implementation state is not merge-fresh:",
      ...(freshness.violations || []).map(item => `- ${item}`),
      "Return to implement, rerun deterministic verification for the current head, then ship again.",
    ].join("\n"));
  }
  const base = baseFreshness(context.repoRoot, config.baseBranch);
  delete context.verifiedDelivery;
  assertCurrentVerification(context);
  if (base.fresh !== true && base.fresh !== false) {
    throw new Error(`Could not prove freshness against origin/${base.base}; merge fails closed until the base comparison succeeds.`);
  }
  if (base.fresh === false && !config.premergeCheck) {
    throw new Error(`Branch is ${base.behindBy} commit(s) behind origin/${base.base}; merge origin/${base.base} into the branch, refresh deterministic verification, and re-ship before merge, or configure delivery.premergeCheck.`);
  }
  if (currentBranch(context.repoRoot) !== config.branch) {
    throw new Error(`Current branch '${currentBranch(context.repoRoot)}' does not match delivery branch '${config.branch}'.`);
  }

  const prRef = prRefFromOptions(context, options);
  const pr = fetchPr(context, prRef);
  const headSha = currentHead(context.repoRoot);
  if (pr.state !== "OPEN") throw new Error(`Pull request is '${pr.state}', not OPEN: ${pr.url || prRef}`);
  if (pr.isDraft) throw new Error(`Pull request is still a draft: ${pr.url || prRef}`);
  if (pr.headRefName !== config.branch || pr.baseRefName !== config.baseBranch) {
    throw new Error(`Pull request branch mismatch: expected ${config.branch} -> ${config.baseBranch}, got ${pr.headRefName} -> ${pr.baseRefName}`);
  }
  if (!pr.headRefOid || pr.headRefOid !== headSha) {
    throw new Error(`Pull request head ${pr.headRefOid || "unknown"} does not match local reviewed HEAD ${headSha}; fetch and reconcile before merge.`);
  }
  if (pr.mergeable !== "MERGEABLE") {
    throw new Error(`Pull request mergeability is '${pr.mergeable || "unknown"}', not MERGEABLE: ${pr.url || prRef}`);
  }
  if (["BEHIND", "BLOCKED", "DIRTY", "DRAFT", "UNKNOWN"].includes(String(pr.mergeStateStatus || "UNKNOWN"))) {
    throw new Error(`Pull request merge state is '${pr.mergeStateStatus || "UNKNOWN"}'; resolve it before merge.`);
  }

  const checks = fetchChecks(context, pr.url || prRef);
  const ciVerdict = checks.noChecks ? "no-checks" : classifyChecks(checks.checks);
  if (ciVerdict !== "pass") {
    throw new Error(`Required CI is '${ciVerdict}'. Wait for a pass or return to implement for source fixes before merge.`);
  }
  // The tree is clean by merge time; examine the PR's actual change set.
  const rules = runRulesGate(context, { base: `origin/${deliveryConfig(context, options).baseBranch}` }, []);
  // Last before the merge, so the check answers for the base as it is now.
  const premerge = config.premergeCheck ? runPremergeCheck(context, config.premergeCheck, pr.number, base) : null;
  const method = mergeMethod(options);
  const mergeArgs = ["pr", "merge", pr.url || prRef, `--${method}`, "--match-head-commit", headSha];
  if (options["delete-branch"]) mergeArgs.push("--delete-branch");
  run("gh", mergeArgs, { cwd: context.repoRoot });

  const mergedPr = fetchPr(context, pr.url || prRef);
  if (mergedPr.state !== "MERGED") {
    throw new Error(`GitHub did not report the pull request as MERGED after the merge command: ${mergedPr.state || "unknown"}`);
  }
  const result = {
    schema: "hoyeon.prd-delivery-result.v1",
    status: "merged",
    recordedAt: new Date().toISOString(),
    approval,
    verificationReport: {
      path: toRepoRelative(context.reportPath, context.repoRoot),
      status: context.report.status,
    },
    branch: config.branch,
    baseBranch: config.baseBranch,
    implementationHead: headSha,
    pr: {
      number: mergedPr.number,
      url: mergedPr.url,
      mergedAt: mergedPr.mergedAt || null,
    },
    ci: {
      verdict: ciVerdict,
      checks: checks.checks || [],
      noChecks: checks.noChecks,
    },
    rules,
    overrides,
    premerge,
    merge: {
      method,
      commit: mergedPr.mergeCommit && mergedPr.mergeCommit.oid ? mergedPr.mergeCommit.oid : null,
      matchedHeadCommit: headSha,
    },
  };
  writeFile(deliveryResultPath(context), JSON.stringify(result, null, 2));
  appendJsonl(shipLogPath(context), {
    ts: result.recordedAt,
    event: "merge",
    pr: result.pr.url,
    ciVerdict,
    method,
    implementationHead: headSha,
    mergeCommit: result.merge.commit,
    approval,
    overrides,
    premerge,
  });
  const output = {
    ok: true,
    ...result,
    resultPath: toRepoRelative(deliveryResultPath(context), context.repoRoot),
  };
  process.stdout.write(JSON.stringify(output, null, 2) + "\n");
}

function cmdStatus(options) {
  const context = resolveState(options);
  const config = deliveryConfig(context, options);
  if (config.mode === "local") {
    process.stdout.write(JSON.stringify({
      ok: true,
      delivery: config,
      currentBranch: currentBranch(context.repoRoot),
      gitStatus: gitStatus(context.repoRoot),
      pr: null,
      deliveryResult: readDeliveryResult(context),
      error: null,
    }, null, 2) + "\n");
    return;
  }
  const prRef = prRefFromOptions(context, options);
  const pr = run("gh", ["pr", "view", prRef, "--json", "number,url,state,isDraft,mergeStateStatus,headRefName,baseRefName,statusCheckRollup"], {
    cwd: context.repoRoot,
    allowFailure: true,
    maxBuffer: 20 * 1024 * 1024,
  });
  let prJson = null;
  try {
    prJson = pr.stdout.trim() ? JSON.parse(pr.stdout) : null;
  } catch {
    prJson = null;
  }
  process.stdout.write(JSON.stringify({
    ok: pr.status === 0,
    delivery: config,
    currentBranch: currentBranch(context.repoRoot),
    gitStatus: gitStatus(context.repoRoot),
    pr: prJson,
    deliveryResult: fs.existsSync(deliveryResultPath(context)) ? readJson(deliveryResultPath(context)) : null,
    error: pr.status === 0 ? null : pr.stderr,
  }, null, 2) + "\n");
  if (pr.status !== 0) process.exitCode = 2;
}

main();
