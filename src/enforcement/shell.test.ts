/**
 * A string test command runs under /bin/sh. The billing adoption's command
 * sourced .env with a fallback (`. ./.env || . ./.env.template`); with no
 * .env, sh exits on the failed `.` before the `||` is read, the runner never
 * starts, and every test read "not run" with nothing saying why
 * (PostHog/billing#2703). The reason now says the shell ran it and what it
 * printed first.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readEnforcementConfig } from "../records/index.ts";
import { runTotalityBatch, runTotalityOracle } from "./totality.ts";

const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

test("a string test command that exits before its runner says it ran under /bin/sh and what it printed first", { skip: process.platform === "win32" }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "coherence-shell-")));
  made.push(root);
  writeFileSync(join(root, ".env.template"), "TOKEN=template\n");
  const runner = `node -e "require('node:fs').writeFileSync(process.argv[1], '<testsuites/>')" {out} {filter}`;
  writeFileSync(join(root, "coherence.config.json"), JSON.stringify({ language: "python", testFilterForm: "pytest", test: "true {filter}", testJson: `. ./.env || . ./.env.template; ${runner}` }));
  const batch = await runTotalityBatch(root, readEnforcementConfig(root), ["a forged webhook is refused"]);
  assert.ok(batch !== undefined);
  const result = batch.get("a forged webhook is refused")!;
  assert.equal(result.verdict, "not run");
  assert.match(result.reason, /wrote no report at \{out\}; the command ran under \/bin\/sh, not your login shell, and the first line it printed was: .*\.env/, result.reason);

  // A command that checks before it sources reaches its runner, and the reason never mentions the shell.
  writeFileSync(join(root, "coherence.config.json"), JSON.stringify({ language: "python", testFilterForm: "pytest", test: "true {filter}", testJson: `if [ -f ./.env ]; then . ./.env; else . ./.env.template; fi; ${runner}` }));
  const fixed = (await runTotalityBatch(root, readEnforcementConfig(root), ["a forged webhook is refused"]))!.get("a forged webhook is refused")!;
  assert.doesNotMatch(fixed.reason, /\/bin\/sh/, fixed.reason);
});

/**
 * On Windows a string command runs under cmd.exe, which ignores single
 * quotes: a filter with spaces arrived split into words, so `bun test -t
 * {filter}` searched for the first word alone (PostHog/coherence#224).
 */
test("a string test command passes a filter with spaces as one argument", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "coherence-shell-")));
  made.push(root);
  const probe = `node -e "console.log(process.argv.length === 2 && process.argv[1] === 'a forged webhook is refused' ? 'one argument' : 'split: ' + JSON.stringify(process.argv.slice(1)))" {filter}`;
  writeFileSync(join(root, "coherence.config.json"), JSON.stringify({ language: "typescript", test: probe, testMatch: "one argument" }));
  const result = await runTotalityOracle(root, readEnforcementConfig(root), "a forged webhook is refused");
  assert.equal(result.verdict, "pass", `${result.reason}\n${result.tail}`);
});

/** cmd.exe ends its quoting at a double quote, escaped or not, so what followed one in a test's name ran as a command. */
test("a string test command passes quotes, % and shell syntax in a test's name as text, and runs none of it", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "coherence-shell-")));
  made.push(root);
  const name = 'cuts a 5" pipe & echo ran> ran & rem "a|b" at 100% of %PATH% \\';
  writeFileSync(join(root, "probe.mjs"), `const [pattern, ...rest] = process.argv.slice(2);\nconsole.log(rest.length === 0 && new RegExp("^" + pattern + "$").test(${JSON.stringify(name)}) ? "one argument" : "split: " + JSON.stringify(process.argv.slice(2)));\n`);
  writeFileSync(join(root, "coherence.config.json"), JSON.stringify({ language: "typescript", test: "node probe.mjs {filter}", testMatch: "one argument" }));
  const result = await runTotalityOracle(root, readEnforcementConfig(root), name);
  assert.ok(!existsSync(join(root, "ran")), "nothing in the name ran");
  assert.equal(result.verdict, "pass", `${result.reason}\n${result.tail}`);
});
