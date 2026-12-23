/**
 * The warm server: one process per project that holds the language server
 * open across hook invocations, because a hook is short-lived and a cold
 * TypeScript project load is too slow for a check at the edit.
 *
 *   node src/cli.ts serve [--idle <seconds>]   runs it in the foreground
 *
 * A client connects over a unix socket under .coherence/run/ (or, when that
 * path is too long for a socket, under the system temp folder, with the
 * pointer file .coherence/run/server.json naming it); when nothing listens
 * the client spawns the server detached and waits for it. The protocol is
 * one line of JSON per request, `{id, method, params}`, answered by one line
 * `{id, result}` or `{id, error}`; the methods are the adapter's questions.
 *
 * One server per root: the lock file .coherence/run/server.lock, created
 * exclusively (O_EXCL) and holding its owner's pid, is taken before anything
 * spawns; a client that loses the race waits for the winner's socket, a lock
 * whose owner is dead (or alive but never listened) is reclaimed, and serve()
 * refuses a root another live server holds. Only the lock's owner unlinks the
 * socket, the pointer, and the lock.
 *
 * Never stale code: the server reports the fingerprint of the Coherence code
 * it runs (a hash of the source files beside this one and of package.json);
 * a client whose fingerprint differs asks it to stop and starts a fresh one.
 *
 * An idle server shuts down after a few minutes, and a server whose root is
 * gone (a removed worktree) or whose lock is no longer its own shuts down at
 * its next check.
 *
 * Authenticated: every request line carries the root's token, a random
 * secret kept in .coherence/run/http.json and copied into the pointer, both
 * readable by this user alone (mode 0600), and the socket file is 0600 too;
 * a line without the token is refused and its connection closed, since the
 * socket may sit in the shared temp folder. A client waits a bounded time
 * for every answer, never forever.
 *
 * HTTP: given an app (the Scope reading passes one), the server also answers
 * HTTP on 127.0.0.1 alone, on the port http.json records: OS-assigned the
 * first time and asked for again after a restart, so a page left open
 * reconnects. Every request passes one guard, admitHttp: the Host must be
 * this server's own loopback address, the method GET or HEAD, any Origin
 * this server's own, and the token present (in the query for the page
 * itself, in the Authorization header for everything else). No CORS header
 * is ever sent, and headers and requests time out. HTTP starts when a client
 * asks for it (the `http` method), or at start when the root has asked
 * before.
 */

import { countWork, spawn } from "../core/index.ts";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { createServer as createHttpServer, type IncomingHttpHeaders, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createConnection, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Definition, Ladder, LanguageAdapter, Occasion, Refutation, ReferenceSite, ResolveHint, Resolved, Visibility } from "../adapters/adapter.ts";
import { instrumentFor } from "../adapters/index.ts";
import { declaredProvider, providerOf } from "../plugins/languages.ts";
import { closureFingerprint, readEnforcementConfig } from "../records/index.ts";
import { CLI_BESIDE, cliArgs } from "../core/index.ts";

export const RUN_DIR = join(".coherence", "run");
export const DEFAULT_IDLE_MS = 5 * 60 * 1000;
const SOCKET_PATH_LIMIT = 100;
/** Windows has no Unix socket files: the server listens on a named pipe, which leaves no file to remove or chmod. */
const NAMED_PIPE = process.platform === "win32";
const SPAWN_WAIT_MS = 20_000;
/** A lock whose live owner has not listened for this long is not a server; it is reclaimed. */
const LOCK_GRACE_MS = SPAWN_WAIT_MS;
/** How often a server checks that its root still exists and its lock is still its own. */
const CHECK_MS = 5_000;
/** How long a client waits for a stale server to exit after asking it to stop, before signalling it. */
const STOP_WAIT_MS = 5_000;
/** The signals that stop a server. */
const SIGNALS = ["SIGINT", "SIGTERM"] as const;
/** Spawns one client attempts before it reports failure: a server that dies at start is not respawned forever. */
const SPAWN_ATTEMPTS = 3;
/** How long a client waits for the answer to a question the server answers at once (status, stop, http). */
export const QUICK_REQUEST_MS = 10_000;
/** How long a client waits for the answer to an instrument question: a cold project load fits well inside it. */
export const REQUEST_MS = 5 * 60 * 1000;
/** HTTP: how long a client may take to send its headers, and its whole request. */
const HTTP_HEADERS_MS = 5_000;
const HTTP_REQUEST_MS = 10_000;
/** HTTP: the most connections at once; a page holds two or three. */
const HTTP_MAX_CONNECTIONS = 64;
const CODE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = CLI_BESIDE;

/* ------------------------------------------------------ code fingerprint */

/**
 * The fingerprint a project's warm server answers with and a client asks
 * for: the warm server's own transitive import closure (`enforcement/server.ts`),
 * `package.json`, the active bundled language plugin(s), every plugin folder
 * the project config names, and `COHERENCE_TSGO`. Editing unrelated Coherence
 * modules outside the server closure (hooks, boundaries, mirrors, CI, specs)
 * keeps the warm language server alive instead of restarting it on every edit.
 */
