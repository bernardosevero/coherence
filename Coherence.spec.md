# Coherence

A prosthetic for proprioception: specs, invariants, and the readings that keep an agent session balanced.
layer: composers

## trust levels
- project-source: Agent-authored text: the adopter's code, specs, docs, and what an agent passes the command line. Never trusted about itself; every claim in it is checked against the code, never taken from it.
- harness: What a host sends the hook on stdin: the event, its session id, and its agent type. The caller Coherence answers, never a writer of the record.
- record: The durable files under .coherence a later session reads back: journal records and runs. Attributed and append-only, or worthless.
- reading: What leaves Coherence for an agent or a human: the injected context, a check's report, a run's printed form, the Scope page. Derived from the model and never stored as truth.
- instrument: The far side of a process boundary: the language server the adapter drives, the warm server that holds it open, and the test runner the totality oracle pass spawns. Only replies cross, and a reply the instrument cannot confirm is a vacuous check, never a pass.
- local-caller (outside): What a browser page or another local process sends the warm server's HTTP port. Any page the user visits can aim a request at loopback, so nothing about the caller is known until the guard admits it.

## layers
- core: shared runtime utilities and cross-layer type definitions with zero imports from higher layers
- substrate -> core: language parsers, adapters, and plugin loading
- engines -> substrate, core: specs, journal, enforcement, observation, economy, and mirrors
- composers -> engines, substrate, core: CLI, hooks, scaffold, relief, and Scope views

## entrances
- journal verbs: an agent records a decision, conjecture, defect, experiment, unable, or escalation, or reads the journal
  handler: journalVerbs in src/journal/cli.ts
  trust: project-source
- work: an agent creates, moves, owns, closes, or inspects a work order, through the journal's verb table
  handler: journalVerbs in src/journal/cli.ts
  trust: project-source
- spec: an agent reads the components, invariants with their state, and every spec problem
  handler: specCommand in src/spec/cli.ts
  trust: project-source
- scaffold: an agent writes a component or an invariant bullet in the complete shape
  handler: scaffoldCommand in src/scaffold/cli.ts
  trust: project-source
- run: an agent verifies the invariants and appends the run record
  handler: runCommand in src/enforcement/cli.ts
  trust: project-source
- refute: an agent stages a break and records the totality oracle going red
  handler: refuteCommand in src/enforcement/cli.ts
  trust: project-source
- serve: the warm language server for this project starts and holds the instrument open
  handler: serveCommand in src/enforcement/cli.ts
  trust: project-source
- economy: an agent asks what must be loaded to change these files safely
  handler: economyCommand in src/economy/cli.ts
  trust: project-source
- calibrate: an agent compares the economy prediction with what sessions actually read
  handler: calibrateCommand in src/economy/cli.ts
  trust: project-source
- mass: an agent reads total and unreached mass per component
  handler: massCommand in src/economy/cli.ts
  trust: project-source
- boundaries: an agent checks component cycles, layers, exposed surfaces, gravity wells, and split clusters, or records a shrink-only baseline
  handler: boundariesCommand in src/economy/boundaries.ts
  trust: project-source
- mirrors: an agent reads hand lists, restatements, migration arrows, and motifs, or asks for standalone write-time advice
  handler: mirrorsCommand in src/readings/mirrors/cli.ts
  trust: project-source
- query: an agent asks one of the fixed questions Scope answers for a human
  handler: queryCommand in src/readings/query/cli.ts
  trust: project-source
- lexicon: an agent reads, reviews, or maintains the settled vocabulary, or checks text against it
  handler: lexiconCommand in src/cli.ts
  trust: project-source
- hooks install: a human installs, removes, checks, or inspects Coherence's hooks for an agent host
  handler: hooksCommand in src/cli.ts
  trust: project-source
- ci install: a human or an agent prints or writes the workflow that runs Coherence on every pull request
  handler: ciInstallCommand in src/lifecycle/ci.ts
  trust: project-source
- ci report: the CI host's job builds the pull request report from the CI session's run
  handler: ciReportCommand in src/lifecycle/ci-report.ts
  trust: project-source
- build: a maintainer, or npm as prepare, compiles the published package from src into dist
  handler: src/build.ts
  trust: project-source
- readme: a maintainer writes the README's and plugins/README.md's generated lists of agent hosts and bundled plugins
  handler: src/readme.ts
  trust: project-source

## invariants
- commands act on the project root: A command run from any folder inside a project acts on that project: the nearest folder up to the top of its git checkout that holds coherence.config.json, else the nearest that holds .coherence, the user's home aside, else the folder it ran in; a write from a subfolder never makes a second store there.
  over: a journal write run from a folder two levels below a project's root, in a git checkout
  via: the command line acts on the project from any subfolder, and vets a record against the project's rejected names
  because: a subagent ran a journal verb from src/ and its records landed in src/.coherence, where no reader looks (df-30b500ca)
  crossing: project-source -> record
  kinds: none
