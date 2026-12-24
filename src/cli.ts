#!/usr/bin/env node
/**
 * The command line: `node src/cli.ts <verb> ...`.
 *
 * Each area of the tool exports its verbs; this file dispatches on the first
 * word. The journal's verbs arrive as a record of synchronous commands over an
 * `Io`; the lifecycle's verbs are dispatched below them.
 *
 *   coherence lexicon                 print the compact lexicon the hook injects
 *   coherence lexicon --json          print the parsed lexicon model
 *   coherence lexicon --check [paths] run the lexicon check (--json for the report as JSON)
 *   coherence spec --check [root]      every component, its invariants with state, every problem
 *   coherence spec --json [root]       the spec model
 *   coherence scaffold component | invariant   the complete shape, cheapest to produce
 *   coherence run [--session --agent]  the chokepoint check and the totality oracle pass, appended as one run
 *   coherence run --status             the latest verdict per enforcement, a view over every run
 *   coherence refute <component>/<name> --broke "<what you changed>"   the totality oracle with the break staged; it must fail
 *   coherence serve                    the warm language server for this project
 *   coherence query <question> ...     the agent query: what Scope shows a human, as plain text
 *   coherence scope [--no-open]        open the live Scope reading from the warm server; --snapshot [--out <file>] writes one file
 *   coherence hook <event>             answer one harness event (event JSON on stdin)
 *   coherence hook-antigravity <event> answer one Antigravity CLI event in its own shape (antigravity.ts)
 *   coherence hook-serve [--socket]    the warm hook process: answer events as JSON lines on stdin, and over a Unix socket (hook-serve.ts)
 *   coherence hooks install --host <host>           merge one entry per event into the agent host's settings
 *   coherence hooks uninstall --host <host>         remove exactly those entries; every other hook stays
 *   coherence hooks --check --host <host>           exit 1 with each event's drift from what install would write
 *   coherence hooks status             the wiring per agent host and what each event delivers for this project
 *   coherence ci install --host github --mode fail|comment [--write]   the workflow that runs Coherence on every pull request (ci.ts)
 *   coherence ci report --session <id> [--base <commit>]   the pull request report as Markdown (ci-report.ts)
 *   coherence telemetry on | off | status | show | reset-id   opt-in fleet telemetry (telemetry.ts)
 *   coherence version (--version, -v)  the running version, where it is, and the newest published one (version.ts)
 *   coherence help (--help, -h)        this usage, on stdout
 *   coherence decide | retract | conjecture | ... | journal   (see JOURNAL_USAGE)
 *   coherence work create | move | close | owner | inspect   (see WORK_USAGE)
 *
 * Exit codes: the check exits 1 with findings and 0 without; a hook exits 2
 * to refuse a stop, with the reason on stderr.
 */

// First, before any other module loads: every spawn this process makes is counted from here on (core/work-meter.ts via core/index.ts).
import "./core/index.ts";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isCoherenceItself, PACKAGE_NAME, type Io } from "./core/index.ts";
import {
  clashText,
  deliveredText,
  lastNamed,
  loadProjectLexicons,
  renderCompact,
  renderCompactWithin,
  tokenEstimate,
} from "./lexicon/index.ts";
import type { HookResult } from "./lifecycle/hook.ts";
import type { Host } from "./lifecycle/hosts.ts";
import { projectRoot } from "./lifecycle/project.ts";
import type { SettingsRoot } from "./lifecycle/install.ts";
import type { ModStep } from "./lifecycle/mod-install.ts";
import { keepAttributes, keepIgnore, STATE_DIR } from "./lifecycle/state-files.ts";
import { registryOf } from "./adapters/project-config.ts";
import { reachNote, refreshLatest, startUpdateCheck, versionText } from "./lifecycle/version.ts";

/** Journal verbs audited to never invoke loadSpecModel/tree-sitter; every other journal verb (including any new one) defaults to starting parsers. */
const PARSE_FREE_JOURNAL_VERBS: ReadonlySet<string> = new Set([
  "acknowledge",
  "classify",
  "conjecture",
  "dismiss",
  "escalate",
  "experiment",
  "journal",
  "retract",
  "unable",
  "work",
]);

/** Start the tree-sitter parser runtime lazily, only for commands that parse source trees. */
async function ensureParsers(): Promise<void> {
  const { startParsers } = await import("./plugins/syntax-trees.ts");
  await startParsers();
}

/** Symbol set once a hook command has loaded hook modules and is entering runHook, so self-hook never re-runs side effects. */
const SELF_HOOK_ENTERED = Symbol.for("coherence.self-hook.entered");