export function serverFingerprint(root: string): string {
  const dirs: string[] = [];
  try {
    const config = readEnforcementConfig(root);
    for (const p of config.plugins) dirs.push(p.dir);
    for (const lang of config.enforced) {
      const provider = providerOf(lang);
      if (provider !== undefined) dirs.push(provider.dir);
    }
    if (config.languages !== undefined && Object.keys(config.languages).length > 0) {
      const declared = declaredProvider();
      if (declared !== undefined) dirs.push(declared.dir);
    }
  } catch {
    // A config the server refuses starts no server; the fingerprint is the server closure alone.
  }
  const fp = closureFingerprint(["enforcement/server.ts"], dirs);
  return process.env["COHERENCE_TSGO"] === "0" ? `${fp}+COHERENCE_TSGO=0` : fp;
}

// The fingerprint lives beside the parses keyed by it; the server reports it and replaces a server running other code.
export { CODE_SALT_ENV, codeFingerprint } from "../records/index.ts";

/* ---------------------------------------------------------------- paths */

export interface ServerPaths {
  root: string;
  dir: string;
  pointer: string;
  socket: string;
  lock: string;
  /** The root's token and last HTTP port, kept across restarts: .coherence/run/http.json, mode 0600. */
  http: string;
}

/**
 * The root as the file system names it: a client in /var/... and a server
 * whose cwd reads /private/var/... must compute the same socket, or each
 * finds nothing listening where it looks.
 */
function canonicalRoot(rootGiven: string): string {
  const root = resolve(rootGiven);
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

/**
 * The paths of one warm server: one per (root, language). The primary
 * language's server (or a single-language project's only one) keeps the
 * plain names; another language's names carry the language (server-python.json,
 * server-python.lock, adapter-python.sock), so each language's server has its
 * own lock and pointer and none waits for another's. The token file is the
 * root's, shared.
 */
export function serverPaths(rootGiven: string, slot?: string): ServerPaths {
  const root = canonicalRoot(rootGiven);
  const dir = join(root, RUN_DIR);
  const suffix = slot === undefined ? "" : `-${slot}`;
  const local = join(dir, `adapter${suffix}.sock`);
  const hash = createHash("sha1").update(slot === undefined ? root : `${root}:${slot}`).digest("hex").slice(0, 12);
  let socket = Buffer.byteLength(local) <= SOCKET_PATH_LIMIT ? local : join(tmpdir(), `coherence-${hash}.sock`);
  if (NAMED_PIPE) socket = `\\\\.\\pipe\\coherence-${hash}`;
  return { root, dir, pointer: join(dir, `server${suffix}.json`), socket, lock: join(dir, `server${suffix}.lock`), http: join(dir, "http.json") };
}

/** The slot a language's server takes at a root: none for the primary language (or when none is named), else the language. */
export function languageSlot(root: string, language: string | undefined): string | undefined {
  if (language === undefined) return undefined;
  return language === readEnforcementConfig(root).language ? undefined : language;
}

interface Pointer {
  pid: number;
  socket: string;
  language: string;
  startedAt: string;
  fingerprint: string;
  /** The secret every request line carries. Absent on a server that predates it. */
  token?: string;
  /** The HTTP port, once HTTP listens. */
  http?: { port: number };
}

/** What .coherence/run/http.json keeps across restarts: the root's token, and the port HTTP last listened on. */
interface HttpRecord {
  token: string;
  port?: number;
}

/** Write a file readable and writable by this user alone, whatever mode it had before. */
function writePrivate(path: string, text: string): void {
  writeFileSync(path, text, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o600);
}

function readHttpRecord(paths: ServerPaths): HttpRecord | undefined {
  try {
    const record = JSON.parse(readFileSync(paths.http, "utf8")) as HttpRecord;
    if (typeof record.token !== "string" || !/^[0-9a-f]{64}$/.test(record.token)) return undefined;
    return { token: record.token, ...(typeof record.port === "number" ? { port: record.port } : {}) };
  } catch {
    return undefined;
  }
}

/** The root's token: the recorded one, else a fresh random one, recorded readable by this user alone. */
function rootToken(paths: ServerPaths): HttpRecord {
  const known = readHttpRecord(paths);
  if (known !== undefined) {
    chmodSync(paths.http, 0o600);
    return known;
  }
  const record: HttpRecord = { token: randomBytes(32).toString("hex") };
  mkdirSync(paths.dir, { recursive: true });
  writePrivate(paths.http, JSON.stringify(record) + "\n");
  return record;
}

/** Whether a given secret is the token, compared in time that does not depend on where they differ. */
function sameSecret(given: unknown, token: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/* ----------------------------------------------------------------- http */

/** What an HTTP app gets from the server it runs in. */
export interface HttpContext {
  root: string;
  /** The server's own adapter; every call waits its turn with the socket's questions. */
  adapter: LanguageAdapter;
  log: (line: string) => void;
  /** Resets the idle timer: an open event stream calls it so a page being read keeps its server. */
  keepAlive: () => void;
}

/** A reading served over HTTP: answers the requests the guard admitted, GET or HEAD only. */
export interface HttpApp {
  handle(request: IncomingMessage, response: ServerResponse, url: URL): void | Promise<void>;
  close(): void | Promise<void>;
}

export type HttpAppFactory = (context: HttpContext) => HttpApp;

export type Admission = { ok: true; url: URL } | { ok: false; status: number; reason: string };

/**
 * The one guard every HTTP request passes, in order: the Host header must be
 * this server's loopback address with its port (a DNS-rebinding page names
 * its own host), the method GET or HEAD (the API is read-only), an Origin,
 * when sent, this server's own, and a fetch the browser marks cross-site is
 * refused; then the token: in the query for the page itself (the address the
 * launcher opens), in the Authorization header for everything else, so no
 * other page can make the browser send it.
 */
export function admitHttp(request: { method?: string | undefined; url?: string | undefined; headers: IncomingHttpHeaders }, port: number, token: string): Admission {
  const own = [`127.0.0.1:${port}`, `localhost:${port}`];
  const host = request.headers.host;
  if (host === undefined || !own.includes(host.toLowerCase())) return { ok: false, status: 421, reason: "refused: the Host header names another server" };
  if (request.method !== "GET" && request.method !== "HEAD") return { ok: false, status: 405, reason: "refused: this server answers GET and HEAD only" };
  const origin = request.headers.origin;
  if (origin !== undefined && !own.some((address) => origin.toLowerCase() === `http://${address}`)) return { ok: false, status: 403, reason: "refused: a request from another origin" };
  if (request.headers["sec-fetch-site"] === "cross-site") return { ok: false, status: 403, reason: "refused: a cross-site request" };
  let url: URL;
  try {
    url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
  } catch {
    return { ok: false, status: 400, reason: "refused: an unreadable address" };
  }
  const authorization = request.headers.authorization;
  const given = url.pathname === "/" ? url.searchParams.get("token") : authorization?.startsWith("Bearer ") === true ? authorization.slice("Bearer ".length) : undefined;
  if (!sameSecret(given, token)) return { ok: false, status: 401, reason: "refused: the token is missing or wrong; open the address `coherence scope` prints" };
  return { ok: true, url };
}

/** Headers every HTTP answer carries. None is a CORS header: no other origin may read anything here. */
const HTTP_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-resource-policy": "same-origin",
};

/* ----------------------------------------------------------------- lock */

interface LockRecord {
  pid: number;
  at: string;
}

/** Lock files a serve() in this process holds: the same pid in the lock does not make a second serve() its owner. */
const heldHere = new Set<string>();

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLock(path: string): LockRecord | undefined {
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as LockRecord;
    return typeof record.pid === "number" ? record : undefined;
  } catch {
    return undefined;
  }
}

