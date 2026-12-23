/**
 * How Coherence runs itself again: the cli beside this module (cli.ts in a
 * checkout, cli.js compiled) and the node arguments every background child
 * starts with (the warm-up, the economy snapshot, the mirror refresh, the
 * telemetry flush, the version refresh, the warm server). One place, so a flag
 * a child needs, or where the cli lives, changes once. Only node: imports, so
 * any module may take it, telemetry.ts included, which version.ts imports.
 */

import { readFile } from "node:fs/promises";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PACKAGE_NAME } from "./config-name.ts";

/** This package's root folder (holding `package.json`, `docs/`, and `plugins/`): computed once here so moving any other module never silently shifts its `..` depth. */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** This copy's cli, by the path this module is at; version.ts's OWN_CLI prefers the path it was invoked by when that is the same file. */
export const CLI_BESIDE = fileURLToPath(new URL(`../cli${extname(fileURLToPath(import.meta.url))}`, import.meta.url));

/** The arguments to node that run `cli` with `args`, as every child Coherence starts runs it. */
export function cliArgs(cli: string, ...args: string[]): string[] {
  return ["--disable-warning=ExperimentalWarning", cli, ...args];
}

/** Whether the project at `root` is Coherence itself, whose CLI is its own source tree rather than an installed bin. */
export async function isCoherenceItself(root: string): Promise<boolean> {
  try {
    const pkg: unknown = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
    return typeof pkg === "object" && pkg !== null && (pkg as Record<string, unknown>)["name"] === PACKAGE_NAME;
  } catch {
    return false;
  }
}