// Each verb loads its own modules when it runs: a hook pays for the hook alone, never for every command the binary knows.
async function usage(): Promise<string> {
  const [{ LEXICON_WORK_USAGE }, { SPEC_USAGE }, { SCAFFOLD_USAGE }, { ENFORCEMENT_USAGE }, { ECONOMY_USAGE }, { BOUNDARIES_USAGE }, { QUERY_USAGE }, { MIRRORS_ADVICE_USAGE }, { SCOPE_USAGE }, { HOOK_EVENTS, ANTIGRAVITY_EVENTS }, { HOSTS }, { CI_USAGE }, { TELEMETRY_USAGE }, { JOURNAL_USAGE }] = await Promise.all([
    import("./lexicon/work.ts"),
    import("./spec/cli.ts"),
    import("./scaffold/cli.ts"),
    import("./enforcement/cli.ts"),
    import("./economy/cli.ts"),
    import("./economy/boundaries.ts"),
    import("./readings/query/cli.ts"),
    import("./readings/mirrors/advice-cli.ts"),
    import("./readings/scope/cli.ts"),
    import("./lifecycle/hook-events.ts"),
    import("./lifecycle/hosts.ts"),
    import("./lifecycle/ci.ts"),
    import("./lifecycle/telemetry-cli.ts"),
    import("./journal/cli.ts"),
  ]);
  return `usage:
${LEXICON_WORK_USAGE}
  coherence lexicon [--json]
  coherence lexicon --check [--json] [paths...]
${SPEC_USAGE}
${SCAFFOLD_USAGE}
${ENFORCEMENT_USAGE}
${ECONOMY_USAGE}
${BOUNDARIES_USAGE}
${MIRRORS_ADVICE_USAGE}
${QUERY_USAGE}
${SCOPE_USAGE}
  coherence plugin eject <name> [--to <dir>]   copy a bundled plugin's source and its check.json into the project (coherence-plugins/<name> by default) and point the config's plugins at the copy, which then answers in the bundled plugin's place
  coherence plugin compare   every language plugin's reading of the reference project side by side (the bundled ones and the project's), each relation one row, each plugin that reads one another way named; exit 1 when any does
  coherence plugin calibrate [--files <n>]   hold each language's text reading to its language server over the project's first n source files (200): the declarations the server reports too, those it does not (misreads), and what the server reports that the reading leaves out, by kind
  coherence plugin shapes   count each shape of import the project's code takes (named, renamed, glob, whole module, spans lines, inside a block), through its languages' parsers, beside the plugin's check projects; a shape the project writes and no check project holds is named untested
  coherence plugin check <plugin>   hold a plugin, bundled by name or a folder, to what every language plugin owes (file rule, declarations, references, a chokepoint graded) over its check.json's project; pass or fail per duty, exit 1 unless all pass
  coherence adopt <folder>   list the folder in the registry (projects in coherence.config.json at the repository top), creating it when absent
  coherence hook <${HOOK_EVENTS.join("|")}>
  coherence hook-antigravity <${ANTIGRAVITY_EVENTS.join("|")}>
  coherence hook-serve [--socket]   the warm hook process: {"op":"hook","event":...,"input":...} per line on stdin; --socket also over HTTP on a Unix socket
  coherence hooks install --host <${HOSTS.join("|")}> [--command "<prefix>"] [--local]   --local: the host's personal settings (.claude/settings.local.json), never committed
  coherence hooks install --host claude --mod [--shared]   Claude Code only: Coherence's mod answers every event through one warm process per session, in place of your personal settings hooks; --shared: for the whole team, in the committed settings, in place of the committed hooks
  coherence hooks uninstall --host <${HOSTS.join("|")}>   removes the mod too
  coherence hooks --check --host <${HOSTS.join("|")}> [--command "<prefix>"] [--local]
  coherence hooks status
${CI_USAGE}
${TELEMETRY_USAGE}
  coherence version   (or --version, -v) the running version and where it is, the newest published one, and when the registry was last asked
  coherence help      (or --help, -h) this usage
${JOURNAL_USAGE}
`;
}

/**
 * Where one call of the command line reads and writes: its output streams,
 * its input, the folder it runs in and its environment. The binary hands it
 * the process's own (below); the in-process harness (lifecycle/cli-harness.ts)
 * hands it buffers, so a test runs a command without paying Node's start and
 * Coherence's load once per call.
 */
export interface CommandCall {
  stdout: CommandOutput;
  stderr: CommandOutput;
  stdin: NodeJS.ReadableStream;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** When the call began, in epoch milliseconds: what a hook's latency is measured from. The binary's is its process start. */
  startedAt: number;
}

/** An output stream as a command writes it: process.stdout and process.stderr are ones. */
export interface CommandOutput {
  write(text: string, done?: (error?: Error | null) => void): boolean;
  once?(event: "error", listener: (error: Error) => void): unknown;
}

/**
 * A command that ends the call at once with a code: a usage error, or what a
 * command threw. The binary exits the process there, as it always has; an
 * in-process call returns the code with the message on its stderr.
 */
export class CommandExit extends Error {
  readonly code: number;
  readonly withUsage: boolean;
  constructor(code: number, message: string, withUsage = false) {
    super(message);
    this.code = code;
    this.withUsage = withUsage;
  }
}

function fail(message: string, code = 64): never {
  throw new CommandExit(code, message);
}

/** A usage error; main appends the usage, which loads every verb's, so only an error pays for it. */
function failWithUsage(message = ""): never {
  throw new CommandExit(64, message, true);
}

/** What a call that ended at once prints on stderr, and its exit code: a CommandExit's own, 70 (EX_SOFTWARE) for anything else thrown. */
export function endedAt(error: unknown): { code: number; text: string } {
  const exit = error instanceof CommandExit ? error : new CommandExit(70, error instanceof Error ? error.message : String(error));
  return { code: exit.code, text: exit.message.endsWith("\n") ? exit.message : `${exit.message}\n` };
}

interface Parsed {
  flags: Map<string, string | true>;
  positionals: string[];
}

/** `--flag`, `--flag value`, `--flag=value`, and positionals, in any order. */
function parse(args: string[], valued: Set<string>): Parsed {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      continue;
    }
    const name = arg.slice(2);
    if (valued.has(name) && i + 1 < args.length) {
      flags.set(name, args[++i]!);
    } else {
      flags.set(name, true);
    }
  }
  return { flags, positionals };
}

/**
 * The command prefix a hook entry uses to reach this CLI. Paths are relative
 * to the project root, which is where both hosts run hooks; Claude Code also
 * names it in CLAUDE_PROJECT_DIR, honored when set. Coherence's own checkout
 * runs its own source; an adopter's hook locates Coherence outside the
 * project and fails softly when it is not there (LOCATED_PREFIX), never
 * through npx, which would fetch a stranger's package of the same name.
 */
