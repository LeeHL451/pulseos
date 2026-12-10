# @pulseos/sim-service

`ctx.pulseSim` is the only MCP client of the PulseOS simulation engines. It turns a sequence revision into its `.seq` text and runs it on an engine. It also caches results by content, queues jobs, and records every run in the session log. The panel routes and the `sim_*` model tools both go through it. The model never talks to an engine directly.

## Service

| Method | Purpose |
|---|---|
| `run(session, request, signal?)` | Queue a simulation of `request.rev` (default: the latest revision) on `request.phantom` with `request.engine` and the parameter set `request.params` (default: `defaultParams[phantom]`), or `request.inlineParams` (`{name, yaml}`: one pulseq-cest YAML for every tissue). Throws `SimRequestError` when there is none, naming the phantom and the sets offered. Resolves to `{id, done}`; `done` resolves to the recorded run or failure. |
| `cancel(session, id?)` | Cancel one job, or every job of the session. A running job stops at the engine's next checkpoint. |
| `state(session)` | Runs and the last failure, folded from the session log. |
| `jobsOf(session)` | Queued and running jobs with live progress (in memory). |
| `engines()` / `connect(engine?)` | Engine status (`stopped`, `starting`, `ready`, `unavailable` with the error and stderr tail), identity and phantoms; `connect` starts one. |
| `result(key)` / `part(key, part)` | Stored metadata and arrays (complex64 or float32), with size checks. |
| `paramSets(phantom?)` / `library()` | The parameter sets for a picker, and the loaded library. Both read the library from disk on every call, so `pnpm run sim-library:sync` shows up without a restart. |
| `onChange(listener)` | Job and engine changes. |

### How a run works

1. The service reads the revision's `.seq` from `ctx.pulseSeq.seqPath` and hashes it.
2. It starts the engine if needed and looks up the phantom and its tissues.
3. It resolves the parameter set for those tissues (`resolveParams`), or wraps inline YAML as `{'*': yaml}`. An unknown set, an upstream entry that is not synced or is stale, or a tissue the set does not cover finishes the job as an `input` failure with the library's message.
4. It computes the result key: `sha256(protocol, seqHash, engine, engineVersion, phantomHash, params.hash, settings)`; two sets with the same YAML share results. If `dataDir/sim/<key>/meta.json` already exists, it records the run as `cached` without calling the engine.
5. Otherwise it calls `simulate` with the `.seq` text and `params` inline. Progress feeds `jobsOf`; the deadline is `timeoutMs`.
6. It appends `plugin:pulseos/sim-run` or `plugin:pulseos/sim-failed`. The run record is an image run (stats and grid) or a spectrum run (the Z-spectrum summary), following the engine's reply, and names the parameter set it used.

Each engine runs one job at a time; jobs from all sessions share that queue. A newer request from the same session for the same phantom and parameter set supersedes an older one that hasn't started yet; superseded jobs aren't recorded.

### Engines and launchers

Engines are configured by ID under `engines`. Each one is a process the service owns: it starts on first use, starts again on the next call after a crash, and stops after `idleShutdownMs` without work.

| `launcher` | Process |
|---|---|
| `docker` (default) | `docker run -i --rm` with `--network none`, `--read-only`, a tmpfs `/tmp`, `--cap-drop ALL`, `no-new-privileges`, `--user <host uid:gid>` (never root), `--pids-limit`, `--memory`, and one writable mount: `dataDir/sim` → `/data`. `gpu: N` adds `--gpus device=N`; `gpu: null` runs on the CPU. |
| `local` | `command` plus `--out <dataDir/sim> --device <device>`, e.g. the `sims/mrzero-mcp` uv environment without Docker. |
| `fake` | `src/fake-engine.ts`: a real MCP server over stdio that draws analytic vials, and returns an analytic Z-spectrum for its `voxel` phantom, and per-tissue spectra with tissue maps for its 3D `brain-cest` phantom. Used by tests and CI. Its brightness depends on the sequence and parameter-set hashes, and it reports the T1, T2 and PD it reads from each tissue's `water_pool`. |

The service creates `dataDir/sim` before it starts an engine, because Docker would otherwise create a missing mount source owned by root. Running Docker means the user running pulseos can effectively act as root on the host; rootless Docker avoids that.

### Configuration

| Key | Default |
|---|---|
| `dataDir` | `<repo>/.pulseos-data` (results in `dataDir/sim`) |
| `engines` | `{ mrzero: {}, bmc: {} }`; see the engine defaults below |
| `defaultEngine` / `defaultPhantom` | `mrzero` / `brainweb-3d` (an engine's own `defaultPhantom` wins) |
| `defaultParams` | `{ brainweb-3d: brainweb-3t, bmc/brainweb-3d: brainweb-cest-3t, brainweb-axial: brainweb-3t, tubes: tubes-3t, voxel: WM_3T_default_7pool_bmsim }`: the set when a request names none, by `<engine>/<phantom>` first, then by phantom |
| `libraryDir` | `profiles/sim-library`; upstream YAML is read from `<dataDir>/sim-library` |
| `timeoutMs` | 600000 |
| `connectTimeoutMs` | 180000 (Docker start plus torch import) |
| `idleShutdownMs` | 900000; `0` keeps engines running |

An engine's fields default by its ID (`resolveEngine`); a configured field overrides its default, and an engine left out of `engines` is not configured at all.

| Field | `mrzero` and any other ID | `bmc` |
|---|---|---|
| `launcher` | `docker` | `docker` |
| `image` | `pulseos/mrzero-mcp:dev` | `pulseos/bmc-mcp:dev` |
| `gpu` | `0` | `null` (CPU) |
| `memory` | `16g` | `2g` |
| `command` (`local`) | `sims/mrzero-mcp/.venv/bin/mrzero-mcp serve` | `sims/bmc-mcp/.venv/bin/bmc-mcp serve` |
| `device` (`local`) | `auto` | `auto` (the engine runs on the CPU) |
| `defaultPhantom` | `null`: the service's `defaultPhantom` | `brainweb-3d` |

The parameter set of a request that names none comes from `defaultParams`: `bmc` on `brainweb-3d` uses `brainweb-cest-3t` (CEST pools for gm, wm and csf), mrzero on it `brainweb-3t`, and `bmc` on `voxel` `WM_3T_default_7pool_bmsim`. The upstream entries need `pnpm run sim-library:sync`.

For example, a CPU-only machine without Docker would add this patch:

```yaml
- id: pulseos-sim-service
  config:
    engines:
      mrzero: { launcher: local, device: cpu }
      bmc: { launcher: local }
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
- **The Docker launcher passes `MRZERO_OUT` and `MRZERO_DEVICE` to every image.** Other engines ignore them and read their own result directory variable, which their image sets.
