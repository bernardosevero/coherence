/**
 * The totality oracle pass: run the test the bullet's `via` names through
 * the configured test command. The `via` value, in the adapter's test-filter form, is appended
 * to an argv array or substituted for {filter} in a string template. The
 * verdict is pass when the command exits 0 and, when `testMatch` is
 * configured, its output matches; not run when it exits 0 with output that
 * matches `testSkip` and not `testMatch` (the test skipped, so nothing was
 * checked); fail otherwise; not run when no command is configured or it
 * cannot be started. Not configured is reported, never
 * assumed passing.
 *
 * A runner whose setup is costly (a workers pool, a database) should not
 * start once per test named: when the config names a `testJson` command,
 * every test the bullets name runs in one invocation with a combined name pattern and
 * a jest-shaped JSON report, and the results map back by test name. The
 * one-at-a-time path remains for runners that cannot report per test.
 */

import { spawn, spawnSync, type TotalityResult, type Verdict } from "../core/index.ts";
export type { TotalityResult };
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestSetup } from "../records/index.ts";

/** What running a test needs from a setup: its commands, and the folder it runs from (relative to the root; the root when absent). The whole config is one, for its first setup. */
export type RunnerSetup = Pick<TestSetup, "test" | "testJson" | "testMatch" | "testSkip" | "testFilterForm" | "env"> & { cwd?: string | undefined };

/** The folder a setup's runner starts in. */
export function runnerCwd(root: string, setup: RunnerSetup): string {
  return setup.cwd === undefined ? root : resolve(root, setup.cwd);
}
export const TOTALITY_TIMEOUT_MS = 10 * 60 * 1000;

function commandFor(config: RunnerSetup, filter: string): { command: string; args: string[]; shell: boolean } | undefined {
  if (config.test === undefined) return undefined;
  if (Array.isArray(config.test)) {
    const [command, ...args] = config.test;
    return { command: command!, args: [...args, filter], shell: false };
  }
  const line = config.test.includes("{filter}") ? config.test.split("{filter}").join(shellFilter(filter)) : `${config.test} ${shellFilter(filter)}`;
  return { command: line, args: [], shell: true };
}

/** One argument of a string command. It runs under cmd.exe on Windows, which ignores single quotes; there a backslash before the closing double quote is doubled. */
function shellQuote(value: string): string {
  if (process.platform === "win32") return `"${value.replace(/\\+$/, "$&$&")}"`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * A filter as one argument of a string command. cmd.exe takes every double
 * quote as its own, escaped or not, so one in a test's name would let what
 * follows it run as a command; and it expands %NAME% inside quotes. A filter
 * is a regex, so on Windows it spells the two \x22 and \x25.
 */
function shellFilter(filter: string): string {
  return shellQuote(process.platform === "win32" ? filter.replaceAll('"', "\\x22").replaceAll("%", "\\x25") : filter);
}

export async function runTotalityOracle(root: string, config: RunnerSetup, filter: string, timeoutMs = TOTALITY_TIMEOUT_MS): Promise<TotalityResult> {
  const spec = commandFor(config, config.testFilterForm === "pytest" ? filter : escapeRegExp(filter));
  if (spec === undefined) {
    return { verdict: "not run", reason: "no test command configured; set test in coherence.config.json (an argv array the filter is appended to, or a string with {filter})", command: undefined, tail: "" };
  }
  const shown = spec.shell ? spec.command : [spec.command, ...spec.args].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ");
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const finish = (result: TotalityResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(spec.command, spec.args, { cwd: runnerCwd(root, config), shell: spec.shell, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: process.env["CI"] ?? "1", ...config.env } });
    } catch (error) {
      finish({ verdict: "not run", reason: `test command could not start: ${error instanceof Error ? error.message : String(error)}`, command: shown, tail: "" });
      return;
    }
    const timer = setTimeout(() => {
      killTree(child.pid);
      finish({ verdict: "fail", reason: `the detector did not finish in ${Math.round(timeoutMs / 1000)} s; its test process and every process it started were killed`, command: shown, tail: tailOf(output), unfinished: true });
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.on("error", (error) => {
      clearTimeout(timer);
      finish({ verdict: "not run", reason: `test command could not start: ${error.message}`, command: shown, tail: "" });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const matched = config.testMatch === undefined ? true : config.testMatch.test(output);
      const skipped = code === 0 && !matched ? skipOf(output, config.testSkip) : undefined;
      if (code === 0 && matched) finish({ verdict: "pass", reason: `${shown} exited 0${config.testMatch === undefined ? "" : ` and its output matched ${config.testMatch}`}`, command: shown, tail: "" });
      else if (skipped !== undefined) finish({ verdict: "not run", reason: `${shown} exited 0 and its output matched ${config.testSkip} and not ${config.testMatch}: the test skipped, so nothing was checked (${skipped})`, command: shown, tail: tailOf(output) });
      else if (code === 0) finish({ verdict: "fail", reason: `${shown} exited 0 but its output did not match ${config.testMatch}; no test ran under that name`, command: shown, tail: tailOf(output) });
      else finish({ verdict: "fail", reason: `${shown} exited ${code}`, command: shown, tail: tailOf(output) });
    });
  });
}