async function defaultCommand(root: string, sub = "", local = false, host: Host = "claude"): Promise<string> {
  const personal = local ? ' && [ ! -f "$dir/.claude/settings.local.json" ]' : "";
  const start = host === "antigravity" ? "$PWD" : "\${CLAUDE_PROJECT_DIR:-$PWD}";
  const stops = host === "antigravity" ? ' [ ! -f "$dir/.agents/hooks.json" ]' : ` [ ! -f "$dir/.claude/settings.json" ]${personal} && [ ! -f "$dir/.codex/hooks.json" ]`;
  const dir = `$(dir="${start}"; while [ "$dir" != "/" ] &&${stops}; do dir=$(dirname "$dir"); done; printf "%s" "$dir")`;
  if (await isCoherenceItself(root)) {
    const entry = `$(dir="${start}"; while [ "$dir" != "/" ] &&${stops}; do dir=$(dirname "$dir"); done; if [ -f "$dir/src/lifecycle/self-hook.ts" ]; then printf "%s/src/lifecycle/self-hook.ts" "$dir"; else printf "%s/src/cli.ts" "$dir"; fi)`;
    return `node "${entry}"`;
  }
  const { locatedPrefix } = await import("./lifecycle/install.ts");
  return locatedPrefix(sub, local, host);
}

/** The cli running this command, as the located command would name it once resolved: an installed package, a checkout, or Coherence's own source. */
const THIS_CLI = realpathSync(fileURLToPath(import.meta.url));

/** After an adopter's install: say which Coherence the hooks will find, named as the session start names it, or how to make them find it. */
async function locateNote(call: CommandCall, root: string, sub = ""): Promise<string> {
  const { locate } = await import("./lifecycle/install.ts");
  const found = locate(root, call.env, sub);
  if (found === null) return "";
  const reached = reachNote(root, found === undefined ? undefined : realpathSync(found), THIS_CLI);
  if (reached !== undefined) return reached;
  return (
    `note: the hooks cannot find Coherence from here; they run the project's installed ${PACKAGE_NAME}.\n` +
    `  Run npm install -D ${PACKAGE_NAME} (or pnpm add -D, yarn add -D, bun add -d) in the project, or its install if package.json already lists it. Until then each session start tells the agent it is missing, and the other events do nothing.\n`
  );
}

async function lexiconCommand(call: CommandCall, args: string[], root: string): Promise<number> {
  const io: Io = {
    cwd: root,
    out: (line) => call.stdout.write(line + "\n"),
    err: (line) => call.stderr.write(line + "\n"),
  };
  const { lexiconWorkCommand } = await import("./lexicon/work.ts");
  if (args[0] === "--help") return lexiconWorkCommand(["help"], io);
  if (args[0] && !args[0].startsWith("--")) return lexiconWorkCommand(args, io);
  const { flags, positionals } = parse(args, new Set());
  const unknown = [...flags.keys()].find((flag) => flag !== "check" && flag !== "json");
  if (unknown !== undefined) {
    call.stderr.write(`lexicon: unknown flag --${unknown}\n`);
    return 1;
  }
  const { coherence, project, clashes = [] } = await loadProjectLexicons(root);
  // A plugin concept another layer already names stays out of the stack until the project settles it: said here, as spec --check says it.
  for (const clash of clashes) call.stderr.write(`lexicon stack: ${clashText(clash)}\n`);
  if (flags.has("check")) {
    const { formatReport, hasFindings, runCheck } = await import("./lexicon/work.ts");
    const report = await runCheck({ root, paths: positionals, coherence, project });
    call.stdout.write(flags.has("json") ? JSON.stringify(report, null, 2) + "\n" : formatReport(report));
    return hasFindings(report) ? 1 : 0;
  }
  if (flags.has("json")) {
    call.stdout.write(JSON.stringify({ coherence, project: project ?? null }, null, 2) + "\n");
    return 0;
  }
  // In the order the start injection keeps, so what is printed first is what the host's budget trims last.
  const [{ loadJournal }, { CONTEXT_BUDGET, VOCABULARY_TOKENS }] = await Promise.all([import("./journal/store.ts"), import("./lifecycle/hook.ts")]);
  const named = lastNamed(loadJournal(root).records, [...coherence.concepts, ...(project?.concepts ?? [])]);
  const own = await isCoherenceItself(root);
  const compact = renderCompact(coherence, project, own, () => true, named);
  call.stdout.write(compact);
  const estimate = tokenEstimate(compact);
  let note = "";
  const within = renderCompactWithin(coherence, project, CONTEXT_BUDGET, "coherence", own, () => true, named, VOCABULARY_TOKENS);
  if (within.delivered.name > 0 || within.delivered.out > 0) {
    note = `; the start injection presents at most ${VOCABULARY_TOKENS} tokens of it, so alone it would go ${deliveredText(within.delivered)} (~${tokenEstimate(within.text).tokens} tokens)`;
  }
  call.stderr.write(`~${estimate.tokens} tokens (${estimate.bytes} bytes / 4)${note}\n`);
  return 0;
}

/** Write to stdout and settle only once the bytes were accepted, so what follows records an effect that happened. */
function writeStdout(call: CommandCall, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    call.stdout.once?.("error", reject);
    call.stdout.write(text, (error) => (error ? reject(error) : resolve()));
  });
}

/** The exit code for output the host never received (sysexits EX_IOERR). */
const OUTPUT_LOST_EXIT = 74;

async function hookCommand(call: CommandCall, args: string[], root: string): Promise<number> {
  const { HOOK_EVENTS, isHookEvent, readStdinJson, runHook } = await import("./lifecycle/hook.ts");
  const event = args[0];
  if (event === undefined || !isHookEvent(event)) failWithUsage(`hook: expected one of ${HOOK_EVENTS.join(", ")}`);
  const input = await readStdinJson(call.stdin);
  (globalThis as Record<symbol, unknown>)[SELF_HOOK_ENTERED] = true;
  return deliverHook(call, event, await runHook(event, input, root, { ...(await hookStarts()), startedAt: call.startedAt }));
}

