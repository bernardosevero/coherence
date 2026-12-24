/** What differs on Windows (PostHog/coherence#224). server.test.ts needs ps and file modes, so the named pipe is tested here. */

import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { confined } from "../lexicon/lexicon-maintain.ts";
import { connectAdapter, openLineClient, serverPaths } from "./server.ts";

const skip = process.platform !== "win32";
const made: string[] = [];
after(async () => {
  // Windows refuses to remove a folder an exiting process still holds open, and rmSync does not always retry.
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

test("on Windows a child opens no console window unless its options ask for one", { skip }, async (t) => {
  const started = t.mock.method(ChildProcess.prototype as unknown as { spawn(options: { windowsHide?: boolean }): number }, "spawn");
  await once(spawn(process.execPath, ["-e", ""]), "exit");
  await once(spawn(process.execPath, ["-e", ""], { windowsHide: false }), "exit");
  assert.deepEqual(started.mock.calls.map((call) => call.arguments[0].windowsHide), [true, false]);
});

test("on Windows a lexicon path that leaves the project is refused, through a link too", { skip }, () => {
  const [root, other] = [project(), project()];
  assert.throws(() => confined(root, join(other, "terms.md")), /outside the project root/);
  symlinkSync(other, join(root, "link"), "junction");
  assert.throws(() => confined(root, "link/terms.md"), /follows a link outside the project root/);
});