/**
 * For a string command, which runs under /bin/sh: that it did, and the first
 * line the command printed. A shell that exits before the runner starts (a
 * failed `.` of a missing file exits sh before any `||` fallback) leaves no
 * report, and without this the reason reads like a runner that never ran.
 */
export function shellSaid(shell: boolean, output: string): string {
  if (!shell || process.platform === "win32") return "";
  const first = output.split("\n").find((l) => l.trim() !== "");
  return `; the command ran under /bin/sh, not your login shell${first === undefined ? ", and printed nothing" : `, and the first line it printed was: ${first.trim().slice(0, 200)}`}`;
}

/**
 * The skip a runner printed, said in its own words: the line matching
 * testSkip and the line just before it, where a runner such as go test puts
 * the test's message (`x_test.go:12: set PG_DSN`). Undefined when the output
 * shows no skip, or no testSkip is configured.
 */
export function skipOf(output: string, testSkip: RegExp | undefined): string | undefined {
  if (testSkip === undefined) return undefined;
  const lines = output.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  const at = lines.findIndex((l) => testSkip.test(l));
  if (at === -1) return undefined;
  const before = at > 0 && !/^(=== |--- |ok\b|PASS\b|FAIL\b)/.test(lines[at - 1]!) ? `${lines[at - 1]!.slice(0, 200)}; ` : "";
  return `${before}${lines[at]!.slice(0, 200)}`;
}

function tailOf(output: string, lines = 12): string {
  return output.split("\n").filter((l) => l.trim() !== "").slice(-lines).join("\n");
}

/* ------------------------------------------------------- one invocation */

import { belongsTo, escapeRegExp, type AssertionResult, type BatchObserver, type CommandSpec, type JsonReport } from "../core/pure.ts";
export { belongsTo, escapeRegExp, type AssertionResult, type BatchObserver, type CommandSpec, type JsonReport };

/** The combined name pattern one invocation takes: every filter, escaped, as regex alternatives; or, for pytest's -k, the names as written joined with `or`. */
export function combinedFilter(filters: readonly string[], form: "regex" | "pytest" = "regex"): string {
  const unique = [...new Set(filters)];
  return form === "pytest" ? unique.join(" or ") : unique.map(escapeRegExp).join("|");
}

/* --------------------------------------------------------- report shapes */