async function antigravityHookCommand(call: CommandCall, args: string[], root: string): Promise<number> {
  const [{ readStdinJson }, { runAntigravityHook }, { ANTIGRAVITY_EVENTS, isAntigravityEvent }] = await Promise.all([import("./lifecycle/hook.ts"), import("./lifecycle/antigravity.ts"), import("./lifecycle/hook-events.ts")]);
  const event = args[0];
  if (event === undefined || !isAntigravityEvent(event)) failWithUsage(`hook-antigravity: expected one of ${ANTIGRAVITY_EVENTS.join(", ")}`);
  const payload = await readStdinJson(call.stdin);
  (globalThis as Record<symbol, unknown>)[SELF_HOOK_ENTERED] = true;
  return deliverHook(call, event, await runAntigravityHook(event, payload, root, { ...(await hookStarts()), startedAt: call.startedAt }));
}

/** Print a hook's answer and commit what it covered only once the host has it. */
async function deliverHook(call: CommandCall, event: string, result: HookResult): Promise<number> {
  if (result.stderr !== "") call.stderr.write(result.stderr);
  if (result.stdout !== "") {
    try {
      await writeStdout(call, result.stdout);
    } catch (error) {
      // The host has nothing, so nothing is committed: an unprinted feed is shown again next time.
      call.stderr.write(`hook ${event}: the output never reached the host (${error instanceof Error ? error.message : String(error)}); nothing was committed\n`);
      return OUTPUT_LOST_EXIT;
    }
  }
  result.commit?.();
  return result.exit;
}

/**
 * hook-serve [--socket]: the warm hook process for one agent-host session; it
 * runs until stdin closes (or, with a socket, its parent is gone). It serves
 * the process's own stdin and stdout, so it ends the process: stdin and the
 * socket hold the event loop open, and the process is done once the server
 * says so (the entry below exits with its code).
 */
async function hookServeCommand(args: string[], root: string): Promise<number> {
  const unknown = args.filter((arg) => arg !== "--socket");
  if (unknown.length > 0) failWithUsage(`hook-serve: unexpected ${unknown.join(" ")}`);
  const { runHookServe } = await import("./lifecycle/hook-serve.ts");
  return runHookServe(root, { socket: args.includes("--socket"), hook: await hookStarts() });
}

/** The verbs that serve the process's own streams until it ends: never run in-process, where the call's streams are buffers. */
export const PROCESS_VERBS: ReadonlySet<string> = new Set(["hook-serve", "serve"]);

/** The flags each hooks verb takes; anything else is a usage error rather than silently ignored. */
/**
 * What a hook starts in the background once its answer is made, given alike
 * to the per-event hook and to the warm hook process, so both paths start the
 * same work and keep the same records.
 */
async function hookStarts() {
  const { ECONOMY_SNAPSHOT, MIRROR_REFRESH, STRUCTURE_REFRESH, WARM_UP } = await import("./lifecycle/hook.ts");
  const telemetry = (root: string, event: string, input: Record<string, unknown>): void => {
    void import("./lifecycle/telemetry.ts").then(({ startTelemetry }) => startTelemetry(root, event, input), () => false);
  };
  return { refresh: STRUCTURE_REFRESH, warm: WARM_UP, telemetry, updateCheck: startUpdateCheck, mirrors: MIRROR_REFRESH, snapshot: ECONOMY_SNAPSHOT } as const;
}

const HOOKS_FLAGS: Record<string, ReadonlySet<string>> = {
  install: new Set(["host", "command", "local", "mod", "shared"]),
  uninstall: new Set(["host"]),
  check: new Set(["check", "host", "command", "local"]),
  status: new Set(),
};

/** plugin eject <name> [--to <dir>] | plugin check <plugin>: the eject, enhance and swap workflow (docs/plugins.md). */
async function pluginCommand(call: CommandCall, args: string[], root: string): Promise<number> {
  const { flags, positionals } = parse(args, new Set(["to", "files"]));
  const [verb, given, ...more] = positionals;
  if (verb === "compare") {
    if (given !== undefined || flags.size > 0) failWithUsage(`plugin compare: no arguments; it reads every language plugin's check project`);
    await ensureParsers();
    const [{ compareReference, compareText }, { readEnforcementConfig }] = await Promise.all([import("./plugins/check/check.ts"), import("./records/index.ts")]);
    const readings = await compareReference(readEnforcementConfig(root).plugins);
    call.stdout.write(`${compareText(readings)}\n`);
    return readings.some((r) => !("held" in r) || r.missed.length > 0) ? 1 : 0;
  }
  if (verb === "calibrate") {
    const files = flags.get("files");
    const limit = files === undefined ? 200 : Number(files);
    if (given !== undefined || files === true || !Number.isInteger(limit) || limit < 1 || [...flags.keys()].some((f) => f !== "files")) failWithUsage(`plugin calibrate: [--files <n>]; it reads the project it runs in`);
    await ensureParsers();
    const { calibrate, calibrationText } = await import("./plugins/check/calibrate.ts");
    call.stdout.write(`${calibrationText(await calibrate(root, limit))}\n`);
    return 0;
  }
  if (verb === "shapes") {
    if (given !== undefined || flags.size > 0) failWithUsage(`plugin shapes: no arguments; it reads the project it runs in`);
    await ensureParsers();
    const { shapeCensus, shapesText } = await import("./plugins/check/shapes.ts");
    call.stdout.write(`${shapesText(await shapeCensus(root))}\n`);
    return 0;
  }
  if (given === undefined || more.length > 0 || (verb !== "eject" && verb !== "check")) failWithUsage(`plugin: eject <name> [--to <dir>], check <plugin>, or shapes`);
  if (verb === "check" && flags.size > 0) failWithUsage(`plugin check: no flags`);
  const to = flags.get("to");
  if (to === true) failWithUsage(`plugin eject: --to names a folder`);
  try {
    const { cliName } = await import("./lifecycle/hook.ts");
    if (verb === "eject") {
      const { ejectPlugin, ejectText } = await import("./plugins/sdk/eject.ts");
      call.stdout.write(`${ejectText(ejectPlugin(root, given, to), given, await cliName(root))}\n`);
      return 0;
    }
    await ensureParsers();
    const { checkPlugin, checkText } = await import("./plugins/check/check.ts");
    const checked = await checkPlugin(root, given);
    call.stdout.write(`${checkText(checked)}\n`);
    return checked.duties.every((o) => o.verdict === "pass") ? 0 : 1;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    call.stderr.write(`${error.message}\n`);
    return 1;
  }
}

