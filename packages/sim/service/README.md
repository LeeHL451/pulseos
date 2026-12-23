# @pulseos/sim-service

`ctx.pulseSim` is the only MCP client of the PulseOS simulation engines. It turns a sequence revision into its `.seq` text and runs it on an engine. It also caches results by content, queues jobs, and records every run in the session log. The panel routes and the `sim_*` model tools both go through it. The model never talks to an engine directly.

## Service

| Method | Purpose |
|---|---|
| `run(session, request, signal?)` | Queue a simulation of `request.rev` (default: the latest revision) on `request.phantom` with `request.engine` and the parameter set `request.params` (default: `defaultParams[phantom]`), or `request.inlineParams` (`{name, yaml}`: one pulseq-cest YAML for every tissue). Throws `SimRequestError` when there is none, naming the phantom and the sets offered. Resolves to `{id, done}`; `done` resolves to the recorded run or failure. |
| `cancel(session, id?)` | Cancel one job, or every job of the session. A running job stops at the engine's next checkpoint. |
| `state(session)` | Runs and the last failure, folded from the session log. |
| `jobsOf(session)` | Queued and running jobs with live progress (in memory). |
| `engines()` / `connect(engine?)` | Engine status, the launcher it resolved to (`auto` until its first start), identity and phantoms; `connect` starts one. Statuses: `stopped`, `starting`, `setup` (first-run setup running; `setup` holds the step title and the last lines of its output), `ready`, `unavailable` (with the error: the setup failure, or the stderr tail). |
| `result(key)` / `part(key, part)` | Stored metadata and arrays (complex64 or float32), with size checks. |
| `scout(engine?, phantom?)` | The scout of a 3D phantom to plan slices on (`phantom_scout`), stored once per engine version and phantom content under its own result key; read its `scout` part with `part`. Throws `ResultUnavailableError` for a one-slice phantom or an engine without the tool. |
| `paramSets(phantom?)` / `library()` | The parameter sets for a picker, and the loaded library. Both read the library from disk on every call, so `pnpm run sim-library:sync` shows up without a restart. |
| `onChange(listener)` | Job and engine changes. |

### How a run works

1. The service reads the revision's `.seq` from `ctx.pulseSeq.seqPath` and hashes it.
2. It starts the engine if needed (first-run setup included, see below) and looks up the phantom and its tissues.
3. It resolves the parameter set for those tissues (`resolveParams`), or wraps inline YAML as `{'*': yaml}`. An unknown set or a tissue the set does not cover finishes the job as an `input` failure with the library's message. An upstream entry that is not downloaded (or is stale) is fetched first: the job's progress reads "Fetching the parameter library", the library is read again and the run goes on. If the fetch fails (offline), the job fails as `input` with the library's message, which says to run `pnpm run sim-library:sync`, plus a sentence that the automatic download failed; the reason is in `<dataDir>/logs/sim-setup-library.log`. Inline parameters never fetch.
4. It computes the result key: `sha256(protocol, seqHash, engine, engineVersion, serverVersion, phantomHash, params.hash, settings)`, where `serverVersion` is the engine's MCP server version (`engine_info().version`), so a server release does not serve results whose metadata it would now write differently; two sets with the same YAML share results. If `dataDir/sim/<key>/meta.json` already exists, it records the run as `cached` without calling the engine.
5. Otherwise it calls `simulate` with the `.seq` text and `params` inline. Progress feeds `jobsOf`; the deadline is `timeoutMs`.
6. It appends `plugin:pulseos/sim-run` or `plugin:pulseos/sim-failed`. The run record is an image run (stats and grid) or a spectrum run (the Z-spectrum summary), following the engine's reply, and names the parameter set it used. It copies the reply's `slice` (the slice the engine cut out of a 3D phantom) into the record; `settings` say what was asked for, `slice` what was applied.

Each engine runs one job at a time; jobs from all sessions share that queue. A newer request from the same session for the same phantom and parameter set supersedes an older one that hasn't started yet; superseded jobs aren't recorded.

### Engines and launchers

Engines are configured by ID under `engines`. Each one is a process the service owns: it starts on first use, starts again on the next call after a crash, and stops after `idleShutdownMs` without work.

