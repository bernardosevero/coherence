import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { cli } from "../cli-fixture.ts";
import { userCacheDir, userConfigDir } from "../core/index.ts";
import { enclosingProject, installedRoot } from "./project.ts";

test("Coherence's folders in the user's configuration and cache are always absolute paths: XDG_CONFIG_HOME and XDG_CACHE_HOME where absolute, else ~/.config and ~/.cache under a home that is absolute, HOME's, the account's or Node's, else one in the temporary folder, so nothing Coherence keeps lands in whatever folder a process starts in", () => {
  assert.equal(userConfigDir({ XDG_CONFIG_HOME: "/xdg", HOME: "/home/u" }), join("/xdg", "coherence"));
  for (const relative of ["", "config", "./config", "../elsewhere"]) assert.equal(userConfigDir({ XDG_CONFIG_HOME: relative, HOME: "/home/u" }), join("/home/u", ".config", "coherence"), `XDG_CONFIG_HOME=${JSON.stringify(relative)} is ignored`);
  assert.equal(userConfigDir({ HOME: "/home/u" }), join("/home/u", ".config", "coherence"));
  // A HOME that is empty, relative or missing is no home: the folder is still an absolute path, never one under the current folder.
  for (const home of ["", "rel", "./rel", undefined]) {
    const dir = userConfigDir({ HOME: home, XDG_CONFIG_HOME: "config" });
    assert.ok(isAbsolute(dir) && dir.endsWith(join(".config", "coherence")), `HOME=${JSON.stringify(home)}: ${dir} is absolute`);
  }
  // No account entry and no home Node can find (a container's bare uid): still absolute, never a throw.
  const none = { account: (): string => { throw new Error("ENOENT uv_os_get_passwd"); }, home: (): string => { throw new Error("ENOENT uv_os_homedir"); } };
  const bare = userConfigDir({ HOME: "rel" }, none);
  assert.ok(isAbsolute(bare), `with no home anywhere: ${bare} is absolute`);
  assert.equal(userConfigDir({ HOME: "rel" }, { account: () => "/acct", home: () => "/node" }), join("/acct", ".config", "coherence"), "the account's home before Node's");
  // The cache's folder, where kept parses go, by the same rule.
  assert.equal(userCacheDir({ XDG_CACHE_HOME: "/xdg-cache", HOME: "/home/u" }), join("/xdg-cache", "coherence"));
  for (const relative of ["", "cache", "./cache", "../elsewhere"]) assert.equal(userCacheDir({ XDG_CACHE_HOME: relative, HOME: "/home/u" }), join("/home/u", ".cache", "coherence"), `XDG_CACHE_HOME=${JSON.stringify(relative)} is ignored`);
  for (const home of ["", "rel", undefined]) {
    const dir = userCacheDir({ HOME: home, XDG_CACHE_HOME: "cache" });
    assert.ok(isAbsolute(dir) && dir.endsWith(join(".cache", "coherence")), `HOME=${JSON.stringify(home)}: ${dir} is absolute`);
  }
});

test("the user's home is no project for the settings a host keeps there or a .coherence folder left there, by any spelling of its path, unless it holds coherence.config.json or the host names it", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "coherence-home-")));
  try {
    const [home, below, link] = [join(root, "home"), join(root, "home", "work"), join(root, "link")];
    mkdirSync(below, { recursive: true });
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "settings.json"), "{}");
    symlinkSync(home, link, "junction");
    for (const HOME of [home, link, realpathSync.native(home)]) assert.equal(installedRoot(below, { HOME }), undefined, `HOME=${HOME}: a hook run below it has no installation there`);
    assert.equal(installedRoot(below, { HOME: home, CLAUDE_PROJECT_DIR: home }), home, "the host's own name for the project holds");
    mkdirSync(join(home, ".coherence"));
    const { status, stderr } = await cli(["hooks", "install", "--host", "claude"], { cwd: below, env: { ...process.env, HOME: home } });
    assert.equal(status, 0, stderr);
    assert.equal(readFileSync(join(home, ".claude", "settings.json"), "utf8"), "{}", "hooks install below the home leaves the user's own settings as they were");
    assert.ok(existsSync(join(below, ".claude", "settings.json")), "and writes its hooks where it ran");
    writeFileSync(join(home, "coherence.config.json"), "{}");
    assert.deepEqual([installedRoot(home, { HOME: home }), enclosingProject(below)], [home, home], "a home that holds the config is a project");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
