import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CLI, makeProject } from "./implement-fixture.mjs";
import { requireRealHide } from "./hide-binary.mjs";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const commandRunner = fileURLToPath(new URL("./native-agent-command.cjs", import.meta.url));
export async function waitFor(predicate, label, timeout = 10_000) {
  const deadline = Date.now() + timeout; let observed;
  while (Date.now() < deadline) { observed = await predicate(); if (observed) return observed; await delay(50); }
  throw new Error(`native fixture timed out: ${label}`);
}
function childExited(child) { return child.exitCode !== null || child.signalCode !== null; }
async function endChild(child, label) {
  if (!child || childExited(child)) return;
  child.kill("SIGTERM");
  try { await waitFor(() => childExited(child), `${label} SIGTERM exit`, 5000); }
  catch { child.kill("SIGKILL"); await waitFor(() => childExited(child), `${label} SIGKILL exit`, 5000); }
}
/** The name a pane's files carry: its id with `:` as `-`, as the provider writes them. */
export const paneFile = (pane) => pane.replaceAll(":", "-");
function running(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

/**
 * The daemon's own WebSocket, held open for the whole run as Hide's window holds
 * it: the fixture sends the events the window sends and reads the state it reads,
 * as Hide's journey (`scripts/agent_journey/daemon.py`) and web e2e fixture do.
 */
async function connectDaemon(stateDir) {
  const { port, token } = JSON.parse(fs.readFileSync(path.join(stateDir, "hided.json"), "utf8"));
  const origin = `http://127.0.0.1:${port}`;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { origin } });
  let rest = null, closed = null; const refusals = [];
  const ended = new Promise((resolve) => ws.addEventListener("close", resolve));
  await new Promise((resolve, reject) => {
    ws.onerror = () => reject(new Error("the private hided connection failed"));
    ws.onclose = () => { closed = new Error("the private hided connection closed"); reject(closed); };
    ws.onopen = () => ws.send(JSON.stringify({ token, schema_version: 2, client_kind: "web" }));
    ws.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      const frame = JSON.parse(event.data);
      if (frame.type === "error") refusals.push(frame.message ?? JSON.stringify(frame.payload));
      if (frame.type === "snapshot" && frame.payload?.rest) { rest = frame.payload.rest; resolve(); }
      else if (frame.type === "delta" && frame.payload?.rest && rest) rest = { ...rest, ...frame.payload.rest };
    };
  });
  return {
    send(kind, payload) {
      if (closed) throw closed;
      if (refusals.length) throw new Error(`private hided refused an event: ${refusals.join("; ")}`);
      ws.send(JSON.stringify({ schema_version: 2, kind, payload }));
    },
    rest: () => { if (refusals.length) throw new Error(`private hided refused an event: ${refusals.join("; ")}`); return rest; },
    close: async () => { if (closed) return; ws.close(); await Promise.race([ended, delay(5000)]); },
  };
}

/** Unix native provider, the same process-based attestation boundary as Hide's fixture. */
const provider = String.raw`#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <unistd.h>
#include <signal.h>
#include <termios.h>
#include <time.h>
#include <sys/select.h>
#include <sys/wait.h>
#include <fcntl.h>
static volatile sig_atomic_t stopping = 0;
static void stop_runner(int value) { stopping = value; }
static long long now_ms(void) { struct timespec t; if(clock_gettime(CLOCK_MONOTONIC,&t)) exit(1); return (long long)t.tv_sec*1000+t.tv_nsec/1000000; }
static int run_child(char *const args[], long long budget) {
  pid_t child=fork(); if(child<0) return 1;
  if(!child) { if(setpgid(0,0)) _exit(1); execv(args[0],args); _exit(1); }
  long long deadline=now_ms()+budget; int status=0,killed=0;
  for(;;) {
    pid_t waited=waitpid(child,&status,WNOHANG);
    if(waited==child) break;
    if(waited<0 && errno!=EINTR) { kill(-child,SIGKILL); kill(child,SIGKILL); exit(1); }
    if((!killed && stopping) || now_ms()>=deadline) { if(killed) exit(1); kill(-child,SIGKILL); kill(child,SIGKILL); killed=1; deadline=now_ms()+5000; }
    struct timespec pause={0,10000000}; nanosleep(&pause,NULL);
  }
  kill(-child,SIGKILL);
  return !killed && WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
/* Written whole by a rename, so a reader never sees it half made. */
static int publish(const char *name, const char *text, size_t size) {
  char staged[4200]; snprintf(staged,sizeof staged,"%s.pending",name);
  int out=open(staged,O_WRONLY|O_CREAT|O_TRUNC,0600); if(out<0) return 1;
  if(write(out,text,size)!=(ssize_t)size) { close(out); return 1; }
  if(close(out)) return 1;
  return rename(staged,name)!=0;
}
/* Claude Code's composer box, which Hide reads as the agent being ready for input. */
static void composer(void) { printf("\r\n────────────────\r\n❯ \r\n────────────────\r\n"); fflush(stdout); }
`;