| `launcher` | Process |
|---|---|
| `auto` (default) | Chooses `docker` or `local` each time the engine starts; see the rules below. `engines()` reports the choice once it is made. |
| `docker` | `docker run -i --rm` with `--network none`, `--read-only`, a tmpfs `/tmp`, `--cap-drop ALL`, `no-new-privileges`, `--user <host uid:gid>` (never root), `--pids-limit`, `--memory`, and one writable mount: `dataDir/sim` → `/data`. `gpu: N` adds `--gpus device=N`; `gpu: null` runs on the CPU. |
| `local` | A process without Docker. With `command: null` (default) the engine is *managed*: the service sets up its uv `project` (see First-run setup) and runs its console script, `serve --phantoms <dir> --out <dataDir/sim> --device <device>`. An explicit `command` is run as given, with `--out` and `--device` appended, and is never set up. |
| `fake` | `src/fake-engine.ts`: a real MCP server over stdio that draws analytic vials, and returns an analytic Z-spectrum for its `voxel` phantom, and per-tissue spectra with tissue maps for its 3D `brain-cest` phantom. `brain-cest` takes the slice settings like bmc: a 2D sequence gets one slab per slice (`maps` `[T, S, nv, nu]`, `slice` in the reply), a sequence whose `Name` definition contains `3d` gets the whole volume. It offers `phantom_scout` for `brain-cest`. Used by tests and CI. Its brightness depends on the sequence and parameter-set hashes, and it reports the T1, T2 and PD it reads from each tissue's `water_pool`. |

**Selection.** `selectLauncher(engine, facts)` is a pure function over two probed facts: Docker runs and has `engine.image` (`docker image inspect <image>` exits 0), and an NVIDIA GPU is usable (`nvidia-smi -L` exits 0). A probe that is missing, fails or takes more than 5 s counts as false. Explicit settings always win:

- `launcher: auto` becomes `docker` when Docker has the image, else `local`. An explicit `command` makes `auto` mean `local`, because Docker would ignore the command.
- `gpu: auto` becomes `0` when the engine runs in Docker and an NVIDIA GPU is usable, else `null`. An explicit number or `null` is kept. The `bmc` engine is `null`.
- Only what is needed is probed: no Docker probe for an explicit launcher or command, and no GPU probe unless `gpu` is `auto` and the engine runs in Docker. The probes run on every engine start, so an image built later is used by the next start.

On the lab GPU box (Docker, the image, an NVIDIA GPU) the result is `docker run … --gpus device=0`, the same arguments as before.

The service creates `dataDir/sim` before it starts an engine, because Docker would otherwise create a missing mount source owned by root. Running Docker means the user running pulseos can effectively act as root on the host; rootless Docker avoids that.

### First-run setup

A managed local engine is set up before it starts, by ordered, idempotent steps (`src/provision.ts`):

| Step | Needed when | Does |
|---|---|---|
| Installing the Python environment | `<project>/.venv/.pulseos-setup` is missing or differs from the hash of `uv.lock` and `pyproject.toml`, or the console script is gone | `uv sync --project <project> --locked` |
| Preparing the phantoms | `<phantomDir>/.pulseos-prepared` is missing or differs from the hash of the engine's `src/<package>/phantoms.py` | `<project>/.venv/bin/<script> prepare-phantoms --phantoms <phantomDir>` |

The stamp is written only after the step exits 0, so a failed or cancelled step runs again on the next start and a new phantom in the code re-prepares. The phantom directory is the engine's own default, `~/.cache/<script>/phantoms`, so an existing cache is reused; `env.MRZERO_PHANTOMS` (`BMC_PHANTOMS` for `bmc`) in the engine's `env` replaces it, and the managed `serve` command gets the same `--phantoms`.

- **Locks.** A needed step takes a lock first: an atomic `mkdir` of `<project>/.pulseos-setup.lock` (or `.<script>-phantoms.lock` beside the phantom directory) with the owner's pid inside. A lock whose pid is dead is stolen; otherwise the step waits, then asks again whether it is still needed. Two services, or `pnpm run sim:setup` and the service, never run a step twice at once. Inside one service, concurrent `connect()` calls share one start.
- **Progress.** The engine's status is `setup` while a step runs. `engines()[i].setup` is `{ step, log }`, with the step title and the last 8 lines of its output. Every line is appended to `<dataDir>/logs/sim-setup-<engine>.log`. `connectTimeoutMs` covers only the MCP connect and the first two calls, never setup.
- **Failure.** The engine becomes `unavailable` with a message that names the step, the exit code, the last lines and the log file. The panel offers Retry; pressing Simulate again retries too. A missing `uv` gives one instruction (install it, then press Simulate again). `uv` is already a prerequisite of `pnpm run bootstrap`, so nothing installs it.
- **Cancel.** Cancelling the job (Cancel in the panel, `cancel()`) while its engine is in setup kills the step's process group; the job is recorded `cancelled` and the engine goes back to `stopped`, not `unavailable`. Disposing the service stops the setup too.
- **Library.** The parameter library is fetched by `scripts/sim-library-sync.mjs` (skips files that are present and writes atomically), on demand as described under How a run works. Its log is `<dataDir>/logs/sim-setup-library.log`.

