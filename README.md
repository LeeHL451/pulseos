# PulseOS

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/pulseos-logo-dark.svg">
    <img alt="PulseOS" src="assets/logo/pulseos-logo-light.svg" width="420">
  </picture>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
</p>

A platform for MR pulse sequence development with an LLM in the loop. It is built from [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugins: a slim chat panel on the left, an interactive sequence viewer on the right, and a [pypulseq](https://github.com/imr-framework/pypulseq) backend. Every sequence element has a stable ID, so it can be referenced in chat and changed from there.

The plan and milestones are tracked in POS-4. Milestones land as stacked pull requests; the stack is at **M4: the viewer**: chat on the left, the interactive sequence viewer on the right. The model builds, inspects, edits and compares the 2D GRE; every element can be clicked into chat as `[[gre2d:excitation.rf|r1]]`, and references in chat highlight the element in the viewer.

## Layout

```
dsh/                 DeepSeek Harness, git submodule pinned to one commit
packages/<group>/    PulseOS DSH plugins (pnpm workspace)
  seq/scanner-profile  ctx.scannerProfile: swappable scanner limits
  seq/protocol         shared types: element IDs, sequence model, revision records, [[id]] tokens
  seq/service          ctx.pulseSeq: confined builds, session revisions, model store
  seq/tools            seq_* model tools (status, build, set params, edit recipe, diff, ...)
  seq/refs             [[element id]] references in user messages -> logged model context
  seq/viewer           Web client: right-sidebar waveform viewer, inspector, k-space trajectory tab, reference chips
  app/brand            Web client: PulseOS mark, wordmark and hero banner in DSH's brand slots
  sim/protocol         pulseos.sim/1 MCP tool contract, simulation records, [[sim:...]] tokens
  sim/library          parameter-set loader and resolver (pulseq-cest YAML library)
  sim/service          ctx.pulseSim: the MCP client of simulation engines; queue, result cache, session runs
  sim/tools            sim_run / sim_summary model tools, [[sim:...]] reference context
  sim/viewer           Web client: right-sidebar Simulation page (image, k-space, ADC signal; Z-spectrum, MTRasym)
sims/                MCP simulation engines, separate programs (mrzero-mcp: MRzero, AGPL, Docker; bmc-mcp: BMCTool, MIT)
apps/pulseos/        cordis.patch.yml: the PulseOS overlay on a DSH profile
profiles/scanner/    scanner profile JSON files, shared by TypeScript and Python
profiles/sim-library/  simulation parameter library: pulseq-cest YAML entries, sidecars, parameter sets
python/              pulseos_seq: recipes, SeqBuilder, element IDs, model JSON, build runner
scripts/             bootstrap, DSH launcher, boot smoke, sim-library sync
```

## Requirements

- Node.js >= 24.9 and pnpm 11 (`corepack enable` picks the pinned version)
- [uv](https://docs.astral.sh/uv/)
- git

## Setup

```sh
git clone --recurse-submodules https://github.com/mikecjz/pulseos.git
cd pulseos
pnpm run bootstrap
```

`bootstrap` checks out the DSH submodule, installs and builds it (`build:artifacts`, a few minutes), installs this workspace, builds the viewer bundle and creates the Python environment. Run it again after moving the DSH pin; after editing `packages/seq/viewer/src/client` or `packages/app/brand/src/client`, run `pnpm run build`.

## Simulator (optional)

The Simulation page and the `sim_*` tools run the sequence through a simulation engine: an MCP server that `ctx.pulseSim` starts on demand. Nothing to configure: open the Simulation tab and press Simulate. On a machine without Docker, the first run sets the engine up (a uv environment and the BrainWeb phantoms; minutes, needs network). `pnpm run sim:setup` does that ahead of time. On the lab GPU box, with the Docker image built (`docker build -t pulseos/mrzero-mcp:dev sims/mrzero-mcp`), the engine runs in Docker on GPU 0. See [sims/README.md](sims/README.md).

## Run

```sh
pnpm run web               # DSH Web UI with the PulseOS overlay
pnpm run dsh <profile> ... # any DSH profile with the overlay, e.g. `pnpm run dsh headless "task"`
```

In the Web UI, the sequence viewer opens on the right as soon as a session exists, showing the "Start from template" page until something is built: a grid of templates with waveform previews, and "Start from scratch", which hands a description of a new sequence to the model. Pick a template, ask the model to build the sequence (for example "Build the 2D GRE"), or click "Build gre2d with defaults". If you close the viewer it stays closed for that session; reopen it from the right sidebar's "+" as "Sequence viewer". A session can hold several sequences (variants of a protocol, say): the tabs above the toolbar switch between them, "＋ New" adds one (a copy of the current sequence, the gre2d defaults, or empty), and Rename and Delete manage them; the model has `seq_new_sequence`, `seq_switch_sequence` and `seq_list_sequences`. A workspace is one project; see [packages/seq/service](packages/seq/service/README.md#workspaces-sessions-and-sequences) for the hierarchy. Click an element to inspect it, press `R` or "Reference in chat" to put it into your message, or type `@` and pick from "Sequence". Without a model key, the viewer's empty state can still build the default recipe. The toolbar's "New…" reopens that page to build one of pypulseq's example sequences (EPI, TSE, HASTE, MPRAGE, ...) as the active sequence's next revision, and "Open .seq…" renders any `.seq` file read-only without adding it to the session.

`web` without `--port` serves on the first free port from 3080 upward (3081, 3082… when another checkout on a shared server already holds 3080) and prints the chosen URL; open the `dsh web:` link, which carries the login token. An explicit `--port <port>` is used as given and fails if that port is taken.

The launcher runs the DSH CLI from `dsh/` source and passes `apps/pulseos/cordis.patch.yml` as `--patch`. `DSH_HOME` defaults to `.dsh-home/` in this checkout, so development profiles and credentials stay out of `~/.dsh`; export `DSH_HOME` to override. A model call needs `DEEPSEEK_API_KEY` or a key saved on the Web Models page.

## Checks

```sh
pnpm run typecheck     # tsc -b; DSH vendor packages are referenced projects
pnpm run lint          # oxlint
pnpm run test          # vitest: units, headless and browser composition tests (scripted keyless model)
pnpm run smoke:boot    # keyless: boots `dsh web` with the overlay
pnpm run build         # viewer client bundle (needed by `web` and the browser test)
pnpm run test:python   # pytest, python/
pnpm run test:sim      # pytest, sims/mrzero-mcp (needs `uv sync --project sims/mrzero-mcp`; torch is large)
pnpm run test:sim:bmc  # pytest, sims/bmc-mcp (needs `uv sync --project sims/bmc-mcp`)
```

## How PulseOS uses DSH

- DSH is not forked. PulseOS code lives in this repository's packages and is added to a DSH profile by the overlay in `apps/pulseos/`.
- PulseOS sources import `@deepseek-ai/*` packages by name. `tsconfig.base.json` extends the DSH base config, whose `paths` resolve those names to `dsh/` source; vitest and the tsx loader in the DSH CLI use the same mapping.
- To move the pin: `git -C dsh fetch --depth 1 origin <sha> && git -C dsh checkout <sha>`, run `pnpm run bootstrap`, run the checks, and commit the submodule change on its own.

## Scanner profiles

Scanner limits live in `profiles/scanner/<id>.json`. The default is `generic` (3 T, 40 mT/m, 150 T/m/s). See [profiles/scanner/README.md](profiles/scanner/README.md) for fields and how to select another scanner.

## Simulation parameter library

A simulation names a parameter set, a map from tissue to a pulseq-cest YAML entry in `profiles/sim-library/`. Engines read the same YAML, so one library serves MRzero and Bloch-McConnell engines. Entries from the upstream [pulseq-cest-library](https://github.com/kherz/pulseq-cest-library) are pinned by sidecar but not committed, because upstream has no license. The first simulation that needs them downloads them into `.pulseos-data/sim-library/` (`pnpm run sim-library:sync` does it ahead of time). The Simulation panel simulates the revision the Sequence tab shows, with the set picked in its params picker (default per phantom: `brainweb-3t`, `tubes-3t`); every run records the set it used. See [profiles/sim-library/README.md](profiles/sim-library/README.md).

## License

PulseOS is released under the [MIT License](LICENSE). The `dsh/` submodule (DeepSeek Harness) and other third-party dependencies are covered by their own licenses.