export async function nativeHideFixture(t) {
  const candidate = requireRealHide();
  const runRoot = path.join(repository, "agents/runs/native-hide", `native-${crypto.randomUUID()}`);
  fs.mkdirSync(runRoot, { recursive: true, mode: 0o700 });
  // The daemon keeps its sockets in its state folder, which needs the operating system's short socket namespace.
  const ipc = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "snh-")));
  const home = path.join(runRoot, "home"), bin = path.join(runRoot, "bin"), commands = path.join(runRoot, "commands");
  for (const directory of [home, bin, commands]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const root = fs.realpathSync(makeProject());
  fs.writeFileSync(path.join(root, "agents/config.json"), JSON.stringify({ worktree: { enabled: false } }));
  fs.writeFileSync(path.join(home, ".zshrc"), "PS1='fixture %# '\n");
  const state = path.join(ipc, "hide");
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(HERDR_|HIDE_|HCOORD_|CLAUDE|CODEX_|SASU_)/.test(key)) delete env[key];
  Object.assign(env, { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_STATE_HOME: path.join(home, ".state"), XDG_CACHE_HOME: path.join(home, ".cache"), CODEX_HOME: path.join(home, ".codex"), SHELL: "/bin/zsh", PATH: [bin, candidate.resources, path.dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter), skip_global_compinit: "1",
    // A private daemon: its own state and port, no window opened, no Tailscale and no other Hide reached.
    HIDE_STATE_DIR: state, HIDE_PORT: "0", HIDE_KEEP_ALIVE: "1", HIDE_OPEN_COMMAND: "/usr/bin/true", HIDE_TAILSCALE_BIN: path.join(home, "absent-tailscale"), HIDE_PEER_DIRECT: "127.0.0.1:0" });
  const source = path.join(runRoot, "provider.c");
  fs.writeFileSync(source, `${provider}\nstatic const char *hooks=${JSON.stringify(candidate.hooks)}, *node=${JSON.stringify(process.execPath)}, *runner=${JSON.stringify(commandRunner)}, *directory=${JSON.stringify(commands)};
int main(int argc,char **argv) {
  if(argc>1 && !strcmp(argv[1],"--version")) { puts("fixture"); return 0; }
  if(argc>1 && !strcmp(argv[1],"auth")) { puts("{\\"loggedIn\\":true}"); return 0; }
  for(int i=1;i<argc;i++) if(!strcmp(argv[i],"--json-schema") || !strcmp(argv[i],"-p") || !strcmp(argv[i],"--print")) return 1;
  signal(SIGTERM,stop_runner); signal(SIGHUP,stop_runner); signal(SIGINT,stop_runner);
  const char *pane=getenv("HIDE_PANE_ID"); if(!pane || !*pane || strlen(pane)>200) return 1;
  /* A pane id such as h1:p2 names its files as h1-p2, a name every file system and artifact store keeps. */
  char stem[256]; snprintf(stem,sizeof stem,"%s",pane); for(char *c=stem;*c;c++) if(*c==':') *c='-';
  char args_path[4096]; snprintf(args_path,sizeof args_path,"%s/%s.argv",directory,stem);
  int args_log=open(args_path,O_WRONLY|O_CREAT|O_TRUNC,0600); if(args_log<0) return 1;
  for(int i=1;i<argc;i++) if(write(args_log,argv[i],strlen(argv[i])+1)!=(ssize_t)(strlen(argv[i])+1)) return 1;
  close(args_log);
  char session[80]; snprintf(session,sizeof session,"fixture-%d",getpid()); setenv("CLAUDE_SESSION_ID",session,1);
  char report_log[4096]; snprintf(report_log,sizeof report_log,"%s/%s.session-report",directory,stem);
  char *report[]={(char*)node,(char*)runner,"--session-start",(char*)hooks,session,report_log,NULL};
  if(run_child(report,20000)) return 1;
  char session_path[4096], identity[512]; snprintf(session_path,sizeof session_path,"%s/%s.session",directory,stem);
  snprintf(identity,sizeof identity,"%s\\n%s",pane,session);
  if(publish(session_path,identity,strlen(identity))) return 1;
  struct termios raw; if(tcgetattr(0,&raw)) return 1; raw.c_lflag &= ~(ICANON|ECHO|IEXTEN); raw.c_cc[VMIN]=1; raw.c_cc[VTIME]=0; if(tcsetattr(0,TCSANOW,&raw)) return 1;
  char request[4096], log_path[4096]; snprintf(request,sizeof request,"%s/%s.json",directory,stem); snprintf(log_path,sizeof log_path,"%s/%s.pty",directory,stem);
  int log=open(log_path,O_WRONLY|O_CREAT|O_APPEND,0600); if(log<0) return 1;
  printf("\\r\\nClaude Code fixture\\r\\nclaude fixture ready\\r\\n"); composer();
  while(!stopping) {
    if(access(request,F_OK)==0) { char *command[]={(char*)node,(char*)runner,request,NULL}; run_child(command,70000); unlink(request); composer(); }
    fd_set input; FD_ZERO(&input); FD_SET(0,&input); struct timeval timeout={0,50000};
    int ready=select(1,&input,NULL,NULL,&timeout); if(ready<0 && errno!=EINTR) return 1;
    if(ready>0) {
      char bytes[16384]; ssize_t n=read(0,bytes,sizeof bytes); if(n<=0) break; if(write(log,bytes,(size_t)n)!=n) return 1;
      /* A submitted line, such as Hide's doorbell, leaves an empty composer, as Hide's own stand-in draws it. */
      if(memchr(bytes,'\\r',(size_t)n) || memchr(bytes,'\\n',(size_t)n)) composer();
    }
  }
  close(log); return 0;
}
`);
  let daemon = null, control = null;
  // Each provider's pane and native session, as it published them once Hide took its SessionStart.
  const sessions = () => new Map(fs.readdirSync(commands).filter((name) => name.endsWith(".session"))
    .map((name) => fs.readFileSync(path.join(commands, name), "utf8").split("\n")));
  // The holders and pane programs the private daemon's node recorded, by pid.
  const recorded = () => {
    const folder = path.join(state, "holders/records");
    if (!fs.existsSync(folder)) return [];
    return fs.readdirSync(folder).filter((name) => name.endsWith(".json")).flatMap((name) => {
      const record = JSON.parse(fs.readFileSync(path.join(folder, name), "utf8"));
      return ["holder", "program"].map((key) => record[key]?.pid).filter(Number.isInteger);
    });
  };
  // What a failed wait reports: the private daemon's newest log lines and every session report.
  const diagnose = () => {
    const daemonLog = path.join(runRoot, "hided.log");
    const tail = fs.existsSync(daemonLog) ? fs.readFileSync(daemonLog, "utf8").slice(-6000) : "";
    const reports = fs.readdirSync(commands).filter((name) => name.endsWith(".session-report")).map((name) => `${name}: ${fs.readFileSync(path.join(commands, name), "utf8")}`);
    return `\n--- session reports\n${reports.join("\n")}\n--- hided.log tail\n${tail}`;
  };
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return; cleaned = true;
    await control?.close();
    const owned = new Set([...recorded(), ...[...sessions().values()].map((session) => Number(session.slice("fixture-".length)))]);
    if (daemon && !childExited(daemon)) spawnSync(candidate.hide, ["stop"], { env, encoding: "utf8", timeout: 15_000 });
    await endChild(daemon, "private hided");
    assert.ok(!daemon || childExited(daemon));
    // Pane holders outlive a daemon by design; this run's are ended by the pids their node recorded.
    for (const pid of recorded()) owned.add(pid);
    for (const pid of owned) if (running(pid)) process.kill(pid, "SIGTERM");
    try { await waitFor(() => [...owned].every((pid) => !running(pid)), "owned holders and providers exit", 5000); }
    catch { for (const pid of owned) if (running(pid)) process.kill(pid, "SIGKILL"); await waitFor(() => [...owned].every((pid) => !running(pid)), "owned holders and providers SIGKILL exit", 5000); }
    fs.rmSync(ipc, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true });
    fs.writeFileSync(path.join(runRoot, "cleanup.json"), JSON.stringify({ daemonExited: true, ownedExited: true, ownedCount: owned.size, stateRemoved: !fs.existsSync(ipc) }) + "\n");
  };
  t.after(cleanup);
  const compiled = spawnSync("cc", ["-O2", source, "-o", path.join(bin, "claude")], { encoding: "utf8", timeout: 20_000 });
  assert.equal(compiled.status, 0, compiled.stderr);
  const log = fs.openSync(path.join(runRoot, "hided.log"), "a", 0o600);
  daemon = spawn(candidate.hided, [], { cwd: home, env, stdio: ["ignore", log, log] }); fs.closeSync(log);
  daemon.once("error", () => {});
  await waitFor(async () => {
    if (childExited(daemon)) throw new Error(`private hided exited; inspect ${path.join(runRoot, "hided.log")}`);
    try { const record = JSON.parse(fs.readFileSync(path.join(state, "hided.json"), "utf8")); return (await fetch(`http://127.0.0.1:${record.port}/health`)).ok; } catch { return false; }
  }, "private hided health", 30_000);
  control = await connectDaemon(state);
  // The project outside the private HOME carries the confirmation Add project sends once the operator gave it.
  control.send("create_workspace", { path: root, label: "sasu-native", initialize_git: false, confirmed_outside_home: root });
  await waitFor(() => (control.rest()?.navigator?.workspaces ?? []).some((workspace) => workspace.path === root || (workspace.checkouts ?? []).some((checkout) => checkout.path === root)), "private project registered", 20_000)
    .catch((error) => { throw new Error(`${error.message}\n${JSON.stringify(control.rest()?.navigator ?? null).slice(0, 2000)}${diagnose()}`); });

  const command = async (pane, binary, argv, options = {}) => {
    assert.match(sessions().get(pane) ?? "", /^fixture-\d+$/, "only this private fixture's native provider may run commands");
    const id = crypto.randomUUID(), request = path.join(commands, `${paneFile(pane)}.json`), response = path.join(commands, `${id}.response.json`);
    assert.equal(fs.existsSync(request), false, "one command at a time per real pane");
    fs.writeFileSync(`${request}.pending`, JSON.stringify({ binary, argv, cwd: root, response, ...options })); fs.renameSync(`${request}.pending`, request);
    await waitFor(() => fs.existsSync(response), `native ${argv.slice(0, 2).join(" ")} response`, 75_000);
    await waitFor(() => !fs.existsSync(request), "native command completion");
    const result = JSON.parse(fs.readFileSync(response, "utf8"));
    try { result.json = JSON.parse(result.stdout); } catch { result.json = null; }
    result.text = result.stdout + result.stderr; return result;
  };
  // An Observer is an agent the operator starts in the project from Hide's window.
  const startObserver = async (name) => {
    const before = sessions();
    control.send("agent_start_in_checkout", { checkout_path: root, provider: "claude", request_id: `sasu-native-${name}` });
    const [pane, session] = await waitFor(() => [...sessions()].find(([pane]) => !before.has(pane)), `${name} native session`, 30_000)
      .catch((error) => { throw new Error(`${error.message}${diagnose()}`); });
    control.send("terminal_viewport", { pane_id: pane, cols: 120, rows: 40, new_view: true });
    control.send("terminal_resize", { pane_id: pane, cols: 120, rows: 40 });
    // A pane agent the operator started registers itself once, as the old fixture's did.
    const registered = await command(pane, candidate.hide, ["agent", "register", "--host-scope", path.join(state, "engine"),
      "--session", session, "--instance", pane, "--name", name, "--pane", pane, "--project", root, "--json"]);
    assert.equal(registered.json?.ok, true, `${registered.text}${diagnose()}`);
    const shown = await command(pane, candidate.hide, ["agent", "show", "here", "--json"]);
    assert.equal(shown.json?.value?.session, session, shown.text);
    return pane;
  };
  // A command typed into the project's plain shell pane, the one Hide opened with the project, which runs no agent.
  const inShell = async (argv) => {
    const panes = [];
    const walk = (node) => { if (!node) return; if (node.type === "pane") panes.push(node.pane_id); else { walk(node.first); walk(node.second); } };
    for (const layout of control.rest()?.pane_layouts ?? []) walk(layout.root);
    const pane = panes.find((id) => !sessions().has(id));
    assert.ok(pane, `a plain shell pane among ${JSON.stringify(panes)}`);
    const id = crypto.randomUUID(), out = path.join(commands, `${id}.out`), err = path.join(commands, `${id}.err`), status = path.join(commands, `${id}.status`);
    const quote = (word) => `'${String(word).replaceAll("'", "'\\''")}'`;
    const line = `cd ${quote(root)} && ${argv.map(quote).join(" ")} > ${quote(out)} 2> ${quote(err)}; echo $? > ${quote(`${status}.pending`)} && mv ${quote(`${status}.pending`)} ${quote(status)}\r`;
    control.send("key", { pane_id: pane, bytes_base64: Buffer.from(line, "utf8").toString("base64") });
    await waitFor(() => fs.existsSync(status), `shell pane ${pane} ran ${argv.slice(0, 3).join(" ")}`, 30_000);
    const stdout = fs.readFileSync(out, "utf8"), stderr = fs.readFileSync(err, "utf8");
    return { pane, status: Number(fs.readFileSync(status, "utf8").trim()), stdout, stderr, text: stdout + stderr };
  };
  return { root, home, runRoot, candidate, cleanup, startObserver, command, diagnose, inShell,
    /** The native session the provider in `pane` reported to Hide. */
    session: (pane) => sessions().get(pane),
    /** The agent in `pane` answered `prompt` and ended its turn, as its session file records it. */
    finishTurn: (pane, prompt) => command(pane, process.execPath, [commandRunner, "--turn", sessions().get(pane), prompt]),
    sasu: (pane, argv, options) => command(pane, process.execPath, [CLI, ...argv, "--json"], options),
    hide: (pane, argv) => command(pane, candidate.hide, argv),
  };
}
