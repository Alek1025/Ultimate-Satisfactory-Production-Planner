# Architecture, stack and UI

Decided 2026-11-27 after three rounds of a design council on frameworks, architecture and UI
(notes in [`council/notes/`](council/notes/), `a1`–`a3`), plus the owner's decisions at the end of
this file. Read [direction.md](direction.md) first for what the app is.

M0 implements the headless core. The desktop process layout and screens begin at M1. When a decision changes, update this file in the same change.

## Stack

| Layer | Choice | Revisit when |
|---|---|---|
| Desktop shell | Electron: a sandboxed renderer, a typed preload API and Zod-validated IPC | Installer size, startup time or idle memory goes over budget |
| UI and state | React 19, TypeScript, Zustand. Map camera and cursor state live outside React | Multi-pane state causes render churn |
| Map | Tiled Canvas 2D with HTML overlays and inspectors; SVG for dials and sparklines | Pan/zoom drops below 60 fps on a full world |
| World model | Engine `utilityProcess` | Parsing or composing misses the snapshot-ready budget |
| Solver | HiGHS **WASM** in its own `utilityProcess`, behind `SolverPort` | Benchmarks of whole-building cases miss the interactive budget; then try native HiGHS behind the same port |
| Persistence | One SQLite project file (`.ussp`, WAL). Main is the only writer | Crash replay or diff queries get too slow |
| Game data | User-supplied Docs file, a hash-pinned CatalogPack, save inference, plain coordinate grid | Too much manual entry is needed; then consider IoStore/Oodle extraction from the install |
| Tests | Vitest on the pure engine with golden fixtures and property tests; a few Playwright `_electron` end-to-end flows | — |

## Processes

```
+-------------------------------------------------------------------+
| RENDERER  React 19 + Zustand + tiled Canvas 2D; reads view-models |
+---------------------------------^---------------------------------+
                                  | contextBridge + Zod-typed IPC
+---------------------------------v---------------------------------+
| MAIN  sole SQLite writer (.ussp: blobs, snapshots, revision DAG,  |
|       refs, journal, caches) | windows, dialogs | SaveGamesWatcher|
|       [Path 2] TelemetryPoller, MarkerSink                        |
+---------------------------------^---------------------------------+
                                  | typed IPC
+---------------------------------v---------------------------------+
| ENGINE (utilityProcess)                                           |
|  Source.read -> CatalogProvider.resolve -> WorldComposer.compose  |
|  Compiler.compile -> ProblemSpec + fingerprint (taken at dispatch)|
|  Checker.check  (caps, circuits; no LP)                           |
|  VarianceEngine.diff -> {plan, save, delta, evidence[]}           |
|  [Path 2] TelemetryOverlay (ephemeral; never feeds the Compiler)  |
+---------------------------------^---------------------------------+
                                  | MessagePortMain: ProblemSpec in,
                                  | Stage | Final | EngineError out
+---------------------------------v---------------------------------+
| SOLVER (utilityProcess + warm spare)                              |
|  reachability pre-pass, lexicographic HiGHS stages,               |
|  elastic shortfall diagnosis, duals -> sensitivity                |
+-------------------------------------------------------------------+
```

- The solver has **its own process**, so cancelling or crashing a solve never throws away the parsed
  save and World State in the Engine.
- **Cancel or timeout:** kill the solver process and switch to the warm spare. A 500 ms heartbeat
  with 3 missed beats counts as a hang, and memory is capped. A solver crash is reported as an
  engine error, **never** as "Infeasible".
- Lexicographic stages stream their results, so a timeout returns "Partial · stage k of n".
- **As built in M0** (`src/solver/process/`): the host forks one Node process per running solve
  plus the warm spare. Process creation goes through an injectable `spawn`, so M1 can pass
  Electron's `utilityProcess` with the same messages. Inside the process, HiGHS runs on a
  `worker_threads` thread. That keeps the main thread free to send heartbeats (with resident
  memory) during a long synchronous solve, so a missed heartbeat means the process itself is
  stuck. A stage that runs too long is ended by the solve timeout, which gives "Partial".
  - Each objective level of the LP pass and of the integer pass is a stage, and so is the
    diagnosis. The stage total grows when the integer pass or the diagnosis is scheduled.
  - `PlanResult.status` has no error value. A rejected request is `invalid-request`. HiGHS
    errors, WASM traps and an "infeasible" from the always-feasible LP all surface as an
    `engine-error` event.
  - The in-process port (tests, CLI) yields the same events but can only stop between stages.