function lockAge(path: string): number | undefined {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

/** Create the lock exclusively, naming pid; false when it already exists. */
function tryLock(paths: ServerPaths, pid: number): boolean {
  mkdirSync(paths.dir, { recursive: true });
  let fd: number;
  try {
    fd = openSync(paths.lock, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    writeSync(fd, JSON.stringify({ pid, at: new Date().toISOString() } satisfies LockRecord) + "\n");
  } finally {
    closeSync(fd);
  }
  return true;
}

/** Hand a lock this process created to the server it spawned. */
function handLock(paths: ServerPaths, pid: number): void {
  writeFileSync(paths.lock, JSON.stringify({ pid, at: new Date().toISOString() } satisfies LockRecord) + "\n", "utf8");
}

/** Why the lock is stale, or undefined while its owner may still be a server. */
function staleness(paths: ServerPaths, listening: boolean): string | undefined {
  const age = lockAge(paths.lock);
  if (age === undefined) return undefined;
  const held = readLock(paths.lock);
  if (held === undefined) return age > LOCK_GRACE_MS ? "an unreadable lock" : undefined;
  if (!pidAlive(held.pid)) return `a lock whose owner (pid ${held.pid}) is dead`;
  if (!listening && age > LOCK_GRACE_MS && !(held.pid === process.pid && heldHere.has(paths.lock))) return `a lock whose owner (pid ${held.pid}) never listened`;
  return undefined;
}

/**
 * Remove a stale lock, under a short-lived exclusive guard so two reclaimers
 * cannot both remove it and one of them remove the other's fresh lock. True
 * when the lock is gone after the call.
 */
function reclaim(paths: ServerPaths, listening: boolean): boolean {
  if (staleness(paths, listening) === undefined) return !existsSync(paths.lock);
  const guard = `${paths.lock}.reclaim`;
  let fd: number;
  try {
    fd = openSync(guard, "wx");
  } catch {
    // Another reclaimer is at work; a guard left by a reclaimer that died is removed after a moment.
    const age = lockAge(guard);
    if (age !== undefined && age > 2_000) rmSync(guard, { force: true });
    return false;
  }
  try {
    closeSync(fd);
    // Checked again under the guard: the lock may have been reclaimed and retaken since.
    if (staleness(paths, listening) === undefined) return !existsSync(paths.lock);
    rmSync(paths.lock, { force: true });
    return true;
  } finally {
    rmSync(guard, { force: true });
  }
}

async function listens(paths: ServerPaths): Promise<boolean> {
  try {
    const socket = await connectOnce(socketFor(paths));
    socket.destroy();
    return true;
  } catch {
    return false;
  }
}

/**
 * Take the root for this server process: create the lock, accept it from the
 * client that spawned this process, or reclaim a stale one. Refuses when a
 * live server holds the root.
 */
async function takeRoot(paths: ServerPaths): Promise<void> {
  if (heldHere.has(paths.lock)) throw new Error(`a live warm server (pid ${process.pid}, this process) holds this root: ${paths.root}`);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (tryLock(paths, process.pid)) return;
    const held = readLock(paths.lock);
    // The spawning client created the lock and handed it to this process as soon as spawn returned. (Were this
    // process ever to start first, it refuses, dies, and the client reclaims the dead pid's lock and spawns again.)
    if (held !== undefined && held.pid === process.pid) {
      handLock(paths, process.pid);
      return;
    }
    if (reclaim(paths, await listens(paths))) continue;
    const live = readLock(paths.lock);
    if (live !== undefined && pidAlive(live.pid)) throw new Error(`a live warm server (pid ${live.pid}) holds this root: ${paths.root}`);
    await sleep(50);
  }
  throw new Error(`could not take the lock ${paths.lock}`);
}

/* ---------------------------------------------------------------- server */

interface Request {
  id: number;
  method: string;
  params: unknown[];
  /** The root's token, as the pointer names it. */
  token?: string;
}

/** Methods answered at once, without waiting behind the instrument's queue: they never touch the adapter. */
const IMMEDIATE = new Set(["status", "stop", "http"]);

export interface ServeOptions {
  idleMs?: number;
  /** Called once the socket listens, with the paths. */
  onListen?: (paths: ServerPaths) => void;
  log?: (line: string) => void;
  /** How often the server checks that its root exists and its lock is its own (default 5 s). */
  checkMs?: number;
  /** The reading this server answers over HTTP; without one, the `http` method is refused. */
  http?: HttpAppFactory;
  /** How long an HTTP client may take to send its headers (default 5 s); a test shortens it. */
  httpHeadersMs?: number;
  /** The language this server answers for; the config's primary one when absent. */
  language?: string | undefined;
}

export interface Serving {
  paths: ServerPaths;
  /** Resolves when the server has shut down. */
  done: Promise<void>;
  stop: () => Promise<void>;
}

/** Start the server for a root; resolves once it listens. */
export async function serve(rootGiven: string, options: ServeOptions = {}): Promise<Serving> {
  const slot = languageSlot(resolve(rootGiven), options.language);
  const paths = serverPaths(rootGiven, slot);
  const root = paths.root;
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  const log = options.log ?? (() => {});
  // The code this process runs, read before anything else can change it further: Coherence's and every plugin's the project runs.
  const fingerprint = serverFingerprint(root);
  // The root is taken before a language server starts: a refused server costs nothing.
  await takeRoot(paths);
  heldHere.add(paths.lock);
  /** Whether this server still owns the root; only the owner unlinks the socket, the pointer, and the lock. */
  const owns = (): boolean => heldHere.has(paths.lock) && readLock(paths.lock)?.pid === process.pid;
  let config: ReturnType<typeof readEnforcementConfig>;
  let adapter: LanguageAdapter;
  try {
    config = readEnforcementConfig(root);
    if (slot !== undefined && !config.enforced.includes(slot)) throw new Error(`${slot} is not one of this project's languages (${config.enforced.join(", ")})`);
    adapter = instrumentFor(slot ?? config.language, root, config);
  } catch (error) {
    if (owns()) rmSync(paths.lock, { force: true });
    heldHere.delete(paths.lock);
    throw error;
  }
  const startedAt = new Date().toISOString();
  let warm = false;
  let failed: string | null = null;
  void adapter.ready().then((state) => {
    warm = state.ok;
    failed = state.ok ? null : state.reason;
    log(state.ok ? `${adapter.language} adapter ready` : `${adapter.language} adapter not ready: ${state.reason}`);
    // An adapter whose instrument enumerates the workspace (Pyright) reports when that is done, for the measurement.
    const enumerating = (adapter as { indexed?: () => Promise<unknown>; enumeration?: { sourceFiles: number; latency: number } }).indexed;
    if (state.ok && typeof enumerating === "function") {
      void enumerating.call(adapter).then(() => {
        const e = (adapter as { enumeration?: { sourceFiles: number; latency: number } }).enumeration;
        if (e !== undefined) log(`${adapter.language} instrument enumerated ${e.sourceFiles} source files in ${e.latency} ms`);
      }, () => {});
    }
  });

  mkdirSync(paths.dir, { recursive: true });
  // This process holds the lock, so a socket file left here belongs to a dead or displaced owner.
  if (!NAMED_PIPE && existsSync(paths.socket)) rmSync(paths.socket, { force: true });
  const record = rootToken(paths);
  const token = record.token;

  let queue: Promise<unknown> = Promise.resolve();
  /** Run one instrument call in its turn: the socket's questions and an HTTP reading's never overlap. */
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const turn = queue.then(fn);
    queue = turn.catch(() => {});
    return turn;
  };
  let idle: NodeJS.Timeout | undefined;
  let check: NodeJS.Timeout | undefined;
  let server: Server;
  let finish: () => void = () => {};
  const done = new Promise<void>((r) => (finish = r));
  let stopping = false;
  const connections = new Set<Socket>();
  let http: HttpServer | undefined;
  let app: HttpApp | undefined;
  let opening: Promise<{ port: number; url: string }> | undefined;
  let pointer: Pointer = { pid: process.pid, socket: paths.socket, language: adapter.language, startedAt, fingerprint, token };
  // HTTP (the Scope reading) is the primary server's alone: another language's server never takes the root's port.
  const httpFactory = slot === undefined ? options.http : undefined;

  const onSignal = (): void => void stop();
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    if (idle !== undefined) clearTimeout(idle);
    if (check !== undefined) clearInterval(check);
    // A stopped server answers no signal: a process that serves one root after another holds no handler per stopped one.
    for (const signal of SIGNALS) process.off(signal, onSignal);
    log("stopping");
    if (http !== undefined) {
      const closing = http;
      closing.closeAllConnections();
      await new Promise<void>((r) => closing.close(() => r()));
    }
    await app?.close();
    await adapter.close();
    // server.close waits for every connection to end; a client that never said goodbye must not hold the server up.
    for (const socket of connections) socket.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    // A server that lost the root leaves the socket, the pointer, and the lock to their new owner.
    if (owns()) {
      if (!NAMED_PIPE) rmSync(paths.socket, { force: true });
      try {
        const pointer = JSON.parse(readFileSync(paths.pointer, "utf8")) as Pointer;
        if (pointer.pid === process.pid) rmSync(paths.pointer, { force: true });
      } catch {
        // No pointer to remove.
      }
      // The lock goes last: until it does, a client waits rather than spawning beside this server.
      rmSync(paths.lock, { force: true });
    }
    heldHere.delete(paths.lock);
    finish();
  };

  const touch = (): void => {
    if (idle !== undefined) clearTimeout(idle);
    idle = setTimeout(() => void stop(), idleMs);
    idle.unref();
  };

  /** The instrument as an HTTP app sees it: the same adapter, each call in its turn. */
  const queued: LanguageAdapter = {
    language: adapter.language,
    ladder: adapter.ladder,
    ready: () => enqueue(() => adapter.ready()),
    resolve: (name, hint) => enqueue(() => adapter.resolve(name, hint)),
    references: (definition) => enqueue(() => adapter.references(definition)),
    visibility: (definition, chokepoint) => enqueue(() => adapter.visibility(definition, chokepoint)),
    testFilter: (via) => adapter.testFilter(via),
    refute: (thing, outside, exempt, occasion) => enqueue(() => adapter.refute(thing, outside, exempt, occasion)),
    forget: (files) => enqueue(() => adapter.forget(files)),
    // The server owns the instrument; an app never closes it.
    close: async () => {},
  };

  /** Answer HTTP on loopback, once: the recorded port when it is free, else one the system assigns. */
  const openHttp = (): Promise<{ port: number; url: string }> => {
    if (httpFactory === undefined) return Promise.reject(new Error("this warm server answers no HTTP: it was started without a reading to serve, or it serves a language other than the primary one"));
    const factory = httpFactory;
    opening ??= (async () => {
      const made = factory({ root, adapter: queued, log, keepAlive: touch });
      app = made;
      let port = 0;
      const listener = createHttpServer({ headersTimeout: options.httpHeadersMs ?? HTTP_HEADERS_MS, requestTimeout: Math.max(HTTP_REQUEST_MS, (options.httpHeadersMs ?? HTTP_HEADERS_MS) + 1), connectionsCheckingInterval: 250, keepAliveTimeout: 5_000 }, (request, response) => {
        touch();
        for (const [name, value] of Object.entries(HTTP_HEADERS)) response.setHeader(name, value);
        const admitted = admitHttp(request, port, token);
        if (!admitted.ok) {
          response.writeHead(admitted.status, { "content-type": "text/plain; charset=utf-8", connection: "close", ...(admitted.status === 405 ? { allow: "GET, HEAD" } : {}) });
          response.end(`${admitted.reason}\n`);
          return;
        }
        Promise.resolve(made.handle(request, response, admitted.url)).catch((error: unknown) => {
          log(`http: ${error instanceof Error ? error.message : String(error)}`);
          if (!response.headersSent) response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
          response.end("the reading failed to answer\n");
        });
      });
      listener.maxConnections = HTTP_MAX_CONNECTIONS;
      const listen = (at: number): Promise<void> =>
        new Promise<void>((r, reject) => {
          listener.once("error", reject);
          // Loopback alone: never 0.0.0.0 or ::.
          listener.listen(at, "127.0.0.1", () => {
            listener.off("error", reject);
            r();
          });
        });
      try {
        await listen(record.port ?? 0);
      } catch (error) {
        if (record.port === undefined || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
        await listen(0);
      }
      port = (listener.address() as AddressInfo).port;
      http = listener;
      writePrivate(paths.http, JSON.stringify({ token, port } satisfies HttpRecord) + "\n");
      pointer = { ...pointer, http: { port } };
      if (owns()) writePrivate(paths.pointer, JSON.stringify(pointer) + "\n");
      log(`http listening on 127.0.0.1:${port}`);
      return { port, url: `http://127.0.0.1:${port}/?token=${token}` };
    })();
    return opening;
  };

  const dispatch = async (method: string, sent: unknown[]): Promise<unknown> => {
    // JSON has no undefined: an absent optional argument arrives as null.
    const params = sent.map((p) => (p === null ? undefined : p));
    switch (method) {
      case "status":
        return { language: adapter.language, ladder: adapter.ladder, warm, pid: process.pid, serverPid: adapter.serverPid?.() ?? null, startedAt, fingerprint, root, enumeration: (adapter as { enumeration?: { sourceFiles: number; latency: number } }).enumeration ?? null, engine: adapter.engine ?? null, failed };
      case "ready":
        return adapter.ready();
      case "resolve":
        return adapter.resolve(params[0] as string, params[1] as ResolveHint);
      case "references":
        return adapter.references(params[0] as Definition);
      case "visibility":
        return adapter.visibility(params[0] as Definition, params[1] as Definition | undefined);
      case "testFilter":
        return adapter.testFilter(params[0] as string);
      case "refute":
        return adapter.refute(params[0] as Definition, params[1] as Definition | undefined, (params[2] as string | null | undefined) ?? undefined, (params[3] as Occasion | null | undefined) ?? undefined);
      case "forget":
        // Answered only once the instrument has acknowledged the current text, so the client's next question cannot be stale.
        await adapter.forget((params[0] as string[] | undefined) ?? []);
        return null;
      case "stop":
        setTimeout(() => void stop(), 10);
        return null;
      case "http":
        return openHttp();
      default:
        throw new Error(`unknown method ${method}`);
    }
  };

  server = createServer((socket: Socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    const lines = createInterface({ input: socket });
    lines.on("line", (line) => {
      let request: Request;
      try {
        request = JSON.parse(line) as Request;
      } catch {
        socket.write(JSON.stringify({ id: null, error: "not JSON" }) + "\n");
        return;
      }
      if (!sameSecret(request.token, token)) {
        // The socket may sit in the shared temp folder: a caller that cannot read the pointer gets nothing.
        socket.end(JSON.stringify({ id: typeof request.id === "number" ? request.id : null, error: "unauthenticated: a request must carry the root's token from .coherence/run/server.json" }) + "\n");
        socket.destroySoon();
        return;
      }
      touch();
      const answer = async (): Promise<void> => {
        try {
          const result = await dispatch(request.method, request.params ?? []);
          if (!socket.destroyed) socket.write(JSON.stringify({ id: request.id, result: result ?? null }) + "\n");
        } catch (error) {
          if (!socket.destroyed) socket.write(JSON.stringify({ id: request.id, error: error instanceof Error ? error.message : String(error) }) + "\n");
        }
      };
      if (IMMEDIATE.has(request.method)) void answer();
      else void enqueue(answer);
    });
    socket.on("error", () => {});
  });

  // The pointer, with the token, is written before the socket listens, so no client ever finds a socket it cannot authenticate to.
  writePrivate(paths.pointer, JSON.stringify(pointer) + "\n");
  try {
    await new Promise<void>((r, reject) => {
      server.once("error", reject);
      server.listen(paths.socket, () => r());
    });
    // A pipe has no file mode; the root token still authenticates every client.
    if (!NAMED_PIPE) chmodSync(paths.socket, 0o600);
  } catch (error) {
    await adapter.close();
    if (owns()) {
      rmSync(paths.pointer, { force: true });
      rmSync(paths.lock, { force: true });
    }
    heldHere.delete(paths.lock);
    throw error;
  }
  touch();
  // A root whose reading was opened before answers HTTP from the start, so a page left open reconnects to a restarted server.
  if (httpFactory !== undefined && record.port !== undefined) {
    openHttp().catch((error: unknown) => log(`http did not start: ${error instanceof Error ? error.message : String(error)}`));
  }
  // Lifetime beyond idleness: a removed root (a deleted worktree) or a lock taken by another server ends this one.
  check = setInterval(() => {
    if (stopping) return;
    if (!existsSync(root)) {
      log(`root ${root} no longer exists`);
      void stop();
    } else if (!owns()) {
      log("the root's lock is no longer this server's");
      void stop();
    }
  }, options.checkMs ?? CHECK_MS);
  check.unref();
  options.onListen?.(paths);
  for (const signal of SIGNALS) process.once(signal, onSignal);
  return { paths, done, stop };
}