/** adopt <folder>: one folder, relative to where the command runs; never the project root the other commands resolve to. */
async function adoptCommand(call: CommandCall, args: string[]): Promise<number> {
  if (args.length !== 1 || args[0]!.startsWith("--")) failWithUsage(`adopt: one folder`);
  const [{ adopt, AdoptError, adoptText }, { cliName }] = await Promise.all([import("./lifecycle/adopt.ts"), import("./lifecycle/hook.ts")]);
  try {
    const adopted = adopt(call.cwd, args[0]!);
    call.stdout.write(adoptText(adopted, await cliName(resolve(dirname(adopted.path), adopted.folder))));
    return 0;
  } catch (error) {
    if (!(error instanceof AdoptError)) throw error;
    call.stderr.write(`${error.message}\n`);
    return 1;
  }
}

async function hooksCommand(call: CommandCall, args: string[], root: string): Promise<number> {
  const [{ check, formatCheck, formatStatus, formatUninstall, HOSTS, install, isHost, locatedPrefix, settingsFile, settingsRoots, status, uninstall }, { modInstalled, ownModLinked, uninstallMod, MOD_ID, OWN_MOD_LINK }, { nestedFolder, repositoryTop }] = await Promise.all([
    import("./lifecycle/install.ts"),
    import("./lifecycle/mod-install.ts"),
    import("./adapters/project-files.ts"),
  ]);
  const { flags, positionals } = parse(args, new Set(["host", "command"]));
  // The check is the noun's --check, as lexicon --check and spec --check are; the other actions are verbs.
  const verb = flags.has("check") && positionals.length === 0 ? "check" : positionals[0];
  const allowed = verb === undefined ? undefined : HOOKS_FLAGS[verb];
  if (allowed === undefined || positionals.length > (verb === "check" ? 0 : 1)) failWithUsage();
  const unknown = [...flags.keys()].filter((flag) => !allowed.has(flag));
  if (unknown.length > 0) failWithUsage(`hooks ${verb}: unknown flag${unknown.length === 1 ? "" : "s"} ${unknown.map((f) => `--${f}`).join(", ")}`);
  const local = flags.get("local") === true;
  // A project nested below its repository's top keeps its hooks at the top too, where a host launched at the repository root reads them.
  // Personal settings are one file at the repository top, which the host reads launched there or in any folder below.
  const shared = settingsRoots(root);
  const personal: SettingsRoot[] = [{ dir: repositoryTop(root) ?? root, sub: nestedFolder(root) ?? "" }];
  const places = local ? personal : shared;
  if (verb === "status") {
    await ensureParsers();
    const statuses = [
      ...(await Promise.all(shared.map((place) => Promise.all(HOSTS.map((host) => status(place.dir, host)))))).flat(),
      ...(await Promise.all(personal.map((place) => Promise.all(HOSTS.filter((host) => settingsFile(host, true) !== undefined).map((host) => status(place.dir, host, true)))))).flat(),
    ];
    const modLines = [...shared.filter((place) => modInstalled(place.dir, "project")).map(() => `claude: ${MOD_ID} enabled in the committed settings\n`), ...personal.filter((place) => modInstalled(place.dir)).map(() => `claude: ${MOD_ID} enabled in the personal settings\n`)].join("");
    const { deliveries, formatDeliveries } = await import("./lifecycle/delivery.ts");
    call.stdout.write(formatStatus(statuses) + modLines + "\n" + formatDeliveries(await deliveries(root), statuses));
    return 0;
  }
  const host = flags.get("host");
  const label = verb === "check" ? "hooks --check" : `hooks ${verb}`;
  if (typeof host !== "string" || !isHost(host)) failWithUsage(`${label}: --host must be one of ${HOSTS.join(", ")}`);
  if (local && settingsFile(host, true) === undefined) fail(`${label} --local: ${host} keeps no personal settings file Coherence knows of; install without --local`);
  const given = flags.get("command");
  if (given === true) failWithUsage(`${label}: --command needs a value`);
  if (verb === "uninstall") {
    // The mod first: while it is installed, the files .coherence keeps for git stay, since a host still runs Coherence.
    if (host === "claude") {
      for (const place of shared) if (modInstalled(place.dir, "project")) call.stdout.write(modSteps(uninstallMod(place.dir, undefined, "project")));
      for (const place of personal) if (modInstalled(place.dir)) call.stdout.write(modSteps(uninstallMod(place.dir)));
    }
    // Ours leave both the shared and the personal settings, wherever install put them.
    for (const place of shared) call.stdout.write(formatUninstall(host, await uninstall(place.dir, host)));
    if (settingsFile(host, true) !== undefined) {
      for (const place of personal) {
        const result = await uninstall(place.dir, host, true);
        if (result.removed.length > 0 || result.removedIgnore) call.stdout.write(formatUninstall(host, result));
      }
    }
    return 0;
  }
  const commandAt = async (sub: string): Promise<string> => given ?? (await defaultCommand(root, sub, local, host));
  if (verb === "check") {
    let drifted = false;
    for (const place of places) {
      if (host === "claude" && !local && (await isCoherenceItself(place.dir))) {
        // Coherence's own repository runs the tree's own mod from its skills folder, in place of hooks and of an installed copy.
        const linked = ownModLinked(place.dir);
        const shadowed = modInstalled(place.dir) || modInstalled(place.dir, "project");
        call.stdout.write(!linked ? `claude: ${OWN_MOD_LINK} does not link this tree's mods/coherence, so no mod runs here\n` : shadowed ? `claude: ${MOD_ID} is installed for this repository and takes the name before ${OWN_MOD_LINK}, so the installed copy runs instead of this tree's mod; hooks uninstall --host claude removes it\n` : `claude: this tree's own mod runs from ${OWN_MOD_LINK} and reloads when a file of it is saved\n`);
        drifted ||= !linked || shadowed;
        continue;
      }
      if (host === "claude" && modInstalled(place.dir, local ? "local" : "project")) {
        // The mod answers every event in place of the settings hooks at this scope.
        call.stdout.write(local ? `claude: ${MOD_ID} is enabled in the personal settings and answers every event the committed hooks leave to it\n` : `claude: ${MOD_ID} is enabled in the committed settings and answers every event\n`);
        continue;
      }
      let result;
      try {
        result = await check(place.dir, host, await commandAt(place.sub), local);
      } catch (error) {
        call.stderr.write(`hooks --check: ${error instanceof Error ? error.message : String(error)}\n`);
        return 2;
      }
      call.stdout.write(formatCheck(result));
      drifted ||= result.drift.length > 0;
    }
    return drifted ? 1 : 0;
  }
  if (flags.get("shared") === true && flags.get("mod") !== true) failWithUsage(`hooks install --shared: --shared applies to --mod alone`);
  if (flags.get("mod") === true && (await isCoherenceItself(root))) failWithUsage(`hooks install --mod: Coherence's own repository runs each tree's own mod from ${OWN_MOD_LINK}; an installed copy would take its name and run instead`);
  if (flags.get("mod") === true) return flags.get("shared") === true ? sharedModInstallCommand(call, root, host, shared, given !== undefined || local) : modInstallCommand(call, root, host, personal[0]!, shared, given !== undefined || local);
  for (const place of places) {
    const command = await commandAt(place.sub);
    const registry = registryOf(root);
    const result = await install({ root: place.dir, host, command, ignoreRoots: registry === undefined ? [root] : registry.leaves, local });
    call.stdout.write(`${result.changed ? "wrote" : "unchanged"} ${result.path}: ${result.events.join(", ")}\n`);
    if (command === locatedPrefix(place.sub, local, host)) call.stdout.write(await locateNote(call, place.dir, place.sub));
  }
  // The pull request side: offered once, only while no workflow runs Coherence.
  const { ciSuggestion } = await import("./lifecycle/ci.ts");
  call.stdout.write(await ciSuggestion(root));
  return 0;
}