/** Decode the few entities an XML attribute can carry. */
function decodeXml(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/**
 * pytest's JUnit XML (`--junitxml=<out>`) as the jest shape: one testcase per
 * test with `classname` (module and class, dotted) and `name`; a nested
 * failure or error element is a fail, a skipped element a skip. No XML
 * library: the elements are regular enough for a scan.
 */
export function reportFromJunit(xml: string): JsonReport {
  const results: AssertionResult[] = [];
  const cases = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const match of xml.matchAll(cases)) {
    const attributes = match[1] ?? "";
    const attribute = (key: string): string => decodeXml(new RegExp(`\\b${key}="([^"]*)"`).exec(attributes)?.[1] ?? "");
    const inner = match[3] ?? "";
    const status = /<(failure|error)\b/.test(inner) ? "failed" : /<skipped\b/.test(inner) ? "skipped" : "passed";
    const classname = attribute("classname");
    const title = attribute("name");
    const seconds = Number.parseFloat(attribute("time"));
    const ancestorTitles = classname === "" ? [] : classname.split(".");
    const failure = status === "failed" ? /<(?:failure|error)\b[^>]*>([\s\S]*?)<\/(?:failure|error)>/.exec(inner)?.[1] : undefined;
    results.push({ ancestorTitles, title, fullName: classname === "" ? title : `${classname}.${title}`, status, ...(failure === undefined ? {} : { failureMessages: [decodeXml(failure)] }), ...(Number.isFinite(seconds) ? { duration: seconds * 1000 } : {}) });
  }
  return { testResults: [{ assertionResults: results }] };
}

/** pytest-json-report's shape (`tests[].nodeid`, `tests[].outcome`) as the jest shape. */
type PytestPhase = { longrepr?: unknown; duration?: number };

function reportFromPytestJson(report: { tests?: { nodeid?: string; outcome?: string; setup?: PytestPhase; call?: PytestPhase; teardown?: PytestPhase }[] }): JsonReport {
  const results: AssertionResult[] = (report.tests ?? []).map((t) => {
    const segments = (t.nodeid ?? "").split("::");
    const title = segments[segments.length - 1] ?? "";
    const outcome = t.outcome ?? "";
    const status = outcome === "passed" || outcome === "xfailed" ? "passed" : outcome === "failed" || outcome === "error" || outcome === "xpassed" ? "failed" : "skipped";
    const longrepr = t.call?.longrepr;
    // A test's time is its three phases, in seconds, as pytest-json-report measured each.
    const phases = [t.setup, t.call, t.teardown].map((phase) => phase?.duration).filter((d): d is number => typeof d === "number");
    return { ancestorTitles: segments.slice(0, -1), title, fullName: t.nodeid ?? title, status, ...(typeof longrepr === "string" ? { failureMessages: [longrepr] } : {}), ...(phases.length === 0 ? {} : { duration: phases.reduce((a, b) => a + b, 0) * 1000 }) };
  });
  return { testResults: [{ assertionResults: results }] };
}

/** Whatever report the runner wrote, as the jest shape: JUnit XML, pytest-json-report, or jest itself. */
export function parseReport(text: string): JsonReport {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("<")) return reportFromJunit(trimmed);
  const parsed = JSON.parse(trimmed) as Record<string, unknown>;
  if (Array.isArray(parsed["tests"]) && !("testResults" in parsed)) return reportFromPytestJson(parsed as { tests?: { nodeid?: string; outcome?: string }[] });
  return parsed as JsonReport;
}



/** The verdict for each test a bullet names from one jest-shaped report. */
export function verdictsFromReport(report: JsonReport, filters: readonly string[], command: string): Map<string, TotalityResult> {
  const results = (report.testResults ?? []).flatMap((file) => file.assertionResults ?? []);
  const out = new Map<string, TotalityResult>();
  for (const via of filters) {
    const mine = results.filter((r) => belongsTo(r, via));
    if (mine.length === 0) {
      out.set(via, { verdict: "fail", reason: `no test ran under the name "${via}" in ${command}`, command, tail: "", matched: 0 });
      continue;
    }
    const failed = mine.filter((r) => r.status === "failed");
    const passed = mine.filter((r) => r.status === "passed");
    const timed = mine.every((r) => typeof r.duration === "number") ? { testMs: Math.round(mine.reduce((sum, r) => sum + (r.duration ?? 0), 0)) } : {};
    if (failed.length > 0) {
      out.set(via, { verdict: "fail", reason: `${failed.length} of ${mine.length} tests under "${via}" failed: ${failed.map((r) => r.fullName ?? r.title ?? "?").slice(0, 3).join("; ")}`, command, tail: "", matched: mine.length, ...timed });
    } else if (passed.length === mine.length) {
      out.set(via, { verdict: "pass", reason: `${passed.length} test${passed.length === 1 ? "" : "s"} under "${via}" passed in one invocation of ${command}`, command, tail: "", matched: mine.length, ...timed });
    } else {
      out.set(via, { verdict: "not run", reason: `${mine.length - passed.length} of ${mine.length} tests under "${via}" were skipped or pending`, command, tail: "", matched: mine.length, ...timed });
    }
  }
  return out;
}