/* ---------------------------------------------------------------- client */

/**
 * One connection's requests: each line carries the token, and each answer is
 * awaited for a bounded time, after which the request fails with the method
 * it asked, so no client hangs on a server that stopped answering.
 */
export class LineClient {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly socket: Socket;
  private readonly token: string | undefined;
  private closed: Error | undefined;

  constructor(socket: Socket, token: string | undefined) {
    this.socket = socket;
    this.token = token;
    const lines = createInterface({ input: socket });
    lines.on("line", (line) => {
      let message: { id: number | null; result?: unknown; error?: string };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        return;
      }
      if (message.id === null) return;
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      this.pending.delete(message.id);
      if (message.error !== undefined) pending.reject(new Error(message.error));
      else pending.resolve(message.result);
    });
    const fail = (error: Error): void => {
      this.closed = error;
      for (const p of this.pending.values()) p.reject(error);
      this.pending.clear();
    };
    socket.on("error", fail);
    socket.on("close", () => fail(new Error("the warm server closed the connection")));
  }

  request<T>(method: string, params: unknown[] = [], timeoutMs: number = IMMEDIATE.has(method) ? QUICK_REQUEST_MS : REQUEST_MS): Promise<T> {
    countWork("server request");
    if (this.closed !== undefined) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`the warm server did not answer ${method} within ${timeoutMs / 1000} s`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.socket.write(JSON.stringify({ id, method, params, ...(this.token === undefined ? {} : { token: this.token }) }) + "\n");
    });
  }

  end(): void {
    this.socket.end();
  }
}