/** Each `claude plugin` step, one line each, with what Claude Code said. */
function modSteps(steps: readonly ModStep[]): string {
  return steps.map((s) => `${s.args[0] === "plugin" ? "claude " : ""}${s.args.filter((a) => a !== "--json").join(" ")}: ${s.ok ? "" : "failed: "}${s.said}\n`).join("");
}

/**
 * hooks install --host claude --mod: Coherence's marketplace and its mod at
 * the personal scope, then Coherence's personal settings hooks out, since the
 * mod stands aside for every event a settings hook of Coherence's covers. The
 * committed hooks are the team's: kept, and named while they hold the mod back.
 */
async function modInstallCommand(call: CommandCall, root: string, host: string, personal: SettingsRoot, shared: readonly SettingsRoot[], flagged: boolean): Promise<number> {
  if (host !== "claude") failWithUsage(`hooks install --mod: the mod is Claude Code's; ${host} keeps its settings hooks`);
  if (flagged) failWithUsage(`hooks install --mod: the mod is always personal and finds Coherence itself; --local and --command do not apply`);
  const [{ formatUninstall, settingsFile, status, uninstall }, { installMod, MOD_REPOSITORY }] = await Promise.all([import("./lifecycle/install.ts"), import("./lifecycle/mod-install.ts")]);
  const steps = installMod(personal.dir);
  call.stdout.write(modSteps(steps));
  if (!steps.every((s) => s.ok) || steps.length < 2) {
    call.stderr.write(`hooks install --mod: Claude Code did not install the mod; your settings hooks are unchanged\n`);
    return 1;
  }
  const removed = await uninstall(personal.dir, "claude", true);
  if (removed.removed.length > 0) call.stdout.write(formatUninstall("claude", removed));
  const registry = registryOf(root);
  for (const dir of registry === undefined ? [root] : registry.leaves) {
    keepIgnore(dir, true);
    keepAttributes(dir);
  }
  for (const place of shared) {
    const held = (await status(place.dir, "claude")).installed;
    if (held.length > 0) call.stdout.write(`claude: ${resolve(place.dir, settingsFile("claude")!)} still runs Coherence for ${[...new Set(held.map((h) => h.event))].join(", ")}; the mod answers none of those events while it does. Those hooks are committed and the team's: \`hooks uninstall --host claude\` removes them for everyone.\n`);
  }
  call.stdout.write(`The mod comes from ${MOD_REPOSITORY} and runs this project's own Coherence; it loads in Claude Code sessions started here from now on, and /reload-plugins loads it into one already running.\n`);
  return 0;
}

/**
 * hooks install --host claude --mod --shared: the mod for the whole team.
 * Coherence's marketplace and its mod in the committed settings, then the
 * committed Claude Code hooks of Coherence's out, which the mod replaces for
 * everyone; another host's hooks stay. A personal hook of Coherence's would
 * hold the mod back for its owner, so each is named.
 */