`pnpm run sim:setup` runs the same steps ahead of time; see `sims/README.md`.

### Configuration

| Key | Default |
|---|---|
| `dataDir` | `<repo>/.pulseos-data` (results in `dataDir/sim`, logs in `dataDir/logs`) |
| `engines` | `{ mrzero: {}, bmc: {} }`; see the engine defaults below |
| `defaultEngine` / `defaultPhantom` | `mrzero` / `brainweb-3d` (an engine's own `defaultPhantom` wins) |
| `defaultParams` | `{ brainweb-3d: brainweb-3t, bmc/brainweb-3d: brainweb-cest-3t, brainweb-axial: brainweb-3t, tubes: tubes-3t, voxel: WM_3T_default_7pool_bmsim }`: the set when a request names none, by `<engine>/<phantom>` first, then by phantom |
| `libraryDir` | `profiles/sim-library`; upstream YAML is read from `<dataDir>/sim-library` |
| `libraryBaseUrl` | `null`: the sync script's host, raw.githubusercontent.com |
| `uv` | `uv`: the executable that sets up managed engines |
| `timeoutMs` | 600000 |
| `connectTimeoutMs` | 180000 (process start plus torch import; first-run setup is not counted) |
| `idleShutdownMs` | 900000; `0` keeps engines running |

An engine's fields default by its ID (`resolveEngine`); a configured field overrides its default, and an engine left out of `engines` is not configured at all.

| Field | `mrzero` and any other ID | `bmc` |
|---|---|---|
| `launcher` | `auto` | `auto` |
| `image` | `pulseos/mrzero-mcp:dev` | `pulseos/bmc-mcp:dev` |
| `gpu` | `auto` (0 with an NVIDIA GPU, else CPU) | `null` (CPU) |
| `memory` | `16g` | `2g` |
| `command` (`local`) | `null`: managed | `null`: managed |
| `project` / `script` (managed) | `sims/mrzero-mcp` / `mrzero-mcp` | `sims/bmc-mcp` / `bmc-mcp` |
| `device` (`local`) | `auto` (cuda when available, else cpu) | `auto` (the engine runs on the CPU) |
| `defaultPhantom` | `null`: the service's `defaultPhantom` | `brainweb-3d` |
| `exchange` | `false`: the water pool only; the panel hides MT/CEST parameter sets and a run reports the pools it ignored (`ignoredPools`) | `true` |

The parameter set of a request that names none comes from `defaultParams`: `bmc` on `brainweb-3d` uses `brainweb-cest-3t` (CEST pools for gm, wm and csf), mrzero on it `brainweb-3t`, and `bmc` on `voxel` `WM_3T_default_7pool_bmsim`. The upstream entries are downloaded when a run first needs them.

To pin a choice, override the engine. For example, never use Docker, or run your own command:

```yaml
- id: pulseos-sim-service
  config:
    engines:
      mrzero: { launcher: local, device: cpu }         # the uv environment, even where Docker is available
      bmc: { command: [/opt/bmc/bin/bmc-mcp, serve] }  # run as given, never set up
```

### Failures

A failure message says what to do. An engine's own error is wrapped as `the <engine> engine rejected r<rev> (<sequence>): <reason>` (input it cannot simulate) or `the <engine> engine failed on r<rev> (<sequence>): <reason>`, for any sequence.

## Model Experience

### No model-visible surface

#### What the model sees

None directly. `@pulseos/sim-tools` turns runs into tool results. The session records are `ignorable` plugin records and are not projected into the model's context.

#### Token effect

None.

#### KV Cache effect

None.

## Known Limitations and Deferred Work

- **No store pruning.** Results in `dataDir/sim` are never removed (plan Phase 6: LRU pruning).
- **Queue per engine, not per GPU.** Two engines configured on the same GPU can run at the same time.
- **The service doesn't verify stored arrays against their key.** It checks their sizes; the key is a content hash of the inputs, not of the outputs.
- **Progress is not durable.** After a host restart, jobs in flight are lost without a failure record.
- **Setup covers uv projects only.** An engine with its own `command` is never provisioned, and `device` has no `mps` option, so Apple Silicon runs on the CPU.
- **The Docker launcher passes `MRZERO_OUT` and `MRZERO_DEVICE` to every image.** Other engines ignore them and read their own result directory variable, which their image sets.