/** The adapter's questions asked of the warm server over the socket. */
export class RemoteAdapter implements LanguageAdapter {
  readonly language: string;
  readonly ladder: Ladder;
  private readonly client: LineClient;

  constructor(client: LineClient, language: string, ladder: Ladder) {
    this.client = client;
    this.language = language;
    this.ladder = ladder;
  }

  ready(): Promise<{ ok: true } | { ok: false; reason: string }> {
    return this.client.request("ready");
  }
  resolve(name: string, hint: ResolveHint): Promise<Resolved> {
    return this.client.request("resolve", [name, hint]);
  }
  references(definition: Definition): Promise<ReferenceSite[]> {
    return this.client.request("references", [definition]);
  }
  visibility(definition: Definition, chokepoint?: Definition): Promise<Visibility> {
    return this.client.request("visibility", [definition, chokepoint]);
  }
  testFilter(via: string): string {
    return via;
  }
  refute(protectedThing: Definition, outsideOf: Definition | undefined, exempt?: string, occasion?: Occasion): Promise<Refutation> {
    // The exempt folder and the occasion travel too: dropped, a served refutation of an exempting check never staged its outside use.
    return this.client.request("refute", [protectedThing, outsideOf, exempt ?? null, occasion ?? null]);
  }
  /** Drop what the server cached about file contents and re-read the named files; the edit hook calls it before re-checking. */
  async forget(files: readonly string[] = []): Promise<void> {
    await this.client.request("forget", [files]);
  }
  status(): Promise<ServerStatus> {
    return this.client.request("status");
  }
  /** Ask the server to shut down. */
  stopServer(): Promise<null> {
    return this.client.request("stop");
  }
  /** Ask the server to answer HTTP for its reading; resolves to the tokened address a browser opens. */
  openHttp(): Promise<{ port: number; url: string }> {
    return this.client.request("http");
  }
  /** Ends this connection; the server stays warm. */
  async close(): Promise<void> {
    this.client.end();
  }
}