async function sharedModInstallCommand(call: CommandCall, root: string, host: string, shared: readonly SettingsRoot[], flagged: boolean): Promise<number> {
  if (host !== "claude") failWithUsage(`hooks install --mod --shared: the mod is Claude Code's; ${host} keeps its settings hooks`);
  if (flagged) failWithUsage(`hooks install --mod --shared: the mod finds Coherence itself; --local and --command do not apply`);
  const [{ formatUninstall, settingsFile, status, uninstall }, { installMod, MOD_REPOSITORY }] = await Promise.all([import("./lifecycle/install.ts"), import("./lifecycle/mod-install.ts")]);
  for (const place of shared) {
    const steps = installMod(place.dir, undefined, "project");
    call.stdout.write(modSteps(steps));
    if (!steps.every((s) => s.ok) || steps.length < 2) {
      call.stderr.write(`hooks install --mod --shared: Claude Code did not install the mod in ${place.dir}; the committed hooks are unchanged\n`);
      return 1;
    }
    const removed = await uninstall(place.dir, "claude");
    if (removed.removed.length > 0) call.stdout.write(formatUninstall("claude", removed));
    const personalHeld = (await status(place.dir, "claude", true)).installed;
    if (personalHeld.length > 0) call.stdout.write(`claude: your personal settings still run Coherence for ${[...new Set(personalHeld.map((h) => h.event))].join(", ")}; the mod answers none of those events for you while they do: \`hooks uninstall --host claude\` removes them.\n`);
  }
  const registry = registryOf(root);
  for (const dir of registry === undefined ? [root] : registry.leaves) {
    keepIgnore(dir, true);
    keepAttributes(dir);
  }
  call.stdout.write(`The mod comes from ${MOD_REPOSITORY} and runs this project's own Coherence. Commit ${settingsFile("claude")}: Claude Code asks each teammate to install the marketplace and the mod when they next start a session here.\n`);
  return 0;
}

/** version: what runs and what is published; `--refresh` (which a session start runs detached) asks the registry first. */
async function versionCommand(call: CommandCall, args: string[], root: string): Promise<number> {
  const unknown = args.filter((arg) => arg !== "--refresh");
  if (unknown.length > 0) failWithUsage(`version: unexpected ${unknown.join(" ")}`);
  if (args.includes("--refresh")) await refreshLatest();
  call.stdout.write(versionText(root, await isCoherenceItself(root)));
  return 0;
}

/** The journal's check before a write: a rejected name that binds here, named with what it was rejected for. */
async function journalVet(root: string): Promise<(record: object) => string[]> {
  const { coherence, project } = await loadProjectLexicons(root);
  const { recordVetter } = await import("./lexicon/work.ts");
  const vet = await recordVetter(root, coherence, project);
  return (record) => vet(record).map((f) => `"${f.text}" is rejected for ${f.concept}: ${f.because}`);
}

export async function main(argv: string[], call: CommandCall): Promise<number> {
  // Every command acts on the project, wherever in it the command was run.
  const root = projectRoot(call.cwd);
  // A command that made Coherence's folder (a first run, a first journal record, without hooks install) writes its git files with it,
  // so git never offers the regenerated state for a commit; a folder that was already there keeps whatever its adopter left.
  const fresh = !existsSync(join(root, STATE_DIR));
  try {
    return await dispatch(argv, call, root);
  } catch (error) {
    if (!(error instanceof CommandExit) || !error.withUsage) throw error;
    throw new CommandExit(error.code, error.message === "" ? await usage() : `${error.message}\n${await usage()}`);
  } finally {
    if (fresh && existsSync(join(root, STATE_DIR))) {
      try {
        keepIgnore(root, true);
        keepAttributes(root);
      } catch {
        // An unwritable folder: hooks install and the next session start write both.
      }
    }
  }
}

