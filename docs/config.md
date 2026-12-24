# coherence.config.json

The project facts Coherence cannot derive, in one JSON object at the project
root. Every key is optional; an absent key takes the default shown.

```json
{
  "name": "widgets",
  "language": "typescript",
  "ignore": ["vendor", "generated", "fixtures"],
  "test": "npx vitest run -t {filter}",
  "testMatch": "Tests +[1-9][0-9]* passed",
  "testJson": "npx vitest run -t {filter} --reporter=json --outputFile={out}"
}
```

## Adopting one folder of a monorepo

The project root is the folder holding the config. In a monorepo, put the
config, the specs and `.coherence/` in the folder you adopt, say
`apps/billing`, and nothing at the repository root:

- **Hooks.** Run `hooks install` from the folder. It writes the host's
  settings at the repository root, where a host started there reads them,
  and in the folder, for a session started there. `.coherence/.gitignore`
  goes in the folder only. `hooks --check` and `hooks uninstall` cover both
  settings files. The settings at the root reach every engineer who works in
  the repository. To adopt for yourself alone, run `hooks install --host
  claude --local`. It writes `.claude/settings.local.json` at the repository
  root instead, which Claude Code reads wherever in the repository it is
  launched and which is never committed.
- **Which project an event belongs to.** An edit belongs to the folder
  holding the nearest config to the file it writes. A command, prompt or
  stop belongs to the folder nearest its working directory. At the
  repository root, it belongs to the one project below. If there are
  several projects below, the hooks stay silent until the session works
  inside one of them.
- **Orient waits for the project.** A session started at the repository
  root hears one line at its start naming the adopted folder. Its prompts,
  stops and work elsewhere hear nothing. The first edit or command inside
  the folder carries the project's orient, once per session, and from then
  on the session's events are the project's.
- **Outside the project.** An edit, command or prompt elsewhere in the
  repository gets no answer. It reads no spec, walks no corpus and writes
  nothing. A command run at the repository root, such as an `enact` or
  `decide` the hooks printed, acts on the one project below it.
- **Paths.** Every path is relative to the folder, including the `ignore`
  list, `entryDir` and the files git reports as changed.
- **Language servers.** The language server is started on the folder. For
  Python, the repository root is added to Pyright's import search, so
  `from products.billing.models import ...` resolves. No file above the
  folder is indexed.
- **Chokepoint verdicts.** By default a verdict covers the folder alone. It
  says "references searched inside apps/billing only: callers elsewhere in
  the repository were not read" in the reason the run records. The
  `references` key widens the search. A reference found in a folder it names
  is classified like any other and named from the project root
  (`../../posthog/api/search.py:26`). The edit-time check runs only for edits
  inside the project, so a bypass added in another folder is found by the
  next `run`.

With the config at the repository root, nothing here changes.

### Several folders: a registry

To opt in several folders and state their shared settings once, put a
`coherence.config.json` at the repository root that lists them:

```json
{
  "projects": ["products/notebooks", "products/error_tracking"],
  "language": "python",
  "ignore": ["__pycache__", "migrations"],
  "tests": [{ "test": "pytest -q -k {filter}", "testFilterForm": "pytest", "cwd": "." }]
}
```

- **The registry is not a project.** With `projects`, the root is a
  registry. Each listed folder (a leaf) is a project, with its own
  `.coherence/`, journal, runs and lexicon state, whether or not it has a
  config of its own. Without `projects`, a root config is one whole-repository
  project, as before.
- **Adding a leaf.** `coherence adopt <folder>` adds a folder to `projects`
  and creates the registry if there is none. It keeps the file's
  indentation, key order and final newline, and prints the next step: the
  adopt practice, and `scaffold import tach <module>` when `tach.toml`
  declares the folder as a module. It refuses:
  - a path outside the repository;
  - a path that is not a folder;
  - a path already listed;
  - a path inside a listed leaf, or one holding a listed leaf;
  - a root config without `projects`. Adding the key would turn a
    whole-repository project into a registry, so make that change by hand.