function connectOnce(socketPath: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Open one line client on a socket path, sending the token with every request. */
export async function openLineClient(socketPath: string, token: string | undefined): Promise<LineClient> {
  return new LineClient(await connectOnce(socketPath), token);
}

/** The token the pointer carries, when a server is recorded with one. */
function tokenFor(paths: ServerPaths): string | undefined {
  try {
    const pointer = JSON.parse(readFileSync(paths.pointer, "utf8")) as Pointer;
    if (typeof pointer.token === "string") return pointer.token;
  } catch {
    // No pointer, or unreadable: a server that predates the token needs none.
  }
  return undefined;
}

/** The socket the pointer names when a server is recorded, else the computed path. */
function socketFor(paths: ServerPaths): string {
  try {
    const pointer = JSON.parse(readFileSync(paths.pointer, "utf8")) as Pointer;
    if (typeof pointer.socket === "string") return pointer.socket;
  } catch {
    // No pointer, or unreadable: use the computed path.
  }
  return paths.socket;
}

export interface ConnectOptions {
  /** Spawn the server when none listens (default true). */
  spawn?: boolean;
  idleMs?: number;
  /** The language whose server to connect to; the config's primary one when absent. */
  language?: string | undefined;
  /** How long to wait for a listening server's instrument to finish loading before answering cold. */
  waitWarmMs?: number | undefined;
  /** With spawn off: called once, the first time no server listens, so a caller can start one detached and wait for it within this same call; false when it started none, so the call fails at once instead of waiting for a server nothing will start. */
  onAbsent?: (() => boolean | void) | undefined;
}

export interface Connected {
  adapter: RemoteAdapter;
  /** cold when this call had to spawn the server or the instrument had not finished loading. */
  server: "cold" | "warm";
  /** Why the server's instrument could not load, when it could not: no wait makes it warm. */
  failed?: string | undefined;
}

/**
 * Whether a warm server is recorded for the root's primary language and its
 * process lives: one file read and a signal, never a connection, so a hook
 * may ask it at every stop. It may still be loading.
 */
export function serverRecorded(rootGiven: string): boolean {
  try {
    const pointer = JSON.parse(readFileSync(serverPaths(rootGiven).pointer, "utf8")) as Pointer;
    return typeof pointer.pid === "number" && pidAlive(pointer.pid);
  } catch {
    return false;
  }
}

/**
 * The pids of every language's warm server recorded at the root whose
 * process lives, ascending: one folder listing and a signal each, never a
 * connection, so a hook may ask it at every stop.
 */
export function recordedServers(rootGiven: string): number[] {
  const { dir } = serverPaths(rootGiven);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => /^server(?:-[\w.-]+)?\.json$/.test(name))
    .flatMap((name) => {
      try {
        const pointer = JSON.parse(readFileSync(join(dir, name), "utf8")) as Pointer;
        return typeof pointer.pid === "number" && pidAlive(pointer.pid) ? [pointer.pid] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a - b);
}

/** Wait for a process to exit; signal it when asking was not enough. True once it is gone. */
async function awaitExit(pid: number): Promise<boolean> {
  const gone = async (ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (!pidAlive(pid)) return true;
      await sleep(50);
    }
    return !pidAlive(pid);
  };
  if (await gone(STOP_WAIT_MS)) return true;
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    try {
      process.kill(pid, signal);
    } catch {
      return true;
    }
    if (await gone(2_000)) return true;
  }
  return false;
}