async function dispatch(argv: string[], call: CommandCall, root: string): Promise<number> {
  const [verb, ...rest] = argv;
  const io: Io = {
    cwd: root,
    out: (line) => call.stdout.write(`${line}\n`),
    err: (line) => call.stderr.write(`${line}\n`),
  };
  switch (verb) {
    // Parse-free verbs (and per-event hooks whose parser startup is lazy inside hook.ts): zero web-tree-sitter loaded.
    case "version":
    case "--version":
    case "-v":
      return versionCommand(call, rest, root);
    case "help":
    case "--help":
    case "-h":
      call.stdout.write(await usage());
      return 0;
    case "lexicon":
      return lexiconCommand(call, rest, root);
    case "hook":
      return hookCommand(call, rest, root);
    case "hook-antigravity":
      return antigravityHookCommand(call, rest, root);
    case "hooks":
      return hooksCommand(call, rest, root);
    case "plugin":
      return pluginCommand(call, rest, root);
    case "telemetry": {
      const [{ telemetryCommand }] = await Promise.all([import("./lifecycle/telemetry-cli.ts"), ...(rest[0] === "flush" ? [ensureParsers()] : [])]);
      return telemetryCommand(rest, io);
    }
    // Every other built-in verb starts parsers concurrently with loading its module; unknown verbs still exit 64 before loading parsers.
    case "spec": {
      const [{ specCommand }] = await Promise.all([import("./spec/cli.ts"), ensureParsers()]);
      return specCommand(rest, io);
    }
    case "scaffold": {
      const [{ scaffoldCommand }] = await Promise.all([import("./scaffold/cli.ts"), ensureParsers()]);
      return scaffoldCommand(rest, io);
    }
    case "run": {
      const [{ runCommand }] = await Promise.all([import("./enforcement/cli.ts"), ensureParsers()]);
      return runCommand(rest, io);
    }
    case "refute": {
      const [{ refuteCommand }] = await Promise.all([import("./enforcement/cli.ts"), ensureParsers()]);
      return refuteCommand(rest, io);
    }
    case "warm": {
      // Internal: the hook starts this detached so the instrument is loaded before the stop that needs it,
      // and so every file the project reads through a parser is parsed once and kept before a whole-project reading asks.
      const [{ warmInstrument }, { warmProjectParses }] = await Promise.all([import("./enforcement/run.ts"), import("./economy/warm-parses.ts"), ensureParsers()]);
      const languageAt = rest.indexOf("--language");
      const instrument = warmInstrument(root, languageAt === -1 ? undefined : rest[languageAt + 1]);
      try {
        warmProjectParses(root);
      } catch {
        // A pre-read that fails only means the first whole-project reading parses every file itself.
      }
      await instrument;
      return 0;
    }
    case "serve": {
      // The warm server answers the live Scope reading over HTTP besides the instrument over its socket.
      const [{ serveCommand }, { scopeApp }] = await Promise.all([import("./enforcement/cli.ts"), import("./readings/scope/live.ts"), ensureParsers()]);
      return serveCommand(rest, io, { http: scopeApp() });
    }
    case "scope": {
      const [{ scopeCommand }] = await Promise.all([import("./readings/scope/cli.ts"), ensureParsers()]);
      return scopeCommand(rest, io);
    }
    case "economy": {
      const [{ economyCommand }] = await Promise.all([import("./economy/cli.ts"), ensureParsers()]);
      return economyCommand(rest, io);
    }
    case "calibrate": {
      const [{ calibrateCommand }] = await Promise.all([import("./economy/cli.ts"), ensureParsers()]);
      return calibrateCommand(rest, io);
    }
    case "adopt":
      await ensureParsers();
      return adoptCommand(call, rest);
    case "mass": {
      const [{ massCommand }] = await Promise.all([import("./economy/cli.ts"), ensureParsers()]);
      return massCommand(rest, io);
    }
    case "boundaries": {
      const [{ boundariesCommand }] = await Promise.all([import("./economy/boundaries.ts"), ensureParsers()]);
      return boundariesCommand(rest, io);
    }
    case "mirrors": {
      // `mirrors advice` runs directly against the kept advice index (< 10 ms in-process) and never starts tree-sitter parsers.
      if (rest[0] === "advice") {
        const { mirrorsAdviceCommand } = await import("./readings/mirrors/advice-cli.ts");
        return mirrorsAdviceCommand(root, rest.slice(1), io, call.stdin);
      }
      const [{ mirrorsCommand }] = await Promise.all([import("./readings/mirrors/cli.ts"), ensureParsers()]);
      return mirrorsCommand(root, rest, io, call.stdin);
    }
    case "query": {
      if (rest[0] === "mirrors" && rest[1] === "advice") {
        const { mirrorsAdviceCommand } = await import("./readings/mirrors/advice-cli.ts");
        return mirrorsAdviceCommand(root, rest.slice(2), io, call.stdin);
      }
      const [{ queryCommand }] = await Promise.all([import("./readings/query/cli.ts"), ensureParsers()]);
      return queryCommand(rest, io);
    }
    case "hook-serve":
      // Warm parsers once at hook-serve boot so tool events never pay WASM init inside their latency budget.
      await ensureParsers();
      return hookServeCommand(rest, root);
    case "ci":
      if (rest[0] === "install") {
        const [{ ciInstallCommand }] = await Promise.all([import("./lifecycle/ci.ts"), ensureParsers()]);
        return ciInstallCommand(rest.slice(1), io);
      }
      if (rest[0] === "report") {
        const [{ ciReportCommand }] = await Promise.all([import("./lifecycle/ci-report.ts"), ensureParsers()]);
        return ciReportCommand(rest.slice(1), io);
      }
      fail(`ci: install or report\n${(await import("./lifecycle/ci.ts")).CI_USAGE}`);
    default:
      return journalCommand(verb, rest, io, root);
  }
}

async function journalCommand(verb: string | undefined, rest: string[], io: Io, root: string): Promise<number> {
  if (verb === undefined) failWithUsage();
  const { journalVerbs } = await import("./journal/cli.ts");
  const command = journalVerbs[verb];
  if (command === undefined) failWithUsage(`unknown verb "${verb}"`);
  // Inverted default: only audited parse-free journal verbs skip parser startup; decide, enact, defect, resolved --guard, and any future journal verb start parsers.
  const parseFree = PARSE_FREE_JOURNAL_VERBS.has(verb) || (verb === "resolved" && !rest.some((arg) => arg === "--guard" || arg.startsWith("--guard=")));
  const [vet] = await Promise.all([
    journalVet(root),
    ...(parseFree ? [] : [ensureParsers()]),
    // Load telemetry observer before `defect` writes so opt-in defect telemetry queues synchronously without journal importing lifecycle.
    ...(verb === "defect" ? [import("./lifecycle/telemetry.ts")] : []),
  ]);
  return command(rest, { ...io, vet });
}

/**
 * The binary: one call over the process's own streams, folder and
 * environment. A call that ended at once (a usage error, a throw) exits the
 * process there, and the warm hook process exits once its server is done;
 * any other sets the exit code and lets the work it started finish. The
 * in-process harness marks the process before it loads this module, and then
 * nothing runs at load: it calls main itself, once per command.
 */
if ((globalThis as Record<symbol, unknown>)[Symbol.for("coherence.cli.in-process")] !== true) {
  const argv = process.argv.slice(2);
  const call: CommandCall = { stdout: process.stdout, stderr: process.stderr, stdin: process.stdin, cwd: process.cwd(), env: process.env, startedAt: Math.round(performance.timeOrigin) };
  main(argv, call).then(
    (code) => {
      if (argv[0] === "hook-serve") process.exit(code);
      process.exitCode = code;
    },
    (error: unknown) => {
      const ended = endedAt(error);
      process.stderr.write(ended.text);
      process.exit(ended.code);
    },
  );
}