- **Inheritance.** A leaf reads the registry's keys unless its own
  `coherence.config.json` sets them. The rules, key by key:

  | Key | Rule |
  |---|---|
  | `name`, `entryDir`, `lexicon`, `projects`, `plugins` | Never inherited. Each belongs to the leaf; a plugin's path is the writer's. |
  | `ignore` | Combined. A name from the registry, a folder's or a file's, applies anywhere in the leaf. A path from the registry is kept only if it lies inside the leaf, and is rewritten relative to it. |
  | `wellKnown` | Combined. |
  | `tests`, `test`, `testJson`, `testMatch`, `testSkip`, `testFilterForm`, `testDir`, `testDirs` | One group. A leaf that sets any of them replaces the registry's whole group. An inherited setup's `cwd` is rewritten from the registry's folder to the leaf, so the registry's `"cwd": "."` runs the tests from the repository root. A setup without `cwd` runs in the leaf. |
  | everything else (`language`, `references`, `latencyBudget`, `interfaceBudget`, ...) | Replaced whole. |

  A relative path in an inherited key resolves against the file that
  declared it. `references` folders are relative to the repository root in
  either file.
- **Routing.** An event belongs to the leaf whose listed folder is the
  longest prefix of the file it writes, or else of its working directory.
  Nothing walks up from there. An event in no listed folder is ignored and
  spawns no git. A session at the root above several leaves hears one line
  naming them.
- **Stray configs.** A `coherence.config.json` the registry does not list
  is never half adopted. `spec --check` at the root (which checks each leaf
  and the registry) and in any leaf names it as "adopted here but not opted
  in".
- **Hooks.** Install once, at the root: `hooks install` writes the settings
  there, never in a leaf, and writes `.coherence/.gitignore` in each leaf.
  `--local` works as above.

A single folder with its own config and no registry works as described
earlier, so one engineer can try Coherence without editing a shared file. A
repository-level lexicon between Coherence's and each leaf's is not read
yet. For now, every leaf keeps its own `lexicon.json`.

## The project