/**
 * Connect to the project's warm server, spawning it detached when none listens.
 *
 * Only the client that takes the root's lock spawns; every other client waits
 * for the winner's socket. A server that answers with another code
 * fingerprint is asked to stop, and the client then starts a fresh one.
 */
export async function connectAdapter(rootGiven: string, options: ConnectOptions = {}): Promise<Connected> {
  const slot = languageSlot(resolve(rootGiven), options.language);
  const paths = serverPaths(rootGiven, slot);
  const root = paths.root;
  const want = serverFingerprint(root);
  let spawns = 0;
  let deadline = Date.now() + SPAWN_WAIT_MS;
  const warmDeadline = Date.now() + (options.waitWarmMs ?? 0);
  let absent = false;
  let lastError: unknown;
  for (;;) {
    let socket: Socket | undefined;
    try {
      socket = await connectOnce(socketFor(paths));
    } catch (error) {
      lastError = error;
    }
    if (socket !== undefined) {
      const client = new LineClient(socket, tokenFor(paths));
      let status: ServerStatus | undefined;
      try {
        status = await client.request<ServerStatus>("status");
      } catch (error) {
        // A server that closed on us is shutting down; the loop finds its successor.
        lastError = error;
        client.end();
      }
      if (status !== undefined) {
        if (status.fingerprint === want && !status.warm && (status.failed ?? null) === null && Date.now() < warmDeadline) {
          client.end();
          await sleep(100);
          continue;
        }
        if (status.fingerprint === want) return { adapter: new RemoteAdapter(client, status.language, status.ladder), server: spawns > 0 || !status.warm ? "cold" : "warm", ...(status.failed ? { failed: status.failed } : {}) };
        if (options.spawn === false) {
          client.end();
          if (options.onAbsent !== undefined) {
            if (!absent) {
              absent = true;
              if (options.onAbsent() === false) {
                throw new Error(`the warm server for ${root} (pid ${status.pid}) runs other code than the Coherence asking, and no replacement could be started`);
              }
            }
            if (Date.now() < warmDeadline) {
              await sleep(100);
              continue;
            }
          }
          throw new Error(`the warm server for ${root} (pid ${status.pid}) runs other code than the Coherence asking; connect with spawning on to replace it`);
        }
        // Stale code: ask the server to go, and make sure it has before starting its replacement.
        try {
          await client.request("stop");
        } catch {
          // It went already.
        }
        client.end();
        if (!(await awaitExit(status.pid))) throw new Error(`the warm server for ${root} (pid ${status.pid}) runs other code and would not exit`);
        deadline = Date.now() + SPAWN_WAIT_MS;
        continue;
      }
    }
    if (options.spawn === false) {
      if (!absent) {
        absent = true;
        if (options.onAbsent?.() === false) throw new Error(`no warm server listening for ${root}, and none could be started`);
      }
      if (Date.now() >= warmDeadline) throw new Error(`no warm server listening for ${root}; start one with: serve`);
      await sleep(100);
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error(`the warm server did not answer within ${SPAWN_WAIT_MS / 1000} s (${lastError instanceof Error ? lastError.message : String(lastError)})`);
    }
    // Only the client that takes the lock spawns; a dead or never-listening owner's lock is reclaimed first.
    if (spawns < SPAWN_ATTEMPTS && (tryLock(paths, process.pid) || (reclaim(paths, false) && tryLock(paths, process.pid)))) {
      const args = [...cliArgs(CLI, "serve", "--root", root), ...(slot === undefined ? [] : ["--language", slot]), ...(options.idleMs === undefined ? [] : ["--idle", String(Math.ceil(options.idleMs / 1000))])];
      const child = spawn(process.execPath, args, { cwd: root, detached: true, stdio: "ignore" });
      child.unref();
      if (child.pid !== undefined) handLock(paths, child.pid);
      else rmSync(paths.lock, { force: true });
      spawns += 1;
    }
    await sleep(50);
  }
}

interface ServerStatus {
  language: string;
  ladder: Ladder;
  warm: boolean;
  /** The warm server's own process. */
  pid: number;
  /** The language server's process, which the warm server started; null while it is not running or where the adapter cannot say. */
  serverPid?: number | null;
  startedAt: string;
  /** Absent on a server that predates the fingerprint: it counts as other code. */
  fingerprint?: string;
  root?: string;
  /** The language server that answers when a plugin drives more than one (TypeScript: tsgo or tsserver); null for the rest. */
  engine?: string | null;
  /** Why the instrument could not load; null while it loads or once it has. */
  failed?: string | null;
}