- grammar carries no rejected name: A spec written in Coherence's grammar with every shape name carries no rejected name.
  over: every key of the grammar, every shape of the checklist seed, and every rejected name of Coherence's lexicon
  via: a spec written in the grammar with every shape name carries no rejected name
  because: the grammar, the seed, and the lexicon are three files that can drift apart; if a key or a shape were spelled with a name the lexicon refuses, every honest spec would fail the vocabulary check and the agent would learn to route around the check instead of fixing the spec
  crossing: project-source -> reading
  refuted: renamed a checklist shape to a name the lexicon rejects for invariant -> the totality oracle went red, then green once restored (2026-09-18)
  kinds: none
- a structural defect was an invariant: A failing verdict in the latest run makes a bullet a structural defect only when the bullet was otherwise complete; a requirement with a failing check stays a requirement and is reported with its failing check, never promoted, and an automatic refutation satisfies a chokepoint enforcement's refutation.
  over: every bullet with an entry in the latest run that checked it
  via: a structural defect is an invariant whose satisfaction has been removed; a requirement with a failing check stays a requirement
  because: the lexicon defines a structural defect as an invariant whose satisfaction has been removed, and a bullet that never reached invariant has no satisfaction to remove; calling it one both overstates what the tree had and hides the ordinary case, a requirement whose detector is red because the work is not done. A bullet still shown as an invariant after its chokepoint broke is the other half of the same failure, and an automatic refutation counts because the check itself proved it would report the break
  crossing: record -> reading
  refuted: let a failing verdict force the structural defect state whatever else the bullet lacked -> the totality oracle went red, then green once restored (2026-09-18)
  kinds: none
- the README's lists are generated: The README's and plugins/README.md's lists of agent hosts and bundled plugins are each what src/readme.ts writes from the hosts and each bundled plugin's manifest title and description, and each file carries every block it is owed.
  over: every generated block in README.md and plugins/README.md, against every agent host and every bundled plugin, defaults and opt-in alike
  via: the README's lists of agent hosts and bundled plugins are the ones generated from the hosts and the bundled manifests, each file carrying every block it is owed
  because: the README listed the supported languages by hand beside plugins/README.md's own hand-written tables, and a list typed beside the plugins it names drifts the day a plugin ships or a host is supported, with nothing failing
  refuted: generatedBlocks dropped the opt-in plugins from the short languages list -> "the README's lists of agent hosts and bundled plugins are the ones generated from the hosts and the bundled manifests, each file carrying every block it is owed" went red in readme.test.ts on its own assertion (README.md drifted from the hosts and the bundled plugins' manifests); restored byte for byte, green batched and alone (2026-10-30)
  kinds: none
- package subpath exports ship valid built surfaces: Every subpath export in package.json is listed in tsconfig.exports.json and ships matching compiled .js and .d.ts files in dist/ whose transitive declaration closure has no unrewritten .ts specifiers or broken relative targets, and every pure subpath (*/pure) carries zero node:* imports across both its .js and .d.ts closures and typechecks with zero @types/node globals.
  over: every subpath export in package.json, tsconfig.exports.json, and their compiled dist/ .js and .d.ts closures, plus browser-pure typechecking of records/pure and structure/pure
  via: every package subpath export ships matching built .js and .d.ts with valid relative specifiers and browser-pure declarations
  because: exposing Coherence's decomposed sub-components as standalone libraries fails silently if a subpath export drifts from tsconfig.exports.json, leaves unrewritten .ts declaration specifiers, or leaks Node-only types (such as Buffer or node:child_process) through a type-only import in a pure surface
  crossing: project-source -> reading
  refuted: imported EntranceCandidate in src/structure/entrance-coverage.ts from ../adapters/entrance-candidates.ts, leaking Node-only Buffer and node:child_process into dist/structure/pure.d.ts -> "every package subpath export ships matching built .js and .d.ts with valid relative specifiers and browser-pure declarations" went red in recomposition.test.ts on its own assertion; restored byte for byte, green batched and alone (2026-12-04)
  kinds: none
- hook contributors run selectively and isolate failures: Production runHook executes DEFAULT_CONTRIBUTORS through runContributors (one orchestration path), and a hook runner created via createHookRunner runs only its registered contributors in order while preserving commit-after-write, Stop deduplication and carry-over, nested-project lazy orient when orient is registered, whole-hook deadline with AbortSignal cancellation, and SubagentStop refusal (exit 2, cleared by stop_hook_active) through runHook, isolates throwing or timing-out contributors so other contributors still run while failing closed at SubagentStop only for enforcing contributors (advisory contributors stay advisory), and reports git failures instead of treating them as a clean tree.
  over: createHookRunner with a selective subset of contributors, a throwing custom contributor beside a refusing boundariesContributor, and a broken git directory
  via: createHookRunner runs only its registered contributors, isolates a throwing contributor from a refusal, and reports git failures instead of a clean tree
  because: pluggable hook orchestration must not silently run unregistered lifecycle checks, let one failing custom contributor swallow another contributor's boundary refusal, or mistake a git listing error for a clean working tree
  crossing: harness -> reading
  refuted: removed per-contributor try/catch in runContributors so a throwing contributor sank boundariesContributor's SubagentStop refusal -> "createHookRunner runs only its registered contributors, isolates a throwing contributor from a refusal, and reports git failures instead of a clean tree" went red in recomposition.test.ts on its own assertion; restored byte for byte, green batched and alone (2026-12-04)
  kinds: none