| Key | Default | Meaning |
|---|---|---|
| `projects` | none | At the repository root only: the folders opted in, which makes this file a registry. See [Several folders](#several-folders-a-registry). |
| `name` | the folder's name | The project's name, as Scope and the lexicon's project layer show it. |
| `language` | `typescript` | `typescript`, `python` or `rust`, each read by a plugin bundled with Coherence (`plugins/`): which language server the chokepoint check asks (rust-analyzer for Rust; see [Rust](enforcement.md#rust)), a language declared under `languages`, or one a plugin named under `plugins` provides (`go`, with `"plugins": { "go": "bundled" }`; see [plugins.md](plugins.md#go)). A list (`["python", "typescript"]`) for a project that spans more than one; see [More than one language](#more-than-one-language). Any other name is refused. |
| `languages` | none | Languages Coherence has no adapter for, each read through its own language server; see [A language Coherence has no adapter for](#a-language-coherence-has-no-adapter-for). Each must also be named in `language`. |
| `plugins` | none | The plugins the project runs, each name mapped to `"bundled"` or a path to its folder: a language adapter (new, or wrapping a built-in), syntax tables, a verifier for `via: [form] name`, a lexicon layer. The project's own key, never inherited from a registry. See [plugins.md](plugins.md). |
| `entryDir` | `.` | The folder holding the entry spec, the one that declares the trust levels. |
| `ignore` | none | Folders and files that are not this project's code or prose: vendored code, generated output, fixtures, promo material, notes kept beside the project. A name with no `/` (`dist`, `CHANGELOG.md`, `schema.generated.ts`) matches every folder or file of that name anywhere in the project; an entry with a `/` (`src/generated`, `packages/web/CHANGELOG.md`) is a path from the root. Every walk (the spec, the lexicon check, the readings, mass) leaves them out, and an entry that names nothing is a spec problem. |
| `lexicon` | `lexicon.json` | The project's lexicon file, relative to the root. |
| `wellKnown` | none | Names the project vouches for as well known (its vendors, its own product names), so the lexicon check does not nominate them as nouns to declare. |
| `lexiconSources` | none | Where the project's words are given their meaning, beyond its code: `{ "paths": [...], "elsewhere": [...] }`. `paths` are folders or files in the project (a knowledge base, a terms document, design docs) that `lexicon review <term>` searches for the term, read even when `ignore` keeps them out of the checks. `elsewhere` describes sources outside the repository (a Slack channel, a saved query), which Coherence never reads: review prints them, and an agent settling a term may read them, read-only, citing what it used. An agent consults no source the list does not name. A path outside the project, or one that names nothing, is a spec problem. |
| `restatements` | none | The project facts the mirror reading's count of restatements cannot derive: `{ "data": [...], "scripts": [...], "values": [...] }`. `data` are globs or folders from the root of seed, demo and example files whose literals restate lists on purpose; they stay code for every other reading, unlike `ignore`. `scripts` are globs or folders of standalone scripts, which run alone: a copy there is never told to be held by a test. `values` are regular expressions a deliberate shared value matches; use it sparingly. Nothing an entry excludes leaves the count: `query mirrors` says it as excluded by config, by key and by entry, beside unheld and held, and `--base` reads a fall it causes as reclassified, never as a fix. Justify each entry with a journal decision (the adopt practice says how). The same entries tune write-time advice: it never speaks in a `data` or `scripts` file, never points a write to a home in one, and never names a value `values` matches. `advice` tunes the advice alone and leaves the count as it is: `{ "quiet": [...], "values": [...], "off": [...] }`. `quiet` are globs or paths from the root of files the advice neither speaks in nor points to, beyond the stories, fixtures, mocks and tests it already leaves quiet (a project's own `**/*.fixture.ts`, say); `values` are regular expressions of values it never names, a list when every member matches (`"^claude-"` for model IDs, a utility-class pattern); `off` names classes it never speaks for: `constant`, `list`, `rule`, `parser`, `migration`; a `values` pattern also silences a migration whose retired import (`node:child_process::spawnSync`, say) it matches. Each entry silences what it names and nothing else. The hook reads them from the working tree, so a confirmed entry counts from the next write. When a session declines a message (a `differs on purpose` comment, or the copy written again after it was told), the stop and `query mirrors` propose the entry that would have silenced it and why; nothing writes the config, and the owner confirms each entry. Any other key, or an entry that is not a string or does not compile, makes no reading, and leaves the advice silent until it is fixed. |
| `references` | `"project"` | Where a chokepoint check searches for references: `"project"` (the project alone), `"repository"` (the whole repository), or a list of folders relative to the repository top (`["posthog/api", "ee"]`), searched beside the project. A verdict over less than the whole repository names every folder it searched. Each folder adds to the language server's work: on PostHog, `products/notebooks` with `["posthog", "ee"]` took 15.5 s and 1.1 GB for one check, against 4.8 s and 380 MB for the project alone. |
| `chokepointFrom` | `anywhere` | Which references a chokepoint governs when its bullet has no `from:` line: `anywhere`, `outside the component`, or `outside <folder>`. A bullet's own `from:` overrides it, and every run entry records which governed and who said it. Any other value is refused. See [spec.md](spec.md#which-references-a-chokepoint-governs). |
| `interfaceBudget` | `{ "seconds": 600, "memoryMB": 12288 }` | The most time and memory the Structure reading's interface pass may take; when it runs out, the reading says it is partial. |
| `telemetry` | none | `false` refuses fleet telemetry for this project, whatever each user chose with `coherence telemetry on`; a registry's `false` refuses for every leaf. Telemetry is off unless a user opts in; see [telemetry.md](telemetry.md) for what is sent. |
| `latencyBudget` | `3` | The latency budget: the most seconds a tool hook (PreToolUse, PostToolUse) or a stop may take, counted from its process's start. A tool hook over it says so in its own answer; regulate names the session's calls and stops over it, and orient the last week's calls. These hooks run around every tool call, and a call cycle that feels sluggish is how a hook gets switched off. |
| `peers` | none | The other repositories the project's invariants rely on, each name mapped to `{ "repository": "<owner/name>", "checkout": "<folder relative to the root>", "env": "<VARIABLE>" }`. A bullet's `peer: <name> <path>` line names a file of that repository its test reads; every test command is given the checkout's absolute path in `env` (default `<NAME>_CHECKOUT`), and the run records the commit and blob it read. A checkout that is not there, or does not hold the file, reads not run with how to clone it, never pass. See [spec.md](spec.md#another-repositorys-file). |

## Tests: how a totality oracle is run

A totality oracle names a test (its `via:` line); these keys say how to run one.

| Key | Default | Meaning |
|---|---|---|
| `test` | none | The command that runs tests whose name matches a filter: an argv array the filter is appended to, or a string containing `{filter}`, which runs under `/bin/sh` (below). Without it, a totality oracle cannot run. |
| `testMatch` | none | A regular expression the test output must match to count as a pass, for a runner that exits 0 when no test matched the filter. Without it, the exit code decides. |
| `testSkip` | none | A regular expression a skipped test prints, for a runner that exits 0 when the test skipped: an exit 0 whose output matches it and not `testMatch` reads not run, with the skip's own line and the line before it as the reason, never a fail naming no test. For `go test -v`, `--- SKIP: ` beside a `testMatch` of `--- PASS: `. |
| `testJson` | none | One invocation for every test the bullets name at once: an argv array or a string with `{filter}` (a combined name pattern) and `{out}` (where the runner writes its report). The report may be jest-shaped JSON (`testResults[].assertionResults[]` with `ancestorTitles`, `title`, `status`), pytest's JUnit XML, or pytest-json-report's JSON. Without it, tests run one per invocation through `test`. |
| `testFilterForm` | `regex` | How a name filter is written: `regex` (titles escaped and joined with `\|`, as jest, vitest and node:test read a name pattern) or `pytest` (a `-k` expression). |
| `testDir` / `testDirs` | `__tests__`, `test`, `tests` | A folder name, or a list, whose files are tests, beside the built-in ones. |

A runner whose report is in none of those shapes (Playwright's JSON report,
for one) works through `test` and `testMatch` alone, one test per invocation.

A string `test` or `testJson` runs under `/bin/sh`, not your login shell: no
`source`, no zsh or bash syntax, and no profile. In `sh`, a `.` of a file that
is not there exits the shell at once, before any `||` after it is read, so
`. ./.env || . ./.env.template` stops the command when `.env` is missing. Check
first: `if [ -f .env ]; then . ./.env; else . ./.env.template; fi; pytest ...`,
or move the setup into a script and name it. An argv array runs with no shell
at all. When a batched command writes no report, the reason says that `/bin/sh`
ran it and gives the first line it printed.

On Windows a string command runs under `cmd.exe` instead. The filter and
`{out}` are wrapped in double quotes, and a `"` or `%` in the filter arrives as
`\x22` or `\x25`, which a regex reads as the same character. `cmd.exe` takes at
most 8191 characters, so a `testJson` over many bullets needs an argv array,
which starts an `.exe` such as `node` and not a `.cmd` such as `npx`.

## More than one language

A product with a Python `backend/` and a TypeScript `frontend/` is one
project. List both languages, and give each runner its own test setup under
`tests`:

```json
{
  "language": ["python", "typescript"],
  "tests": [
    {
      "language": "python",
      "cwd": "../..",
      "test": "pytest -c pytest.ini --rootdir . products/widgets/backend -k {filter}",
      "testJson": "pytest -c pytest.ini --rootdir . products/widgets/backend -k {filter} --junitxml={out}",
      "testFilterForm": "pytest"
    },
    {
      "language": "typescript",
      "test": "npx jest -t {filter}",
      "testJson": "npx jest -t {filter} --json --outputFile={out}"
    }
  ]
}
```

**Which language a file is.** Its extension decides: `.py` and `.pyi` are
Python; `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs` are
TypeScript (a `.d.ts` file is neither); `.rs` is Rust. No two languages share
an extension, so there is no per-folder override. The first language listed is the primary
one.

**Which server a chokepoint asks.** One warm server per root and language.
A chokepoint is checked by the server of the language its protected thing is
written in: the language of a file either value names (`seal in
backend/store.py`); else the language the invariant's latest run graded it
with; else each language whose files the component holds, in the listed
order, until one resolves the protected thing. A server starts only when a
check needs it: an edit to a frontend file re-checks through the TypeScript
server alone. The primary language's server keeps the plain file names under
`.coherence/run/` (`server.json`, `server.lock`); another language's carry
its name (`server-typescript.json`). Only the primary server answers the live
Scope reading over HTTP.

**What the hooks keep between calls.** `.coherence/cache/` is transient.
The `.coherence/.gitignore` leaves it out, along with everything else except
the journal, runs, work orders and hook voice. `hooks install` writes it, and
so does any command that makes `.coherence/` itself (a first `run` in a project
without hooks); a `.coherence/` already there keeps whatever its adopter left.
Deleting it costs time, never a result. It holds two things that let a tool
hook pay for what changed rather than for the whole project:

- the run index: the latest chokepoint verdict's files, checked against one
  stat per run file on every read and rebuilt when it does not match;
- the vocabulary a full reading leaves, which an edit compares its own files
  against.

Both are optimizations of a check, so each fails toward the slow, correct
path and says so. A run index that cannot be read, rebuilt or written
(for example, a read-only or root-owned folder, or a lock held past the
wait) makes the edit's check read the whole spec model and run store, and
the edit says it ran without its index and why. A kept vocabulary that is
half-written or unreadable makes the edit take a full coverage reading,
and the edit says so.

Every store is keyed by the identity of the Coherence code that made it, so
an upgrade discards it. Every store is written aside and renamed into
place, so two hooks at once never tear one, and an aside that a crash left
behind is removed by a later write. Nothing parsed from a spec or practice
file is kept between calls: those files are small and are read as they are.

The peer feed keeps, beside its cursor in `.coherence/feed/`, each journal
file's identity (inode, size, modification and change time) as its last
look found them, and reads only the files that changed. Without that memo,
it reads every file.

**Which setup runs a test.** Each test setup takes the keys of the table
above (`test`, `testJson`, `testMatch`, `testSkip`, `testFilterForm`,
`testDir` / `testDirs`), and three of its own:

| Key | Default | Meaning |
|---|---|---|
| `language` | none | The language whose test files this setup claims, by extension: a built-in, or one declared under `languages`. |
| `files` | none | Globs of the test files this setup claims, relative to the root (`*` within a folder, `**` across folders), in place of `language`. |
| `cwd` | the root | The folder the runner starts in, relative to the root: `../..` runs a product's tests from the repository root, against its own configuration. |

A totality oracle's test runs through the setup whose test files define it (a
pytest `def` or `class` of that name, or a quoted title for any other
runner), else the first setup whose test files spell its name, else the first
setup. Every setup runs its tests in one batched invocation. Without `tests`,
the single keys are the one setup, run at the root, as before.

**What a run records.** In a multi-language project each entry carries the
`language` that graded it (a chokepoint) or whose setup ran it (a
totality oracle). The run's `instrument.language` is the language whose server
answered, or the languages joined with `+` when several did, each listed
under `instrument.languages`.

**What each reading reads.** Every reading says, in its output and in its
JSON (`languages`: `declared`, `read`, and each language `unread` with why),
which of the project's languages it read; with one language the line is not
printed and nothing changes. The economy prediction reads each given file in
its own language. The Structure reading (Scope, `query structure`) reads each
component's code with the adapter of each language its files use, starting a
language's server only when that language has component code or a handled
entrance, and merges the languages side by side over the components
they share: no language server reports a reference from Python into
TypeScript, so none is drawn. A language whose server does not answer is
named as not read, with why. Mass, the entrance detection (`scaffold
entrances`) and `scaffold control` read TypeScript, Python and Rust (Rust's
module paths by its crates' folder layout and their Cargo.toml files); a bundled
language with no text scan yet (Go) is named as not read. A language declared
under `languages` is read by none of the readings, and each names it as not
read. Observation maps the
first test setup's pass through the primary language alone and says so on its
record and in the line the run prints.

## A language Coherence has no adapter for

A language with a language server can be checked without any code: declare it
under `languages`, name it in `language`, and the chokepoint check asks that
server, over stdio, through the language server protocol. The server must
report references from a document it has open but not saved, since that is
where the refutation stages its use; one that answers only from an index on
disk (sourcekit-lsp) cannot pass it, and its language needs a plugin
(docs/plugins.md, "A declared language or a plugin").

```json
{
  "language": ["typescript", "toy"],
  "languages": {
    "toy": {
      "extensions": [".toy"],
      "server": ["toy-language-server", "--stdio"],
      "testFilter": "{name}",
      "refute": "import {module}\nlet coherenceProbe = {name}\n"
    }
  }
}
```

| Key | Required | Meaning |
|---|---|---|
| `extensions` | yes | The file extensions the language owns, each with its dot. An extension a built-in adapter reads (`.ts`, `.py`, `.rs`, ...) or another declared language owns is refused. |
| `server` | yes | The language server's command as a list of arguments, speaking the protocol over stdio. A bare program name is found on the PATH; a relative path is the project's. |
| `testFilter` | no | How a `via` becomes the test runner's filter: `{name}` is the via. Without it, the via is passed as written. |
| `refute` | no | The unsaved document the refutation stages beside the protected thing. It must reference the thing: `{name}` is its name, `{module}` its file name without the extension, `{file}` its file relative to the staged document (`./secrets.toy`), `{path}` its file from the root. |

The name is lowercase letters, digits and hyphens, and no built-in's
(`typescript`, `python`, `rust`). A declared language not named in `language`
is refused, so a declaration is never read by nothing. Each document the
adapter opens is sent with the language's name as its language id.

**What a declared language gets.** Names resolve through the server's
`workspace/symbol` and document symbols; references come from
`textDocument/references`, from the project's own files; a test reference is
classified by the test folders, as for every language. A chokepoint grades
broken with its bypasses, or reference-choked, enforced by Coherence's check at
the edit and in CI. The refutation opens the `refute` template as an unsaved
document (outside the exempted folder when the chokepoint governs only
references from outside one) and passes only when the server reports the
reference it holds, and when every file of the language whose text names the
thing holds a reported site: the adapter opens each file of the language
first, since some servers answer only from open documents, and a file the
server still reported nothing in makes the chokepoint read not run, naming the
file, never pass. Each verdict names what answered, as
`toy via toy-language-server (declared in the config)`, and a run records the
language as its instrument. The server runs in the warm server, as the
built-in ones do, so an edit's check stays within the latency budget.

**What it does not get.**

- No rung above reference-choked: the protocol says nothing about visibility,
  so no compiler or checker is credited, and a thing the language would refuse
  to name from outside its module still grades reference-choked.
- No refutation without `refute`: the chokepoint then reads not run, with
  "no refute template declared", never pass.
- No reading: Structure, the economy prediction, mass, entrance detection
  and `scaffold control` do not scan its text, and each names it as not read;
  the mirror reading counts its files among those it left unread; the
  lexicon's member scan opens none of its type bodies.
- No module boundary from a checker, no observation of its tests, and no
  entrance detection.

The spec grammar is in [spec.md](spec.md).