- **As built in M1** (`src/desktop`): electron-vite builds `main.js`, `engine.js`, `solver.js`
  and `solver-thread.js` (M0's `thread.ts`) into `out/main/`, and `preload.cjs` into `out/preload/`.
  - **IPC contract:** `src/desktop/contract.ts` holds Zod schemas for every request and push event.
    The preload exposes only `window.ussp.invoke(name, req)` and `onEvent`. Every call resolves to
    `{ok, value} | {ok: false, error: {code, message}}`; nothing rejects across the bridge. Main
    validates each request, and checks each response against the contract, so a drift shows up as
    `INTERNAL`. Calls from any page other than the app's own are refused. The channel constants are
    in the dependency-free `channels.ts`, because a sandboxed preload can't load node_modules.
  - **Untrusted renderer:** the window is sandboxed and context-isolated, with no permissions, no
    navigation and no new windows. Main reads only paths it handed out itself in this session: from
    a dialog, the save watcher, the install locator, the recent list, or the sources stored in an
    open project. Any other path is `NOT_ALLOWED`. Every http(s) and ws request is blocked at the
    session, except the dev server's (no network access at runtime).
  - **Solver processes:** only Main can fork utility processes. So the Engine's
    `createProcessSolverPort` gets a *brokered* `spawn`: the Engine asks Main for a process, and Main
    forks `solver.js` and hands both ends a `MessageChannelMain`. Solve traffic then goes straight
    between Engine and solver. Main reports exits and kills on request. The watchdog, warm spare
    and cancel-by-kill stay in the Engine, as in M0. `solver.js` runs the same relay as M0's
    `child.ts` (`src/desktop/solver/relay.ts`), over the port instead of Node IPC.
  - **Engine lifecycle:** calls made before `ready` are queued. If the Engine dies, calls in flight
    fail with `ENGINE_CRASHED`, and solves in flight end with an `engine-error`. Its solver processes
    are killed, and it restarts, up to 3 times a minute. After that it is `failed` until restarted.
  - **Snapshots:** an import stores the whole composed `WorldState` (canonical JSON) in the
    snapshot's observations blob. It also stores the source paths, names and SHA-256s, and the
    snapshot row takes its hashes from `snapshotInput`. Switching snapshots, or reopening the
    project, returns byte-identical provenance. `world:manual` recomposes a snapshot from its own
    files with a new manual layer and stores a child snapshot (`sourceKind: manual`). It is refused
    if a file has changed since the import.
  - **Lifecycle:** new and open (a project is never written over an existing file), save (folds
    the journal), export (`VACUUM INTO`) and close (folds the journal). Pending edits also fold after
    30 s idle and are replayed on open. The last project reopens on launch. Settings and the recent
    list are one JSON file in userData; `USSP_USER_DATA` overrides that folder for end-to-end runs.
  - **SaveGamesWatcher:** follows `<SaveGames>/*.sav` and `<SaveGames>/<id>/*.sav`. It reports a
    save once its size and mtime have held still for 2 s, and imports nothing.
- **As built in M2** (`src/desktop`, contract v2): Charter, Check plan, Draft allocation, forks
  and Options over IPC. src/planning owns the documents, the Compiler, the Checker and the
  receipts; `engine/planning-adapter.ts` is the seam (`planning-domain.ts` implements it).
  - **Plan documents:** `plan:replace` validates a whole charter or network with src/planning and
    journals one `set` edit; `project:edit` still takes path edits. `PlanView.planHash` is
    `planContentHash({worldBase, charter, network})`, so it is the same before and after a commit
    and for two forks with the same content.
  - **Dispatch:** `allocation:draft` captures the ref's working plan (a copy) with its world base.
    The Engine re-reads the snapshot's Docs, save and catalog, refuses any whose SHA-256 changed
    since the import (`FILE`), builds the planning problem and compiles. The fingerprint uses the
    plan's content hash, never a revision id. A compile with no player-entered goal is
    `NO_TARGETS`; other refusals are `COMPILE` with the findings. One solve per ref at a time
    (`BUSY`).
  - **Streaming:** the spec goes through the Engine's solver port; each event is pushed as an
    `allocation` event with the dispatch fingerprint. `allocation:cancel` aborts, and the solve
    ends as `final / partial` (cancelled). Closing the project cancels its solves. Main summarizes
    each complete or partial final with `summarizeAllocation`.
  - **Cache:** only complete solves are stored, under the dispatch fingerprint (`solve_results`,
    `ussp.desktop/allocation@1`). Edits made during a solve never change that key. A dispatch whose
    fingerprint is stored is served from the store unless `reuse: false`. `allocation:lookup`
    compiles without solving, so a reopened project finds its result again.
  - **Forks and Options:** `fork:create` copies the source ref's pending edits in one transaction
    (`ProjectStore.forkRef`). `options:compare` looks up both refs' stored results and passes them to
    `compareOptions`. The sides come back in the order asked, with no ranking.
  - **Atlas and Charter data:** `plan:describe` returns `describeNetwork`'s overlay. `plan:catalog`
    lists item, recipe, generator and transport names from the Docs file, plus unlocks from the save.

### Key interfaces

| Interface | Shape |
|---|---|
| `Source` | `read() → Observations {kind, provenance, hashes}`. Kinds are save, preset, manual and (later) telemetry |
| `CatalogProvider` | `resolve(docsHash, packHash) → Catalog` |
| `WorldComposer` | `compose(layers[]) → WorldState`, with an evidence tier on every field |
| `ProjectStore` | `commit(rev, parents[])`, `ref(name)`, `journal(op)` |
| `Compiler` | `compile(charter, network, world) → {spec, fingerprint}`. As built: `compilePlan({charter, network, world, problem, phase?, context}) → {ok, plan} \| {ok: false, findings}` |
| `SolverPort` | `solve(spec, {signal, timeoutMs, labels}) → AsyncIterable<Stage \| Final \| EngineError>` |
| `Checker` | `check(network, world) → Finding[]`. As built: `checkPlan({charter, network, world, problem?, phase?})`, plus `describeNetwork` for the Atlas |
| `VarianceEngine` | `diff(revision, snapshot) → Variance[]` |
| `TelemetryOverlay` | `view(session, baseSnapshot) → FieldCoverage[]` (Path 2) |
| `Sink` | `emit(markers)`: write-only and opt-in (Path 2) |

## World State

- **Layers, lowest to highest precedence:** `Catalog < Inferred < Observed < Manual`.
- **Manual entries pin the snapshot they were made against.** If a newer save contradicts one, the
  rebase review shows a "Manual vs Observed" conflict instead of silently overriding either value.
- **Evidence tiers are separate from layers:** `OBS` (observed), `DER` (derived), `INF` (inferred),
  `N/A` (unavailable). Every number in the UI carries one.
- **Unknown classes are kept, never dropped.** Anything that depends on them shows as `N/A`.
- **Forks** are what-if branches. **Rebasing** onto a newer save goes through a reviewable diff.
- **As built in M1** (`src/world`): `importWorld({docsPath?, savePath?, catalogPath?,
  expectedCatalogHash?, manual?})` reads the files and `composeWorld` merges them into a
  JSON-serializable `WorldState`. Each `read*Source` reads one input, so switching snapshots only
  re-reads the save.
  - **Layers:** the CatalogPack gives map defaults. The *inferred* layer is the resource an
    extractor's output inventory holds. The save gives positions, kinds, Game Mode overrides and
    extractor links. Manual entries come last.
  - **Tiers:** observed values are `OBS`. Catalog, inferred and manual values are `INF`, as in the
    mockups. Counts and bounds are `DER`. A missing value is `N/A` with a note saying why; it never
    falls back to a guess.
  - **Provenance:** every node field records its winning layer and source id (`<kind>:<sha256>`),
    plus the full stack of offers.
  - **Manual entries** pin `pinnedSave` (the save's SHA-256) and the observed value they saw then.
    A later save whose observed value differs from both raises a `ManualConflict`. The manual value
    still shows, flagged with the conflict.
  - **Failures:** without Docs, a save still gives map facts, while progression and holdings are
    `N/A`. With no inputs you get the empty grid world. A pinned CatalogPack whose hash differs is
    rejected with `WorldImportError` code `catalog-hash-mismatch`.
  - **Persistence:** `snapshotInput` feeds `ProjectStore.addSnapshot` directly.

## Planning (M2: Compiler, Checker, receipts)

`src/planning` turns the player's charter and network into a solver spec, checks them without an
LP, and summarizes solves. `src/planning/index.ts` is the full API. `src/planning/browser.ts` is the
Node-free subset for the renderer; everything except the compiler and the content hash is in it.

- **Documents** (`schema.ts`, Zod, every field defaulted so `{}` is the empty document). Ids may
  not contain `|` or `@`.
  - **Charter:** phases, an active phase, and goals. A goal is an item, an optional site, and one
    cell per phase: `{rate}` or `{maximize: true}`. A blank cell is unconstrained. It also holds
    phase-scoped pins and exclusions (a `phase` of null means every phase), the objective order
    (adding `transport`, corridor load), budgets, raw caps, manual inputs at a site, and solve
    options.
  - **Pins:** `claim` gives a node to one site. `generator` places at least `count` generators;
    the idle ones run at 0%, so a pin never makes the plan infeasible. `recipe` limits a recipe to
    the listed sites.
  - **Exclusions:** a node, recipe, site or corridor.
  - **Network:** black-box sites (position, claim radius, allowed recipes, water). Corridors
    (belt or pipe, an optional tier ClassName, lines, a budget, an item list, bidirectional,
    waypoints). Node claims, circuits (sites, generators with a fuel and a maximum count, external
    MW), and the elevation thresholds (defaults −50 m and +200 m, adjustable by the player).
- **Checker** (`analyze.ts`, `check.ts`): resolves one phase and returns `Finding {code,
  severity: bad | warn | info, message, refs[], tier}`. It flags:
  - an unknown or excluded reference, a duplicate id, a goal item asked for both at a site and
    anywhere, or a phase with no entered goal;
  - a corridor budget above its hardware cap (tier rate × lines), a locked tier, an item the
    corridor medium can't carry, or a corridor length that is N/A;
  - a contended node (more than one candidate site, from claims and claim radii), a node with an N/A
    field, and the elevation flags (DER from the node's own Z; N/A without a position);
  - a circuit with no supply, a site on two circuits, and a locked generator or fuel.

  Every `bad` blocks compiling except `corridor-over-cap`, because the cap still applies.
  `describeNetwork` gives the Atlas each corridor's cap, tier detents (k lines of each unlocked tier)
  and length, plus the circuits and the contended or flagged nodes.
- **Compiler** (`compile.ts`): a phase with no player-entered goal returns `{ok: false}` with
  `no-goals`, and nothing reaches the solver.
  - A network with no sites compiles to the M0 aggregate request.
  - Otherwise the request gains a `network` spec (`NetworkSpec` in `src/solver/types.ts`), with
    every list in canonical order. Reordered equivalent documents give the same fingerprint.
  - The fingerprint is `captureDispatch` over `FingerprintContext` (Docs model, catalog, world
    snapshot, `planContentHash({charter, network, worldBase})`, engine constants), the solver
    version and the request. The spec is a deep copy, so later edits never reach it.
  - `provisional` lists the N/A facts the plan rests on: node elevation and corridor caps.
- **Solver network mode** (`src/solver/model.ts`):
  - Each site has its own item balance. A node is worked by any of its candidate sites, but its
    limit row (at most one extractor) spans them all; that is how contention works. The integer
    pass makes it whole.
  - Corridor flow columns move an item between sites, one column per direction. Each corridor has a
    budget row and a hardware-cap row.
  - A circuit row keeps its sites' linear draw at or below its generators' output plus its external
    MW. Generators burn fuel and supplemental water from their own site's balance and add any
    byproduct, so a circuit is fuel-bound.
  - Generator rates come from Docs: fuel/min = MW × 60 / energy per unit (fluids per m³), and
    water = MW × ratio × 60 / 1000.
  - The aggregate model is unchanged, column for column, so the M0 regressions still hold.
  - `PlanResult.network` reports sites (imports, exports, deliveries, surplus), corridor flows by
    item, circuits (whole-building and linear draw, generation, generator lines), nodes and goals.
- **Receipts** (`receipt.ts`): `summarizeAllocation(plan, final)` rechecks whole buildings before
  reporting "passed": entered targets, one extractor per node, ports within the fastest unlocked
  belt or pipe, corridors, circuits and budgets.
  - **Standing:** `checked`, or `provisional` when the result is partial or not proven, rests on
    N/A facts, or fails the recheck.
  - **Sensitivity** comes from the duals. A row that binds at some level lists its shadow price per
    level. A row that binds at no level keeps the allocation for any capacity from its use up to the
    next hard limit. Ranges below a binding row are not computed (HiGHS RHS ranging is not wired).
  - `compareOptions` puts the metrics side by side with B − A deltas and the note "No ranking; your
    objective order decides". It has no ranking field.
- **Game data:** Docs generators (`FGBuildableGenerator*`) are parsed into `GameData.generators`.
  The problem builder adds the unlocked fuel and nuclear generators and the unlocked belt and pipe
  tiers. Geothermal is left out: it is not a fuel-bound source.

## Persistence (`.ussp`)

| Table | Holds |
|---|---|
| `meta` | File format markers and creation time |
| `blobs` | Content-addressed canonical JSON, compressed with zstd |
| `world_snapshots` | Parent snapshot, `source_kind`, and save, Docs and catalog hashes |
| `plan_revisions` | `world_base`, `charter_blob`, `network_blob`, message. `parents[]` (forks; a rebase has two parents) are rows in `revision_parents`, in order |
| `refs` | `main`, forks and `HEAD` (symbolic: it names another ref) |
| `journal` | Pending edits against a ref's head. Folded into a revision on save or after 30 s idle, and replayed on startup |
| `solve_results` | Keyed by `spec_fingerprint` |
| `variance_reports` | Keyed by snapshot and revision |

- **Implementation (M0, `src/project`):** Node's built-in `node:sqlite` and `node:zlib` zstd, with no
  native add-ons. The file has `application_id` "USSP" and a `user_version` schema number; a newer
  schema is refused. Writes use WAL with `synchronous = FULL`.
- **Crash safety:** every write is one transaction. A journal op is checked against the working state
  before it is stored, so replay can't fail on a sound file. A fold writes the revision, moves the
  ref and marks its journal rows `folded_into` in one transaction. Revision and snapshot ids are
  content hashes with no timestamp, and a retried op id is a no-op. New projects and exports are
  written to a temporary file and renamed into place.
- **Exporting** a project uses `VACUUM INTO`, which writes a standalone copy of the file.
- **The fingerprint covers every input:** the Docs model, catalog, world snapshot, plan revision,
  options, engine constants and solver version. It is taken when the solve is sent, and results are
  never re-keyed on import. Together these fix the v1 stale-result bugs (rewrite notes §8).

## Game data and licensing

- **Zero bundled game-derived assets.** The MVP uses:
  - the player's Docs file;
  - a hash-pinned **CatalogPack** with default node resources, purities and well links, supplied by
    the player;
  - inference from the save, e.g. an existing extractor gives a node's resource;
  - a plain coordinate grid as the map.
- Reading the catalog straight from the install (IoStore + Oodle) comes after M3.

## Path 2 hook (after M3)

- Live telemetry is one more `Source` of kind telemetry. It only feeds `TelemetryOverlay`, which
  tracks:
  - per-field coverage
  - a 10-minute rolling median with a minimum sample count
  - expiry, after which values become unknown
- It **never** enters solver inputs or the save-based variance.
- Its only path into the plan is the player choosing **"Capture as snapshot"**, which writes a
  `world_snapshot` with `source_kind = telemetry`.
- Exporting map markers is a `Sink`.

## UI: "Surveyor Blueprint"

The central metaphor is **as-designed vs as-built**. The plan is the drawing, and each save is a
site survey. Differences come back as **redlines**, which are facts the player resolves with
**Amend plan** (creates a draft revision) or **Keep plan** (records a disposition).

- **Themes:** dark ("blueprint slate") and light ("topographic vellum") with a toggle. All colours
  are semantic tokens (`--bg`, `--panel`, `--panel-2`, `--line`, `--ink`, `--muted`, `--accent`,
  `--ok`, `--warn`, `--bad`, `--plan`). The values are in the final mockups.
- **Type:** UI font system-ui / Segoe UI; numbers and hashes in a monospace font. Sizes are
  12 (uppercase micro labels), 14 (body), 18 (section titles), 26 (screen titles) and 30 (key
  numbers). Radius 8 px.
- **Shell:**
  - **Status bar (48 px):** project and fork@revision, world snapshot chip, Docs/catalog hash, live
    status, theme toggle, **Check plan**, and the primary **Draft allocation** button.
  - **Left rail (180 px, collapsible to 64 px):** the project block, then navigation, then a footer
    with snapshot, journal and solver status.
  - **Right inspector:** 420 px wide.
- **Chips:** evidence chips are `OBS`, `DER`, `INF` and `N/A`; layer chips are `CATALOG`,
  `INFERRED`, `OBSERVED` and `MANUAL`.
- **Colours:** a "Manual vs Observed" conflict uses `--warn`; infeasible or over-cap uses `--bad`.

### Screens

| Screen | Purpose | Mockup |
|---|---|---|
| First run | Start a project from the game install, a catalog pack, or a console survey or preset, shown over a coordinate grid | `a3-sol.html` frame 1 |
| World & Library | Layer stack with per-field provenance, rebase review, sources (Docs, CatalogPack, console survey, live) and unknown classes | `a3-sol.html` frame 2 |
| Atlas | The map: sites, corridors with budget-width strokes and tier detents, contended nodes, sensitivity, a phase scrubber | `a3-opus.html` frames 1–2 |
| Charter | Goals × phases matrix, phase-scoped pins and exclusions, hard constraints, objective order, the Draft allocation receipt | `a3-sol.html` frame 3 |
| Options | Two forks on the same snapshot and targets, with a factual tradeoff receipt: "No ranking; your objective order decides" | `a3-sol.html` frame 4 |
| Redline | Survey strip of autosaves, as-built over as-designed, variance clouds, grouped variance list, evidence chain, Amend / Keep | `a3-opus.html` frame 3 |

The final mockups are in [`council/mockups/`](council/mockups/) (`a3-*.html`; earlier rounds are
kept for reference). **The contour terrain drawn in them is a placeholder:** terrain is a stretch
goal, and the planned map is the plain coordinate grid.

**UI fixes to make before implementing:**
1. Unify the shell chrome of the two mockups: one theme control, the same rail collapse, and solver
   status in the rail footer.
2. Apply the colour rules above consistently, and style layer and evidence chips the same way
   everywhere.
3. Let Redline's variance list scroll so it never clips. Link the Atlas phase scrubber to the
   Charter's phases.

**As built in M1 (renderer, `desktop/`):** Vite root `desktop/`, entry `desktop/index.html` with a
CSP that allows no network origin. React 19 + Zustand (`desktop/src/store.ts`) holds copies of
what Main returns or pushes over `window.ussp` (`src/desktop/contract.ts`), plus view state.
- **Shell:** fixes 1 and 2 above are applied. One theme control (the `Settings.theme`, resolved
  against the OS when `system`), one rail collapse (`Settings.railCollapsed`), and engine and
  solver status in the rail footer. Evidence and layer chips are single components
  (`components/chips.tsx`). Redline stays disabled in the rail until M3 (Check plan, Draft
  allocation, Charter and Options arrived in M2; see below).
- **Screens:** with no project open, a welcome view offers new, open and recent projects. A
  project with no snapshot shows First run. It reads install folders on arrival (this imports
  nothing), lists detected Docs files and saves, and offers a CatalogPack picker. The console
  survey path stays disabled until manual entry has an IPC call. After that come Atlas and
  World & Library. World & Library has the layer stack, per-field provenance for the selected
  node, evidence counts by field, the library cards, snapshots with "Use as base", unknown classes
  and save settings. Manual vs Observed conflicts are shown as facts; choosing between them waits
  for rebase review (M3).
- **Atlas:** the camera and cursor live outside React (`atlas/camera-store.ts`). Grid lines and
  node markers are drawn into cached 256 px tiles at the camera scale, so panning only blits.
  During a zoom the old tiles are stretched, and they are rebuilt crisp about 140 ms after the
  scale settles. Labels and the selection are drawn on top every frame. Purity is shown by fill,
  not colour: pure is filled, normal is an outline, impure is dashed and N/A is faint. Well cores
  are rings and geysers are triangles. **All labels and readouts are raw save coordinates in cm,
  shown in metres (X east, Y south), north up**, so grid labels and every position field agree.
  The empty grid is framed on the world square (rewrite notes §7). That square is a frame only:
  no map image or terrain is drawn.
- **Tests** (`test/renderer/`) cover the camera, grid steps, tiles and hit index, and the
  view-model helpers. They also check that `desktop/` holds no non-source files and no network
  URLs, and that UI strings contain no recommendation words (`should`, `recommend`, `best`,
  `upgrade`). That is an early, partial version of the M3 lint.

**As built in M2 (renderer, `desktop/`):** plan state is its own Zustand store
(`desktop/src/plan-store.ts`) so plan edits never re-render the shell. It holds copies of the
working `PlanView`, the Charter and network parsed with `src/planning/schema.ts`, the last
`CheckReport`, the current Draft allocation run, forks and the Options comparison. Edits replace
the whole document (`plan:replace`, one `opId` each) in order. The change shows at once, and a
refused write reloads the stored plan, so the screen never shows what Main did not keep. Pure
view-models are in `desktop/src/plan/view.ts`; the renderer imports only Node-free planning code
(schemas, types, `elevationFlag`).
- **Shell:** Check plan runs the Checker (no LP) for the selected phase and opens the Charter.
  Draft allocation is enabled only when the selected phase has a target the player entered (a
  positive rate or "max"). While a solve runs it becomes Cancel · stage k of n.
- **Phase:** one selected phase is shared by the Charter (column highlight, inspector) and the
  Atlas phase scrubber (UI fix 3). Check plan, `plan:describe`, Draft allocation, `allocation:lookup`
  and `options:compare` all take it. "Use for Draft allocation" sets the Charter's `activePhase`.
- **Charter:** the goals × phases matrix, where each cell is a rate, "max" or blank
  (unconstrained), and goal items come from `plan:catalog` names. It also has phase-scoped pins
  (node claim, generators, recipe) and exclusions (node, recipe, site, corridor), corridor
  budgets with their hardware caps, raw caps, Somersloop and Power Shard budgets, and the objective
  order (up/down). The inspector shows the Check plan findings and the receipt.
- **Receipt:** status (a solver failure is "Engine error", never "Infeasible"; a stopped solve is
  "Partial · stage k of n"), a stage bar, ref · phase · fingerprint, and Provisional or Checked
  from the compiler's `AllocationReceipt`. "Passed" appears only when the compiler's whole-building
  recheck passed. When the plan changed after dispatch, the receipt says so and keeps the
  dispatched fingerprint. A finished solve of the open ref, from any window, triggers
  `allocation:lookup`, so the stored result for the current content shows without solving.
- **Atlas:** the plan overlay (`atlas/plan-layer.ts`) is drawn in screen space every frame, above
  the cached tiles. It has black-box sites (a folded-corner box), and corridors whose stroke width
  scales with the budget. Belts are solid and pipes hollow; a load over the budget or cap is
  `--bad`. It also shows contended nodes as dashed `--warn` rings and elevation flags as triangles
  from each node's own Z. Node colour stays the resource (with the M1 resource filter) and fill
  stays purity. The Plan card places sites (a click on a node uses its position) and draws belts or
  pipes from a site through bends to another site. The corridor inspector has a budget dial with
  tier detents from `plan:describe` (k lines of an unlocked tier), the hardware cap tick, the
  planned load, the hardware settings, the per-item flows and the sensitivity rows. A binding row
  shows only shadow prices per objective level, with no lower bound. The site inspector shows the
  allocation's ports, nodes worked, buildings, entered phase deliveries, claim radius and circuit.
- **Options:** two forks chosen by the player, kept in the order chosen. Each has a mini map, a
  metric strip and a fact table. The tradeoff receipt (`compareOptions`, or the same facts from both
  results) has a fixed row order, deltas as plain B − A in neutral ink, and the note "No ranking;
  your objective order decides". A side with no stored allocation can be drafted from there.
- **Tests:** `test/renderer/plan-geometry.test.ts` covers corridor hit testing, the label anchor,
  stroke width and dial snapping. `plan-view.test.ts` covers matrix edits, entered-target gating,
  status labels, sensitivity, the overlay and fixed-order tradeoff rows. `plan-store.test.ts`, with
  a fake bridge, checks ordered writes, the reload after a refused edit, that edits during a solve
  keep the dispatched fingerprint, NO_TARGETS handling, and the solve-event reducer.

## Milestones

| Milestone | Ships | Exit criterion | Not in it |
|---|---|---|---|
| **M0 — Port and prove** (headless) | v1 save and Docs parsers as pure modules, with the rewrite-notes traps as tests; the six golden fixtures; the HiGHS WASM `SolverPort` with v1's regressions (Obsidian Gears 6,340 Iron Plate/min; Max Milestone Multiplier 106.67 Rotor/min); `.ussp` schema and crash replay; dispatch fingerprint; a CLI | Fixtures green from the CLI; a kill during a write replays cleanly; a solver crash surfaces as an engine error | Electron, any UI, corridors |
| **M1 — Shell and Atlas** | Electron with three processes and a warm spare; save watcher; First run; World & Library; `WorldComposer` with evidence chips; Atlas on the coordinate grid; **both themes with a toggle**; open, save and export | A clean install opens the grid, imports Docs, a save and a pack, renders the layers and persists the `.ussp` | Solver in the UI, corridors, Redline, telemetry |
| **M2 — Charter, corridors, Draft allocation** | Charter; corridors with budgets, tier detents and hard caps; node elevation flags; fuel-bound circuits; contention; Check plan; streaming Draft allocation; sensitivity from duals; forks and Options | Charter → Draft allocation → commit → reopen reproduces the same fingerprint and result | Variance, rebase review, telemetry, any "what to build next" output |
| **M3 — Redline** | `VarianceEngine` (extraction, corridors, circuits, machines); survey strip; clouds; evidence chains; Amend / Keep; rebase review with Manual vs Observed; variance cache | A later save of a fixture session gives evidence-backed deltas matching a hand-written expected list | Telemetry, marker export, IoStore, native HiGHS |

### Verification invariants

These are enforced by tests from the milestone where they first apply.

- **M0:**
  - **Fingerprints are deterministic.** Reordered equivalent inputs give the same fingerprint, and
    changing any input misses the cache.
  - **Solver failures are never "Infeasible".** Crashes, out-of-memory and hangs show as engine
    errors, and stopping between stages shows "Partial · stage k of n".
  - **Journal replay is durable and idempotent,** even when Main is killed mid-commit or mid-fold.
    An exported `.ussp` stands alone.
  - **Unknown classes are kept byte-for-byte.** Missing fixtures **fail** CI; they are never
    skipped.
- **M1:**
  - **The release package contains zero game-derived assets.** An offline clean install opens the
    grid, and a CatalogPack with a hash mismatch is rejected.
  - **Provenance survives switching snapshots.**
- **M2:**
  - **Edits during a solve don't change the result's fingerprint;** the result keeps the
    fingerprint from dispatch.
  - **Whole buildings are rechecked before "Passed".**
  - **Draft allocation requires player-entered targets.**
  - **Receipts never rank options.**
- **M3:**
  - **Provenance survives a rebase.**
  - **No recommendations in the UI:** a lint test rejects recommendation wording ("should",
    "recommend", "best", "upgrade", imperative build verbs) in UI strings.
- **Path 2:** **Telemetry leaves solver inputs and variance untouched:** `ProblemSpec`, its
  fingerprint and save variance stay identical while the overlay changes.

## Owner decisions (2026-11-27)

1. **Themes:** ship both dark and light with a toggle from M1. Custom or more complex user themes are
   a **stretch goal**; keeping every colour a semantic token keeps that possible.
2. **Terrain and heightmap:** a **stretch goal**. M0–M3 have no terrain import, hillshade or contour
   tiles; the map is the plain coordinate grid.
3. **Headlift:** no sampling along corridors, pump placement or tunnel segments for now. Instead each
   node is **flagged if it is underground or very high**, based on its own Z position. Corridor
   headlift moves to the terrain stretch goal.
4. **Live feed (Path 2):** strictly **after M3**.

## Top risks for a solo developer

- **Scope sprawl:** six screens across three processes. Mitigation: keep each milestone's "not in"
  list, and ship M0 headless before any UI.
- **Save-format drift after game patches:** mitigated by the golden fixtures in CI, keeping unknown
  classes, and failing soft to `N/A`.
- **Slow WASM MIP solves:** mitigated by the isolated solver process, the non-LP `Checker`
  pre-check, partial stages, and a native HiGHS fallback behind `SolverPort` if benchmarks demand it.
