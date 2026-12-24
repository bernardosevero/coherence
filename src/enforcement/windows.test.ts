/**
 * What differs on Windows. First the warm server, where a Unix socket file
 * cannot be listened on: every client failed with "connect ENOENT ...sock"
 * after 20 s (PostHog/coherence#224). server.test.ts holds the socket file's
 * own behavior, and its fixtures need `ps` and file modes, so it cannot run
 * there. Then the runner's kill, console windows and a path that leaves the
 * project, which path.relative spells with a backslash.
 */

import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { confined } from "../lexicon/lexicon-maintain.ts";
import { readEnforcementConfig } from "../records/index.ts";
import { connectAdapter, openLineClient, serverPaths } from "./server.ts";
import { runTotalityOracle } from "./totality.ts";

const skip = process.platform !== "win32";
const made: string[] = [];
after(async () => {
  // Windows refuses to remove a folder an exiting process still holds open; rmSync gives up at once on some Node versions, retries or not.
  for (const dir of made) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

function project(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "coherence-pipe-")));
  made.push(root);
  writeFileSync(join(root, "coherence.config.json"), JSON.stringify({ language: "typescript" }));
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ include: ["*.ts"] }));
  writeFileSync(join(root, "door.ts"), "export const door = 1;\n");
  return root;
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("on Windows a root's server has a named pipe of its own, and so does each language's", { skip }, () => {
  const [root, other] = [project(), project()];
  const { socket } = serverPaths(root);
  assert.match(socket, /^\\\\\.\\pipe\\coherence-[0-9a-f]{12}$/);
  assert.equal(serverPaths(root).socket, socket, "the same root names the same pipe");
  assert.notEqual(serverPaths(other).socket, socket, "another root names another");
  assert.notEqual(serverPaths(root, "python").socket, socket, "another language names another");
});

test("on Windows a spawned server answers a second client over its pipe, refuses a forged token, and stops when asked", { skip }, async () => {
  const root = project();
  const first = await connectAdapter(root, { idleMs: 60_000 });
  const { pid } = await first.adapter.status();
  try {
    assert.notEqual(pid, process.pid, "the server is a process of its own");
    const second = await connectAdapter(root, { spawn: false });
    assert.equal((await second.adapter.status()).pid, pid, "the second client reached the same server");
    await second.adapter.close();

    const forged = await openLineClient(serverPaths(root).socket, "0".repeat(64));
    await assert.rejects(forged.request("status"), /unauthenticated/);
    forged.end();
  } finally {
    await first.adapter.stopServer();
    await first.adapter.close();
  }
  const deadline = Date.now() + 10_000;
  while (running(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.equal(running(pid), false, "the server exited");
});

test("on Windows a test command past its limit is killed with the runner cmd.exe started", { skip }, async () => {
  const root = project();
  writeFileSync(join(root, "slow.mjs"), 'import { writeFileSync } from "node:fs";\nwriteFileSync("pid", String(process.pid));\nsetTimeout(() => {}, 60_000);\n');
  writeFileSync(join(root, "coherence.config.json"), JSON.stringify({ language: "typescript", test: "node slow.mjs {filter}" }));
  const result = await runTotalityOracle(root, readEnforcementConfig(root), "a slow test", 3_000);
  assert.match(result.reason, /did not finish in 3 s/);
  assert.equal(running(Number(readFileSync(join(root, "pid"), "utf8"))), false, "the runner went too");
});

test("on Windows a lexicon path that leaves the project is refused", { skip }, () => {
  const root = project();
  assert.throws(() => confined(root, join(project(), "outside.md")), /outside the project root/);
  assert.equal(confined(root, "inside.md"), join(root, "inside.md"));
});

test("on Windows a child opens no console window unless its options ask for one", { skip }, async () => {
  const hidden: unknown[] = [];
  const proto = ChildProcess.prototype as unknown as { spawn(options: { windowsHide?: boolean }): unknown };
  const start = proto.spawn;
  proto.spawn = function (options) {
    hidden.push(options.windowsHide);
    return start.call(this, options);
  };
  try {
    await once(spawn(process.execPath, ["-e", ""]), "exit");
    await once(spawn(process.execPath, ["-e", ""], { windowsHide: false }), "exit");
    await once(spawn(process.execPath, undefined as unknown as string[], { stdio: "ignore", windowsHide: false }), "exit");
  } finally {
    proto.spawn = start;
  }
  assert.deepEqual(hidden, [true, false, false]);
});