/**
 * Every test a bullet names in one invocation of the config's `testJson` command,
 * mapped back by name. Undefined when the config names no such command,
 * so the caller falls back to one test per invocation.
 */


export async function runTotalityBatch(root: string, config: RunnerSetup, filters: readonly string[], timeoutMs = TOTALITY_TIMEOUT_MS, observer?: BatchObserver): Promise<Map<string, TotalityResult> | undefined> {
  if (config.testJson === undefined || filters.length === 0) return undefined;
  const out = join(tmpdir(), `coherence-totality-${randomBytes(4).toString("hex")}.${config.testFilterForm === "pytest" ? "xml" : "json"}`);
  const filter = combinedFilter(filters, config.testFilterForm);
  const substitute = (arg: string): string => arg.split("{filter}").join(filter).split("{out}").join(out);
  const plain: CommandSpec = Array.isArray(config.testJson)
    ? { command: config.testJson[0]!, args: config.testJson.slice(1).map(substitute), shell: false }
    : { command: config.testJson.split("{filter}").join(shellFilter(filter)).split("{out}").join(shellQuote(out)), args: [] as string[], shell: true };
  const spec = observer === undefined ? plain : observer.wrap(plain);
  // The combined pattern and the report path are long and the same for every entry: shown collapsed.
  const shown = (Array.isArray(config.testJson) ? config.testJson.join(" ") : config.testJson)
    .split("{filter}")
    .join(`<${filters.length} names>`)
    .split("{out}")
    .join("<report>");
  const notRun = (reason: string, tail = "", unfinished = false): Map<string, TotalityResult> =>
    new Map(filters.map((via) => [via, { verdict: "not run" as Verdict, reason, command: shown, tail, matched: 0, ...(unfinished ? { unfinished: true } : {}) }]));
  let parsed: JsonReport | undefined;
  let unfinished: string | undefined;
  let heard = "";
  try {
    const output = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
      let text = "";
      const child = spawn(spec.command, spec.args, { cwd: runnerCwd(root, config), shell: spec.shell, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: process.env["CI"] ?? "1", ...config.env, ...spec.env } });
      const timer = setTimeout(() => {
        // The runner's own children (a test file each) outlive a killed parent and keep looping: the whole tree goes.
        killTree(child.pid);
        unfinished = `the detector did not finish in ${Math.round(timeoutMs / 1000)} s; its test process and every process it started were killed`;
        heard = text;
        reject(new Error(unfinished));
      }, timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, text });
      });
    });
    if (!existsSync(out)) return notRun(`${shown} exited ${output.code} and wrote no report at {out}${shellSaid(spec.shell, output.text)}`, tailOf(output.text));
    try {
      parsed = parseReport(readFileSync(out, "utf8"));
    } catch (error) {
      return notRun(`the report ${shown} wrote is neither jest-shaped JSON, JUnit XML, nor pytest-json-report (${error instanceof Error ? error.message : String(error)})`, tailOf(output.text));
    }
    return verdictsFromReport(parsed, filters, shown);
  } catch (error) {
    if (unfinished !== undefined) return notRun(unfinished, tailOf(heard), true);
    return notRun(`test command could not run: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    rmSync(out, { force: true });
    observer?.report(parsed);
  }
}

/** Kill a process and every process below it, found through ps, or on Windows, which has none, by taskkill; a process already gone is skipped. */
export function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"]);
    return;
  }
  const listed = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  const children = new Map<number, number[]>();
  for (const line of (listed.stdout ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)/.exec(line);
    if (m !== null) children.set(Number(m[2]), [...(children.get(Number(m[2])) ?? []), Number(m[1])]);
  }
  const all: number[] = [];
  const walk = (at: number): void => {
    all.push(at);
    for (const child of children.get(at) ?? []) walk(child);
  };
  walk(pid);
  for (const each of all) {
    try {
      process.kill(each, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}
