# @pulseos/sim-tools

Model-facing simulation tools, plus `[[sim:...]]` references in user messages. Both act on the calling agent's session through `ctx.pulseSim`.

| Tool | Does |
|---|---|
| `sim_run` | Simulates a revision (default: the latest) on a phantom (default `brainweb-3d`) with a parameter set, waits for the result, and returns a compact summary. Optional: `params` (set ID; the default depends on the phantom and engine: `brainweb-3t` for `brainweb-3d` and `brainweb-axial`, `brainweb-cest-3t` for `brainweb-3d` on `bmc`, `tubes-3t` for `tubes`, `WM_3T_default_7pool_bmsim` for `voxel`; upstream pulseq-cest entries are downloaded on first use), `params_yaml` (one pulseq-cest YAML for every tissue, instead of a set) with `params_name`, `engine`, `noise`, `resolution`, `slice`, `orientation`, `slices`, `spacing`, `fov`, `fov_v` and `offset` (a 2D sequence on a 3D phantom, both engines: the position in mm from the phantom centre along the slice normal of the slice, or of the centre of a stack, default the middle of the brain; `axial`, `coronal` or `sagittal`, default axial; the number of slices, 1 to 64, and the mm between their centres, default contiguous; the in-plane region's side along u in mm, and along v when `fov_v` is given, default the whole phantom; and its centre `[u, v]`, default the phantom centre). A 3D sequence ignores them and `voxel` rejects them. The run also appears in the user's Simulation panel. |
| `sim_summary` | Summarizes a recorded run without simulating again. Default: the latest run. Optional filter: `params`. |

A summary gives the run's reference token, engine and device, and one `Parameters:` line: the set, each tissue's entry with the T1, T2 and PD the engine reported, and where the set comes from (`pulseos`, or the upstream repository at its commit, then the first reference). When the engine simulates the water pool only and the entries have MT or CEST pools, one line says how many were ignored and that engine `bmc` simulates exchange. When the engine cut slices out of a 3D phantom, a `Slice:` line gives their orientation, position (each slice's for a stack), in-plane FOV and its centre, and thickness. Then the acquisition grid. It quotes the revision's contrast parameters (TE, TR, TI and flip angle, when the recipe has them) and the signal peaks. It lists the mean image magnitude per tissue, brightest first and relative to the brightest, and the largest contrast ratio. It also compares each tissue with the previous run on the same phantom. It never includes arrays.

The summary of a spectral run (engine `bmc`) gives the Z-spectrum instead: the number of offsets, their range and B0, how Z was normalised, the parameter set and pools, the minimum, the `APT` (+3.5 ppm) and `NOE` (−3.5 ppm) points and, when the offsets reach 10 ppm or farther from water, the `MT` point, with Z and MTRasym, and the largest |MTRasym|. Against a previous spectral run on the same phantom it adds each point's earlier Z.

These are expected failures, thrown as `HarnessError`s so the model sees `Error: ...`: no sequence yet, an unknown revision or engine (`PULSEOS_SIM_STATE`), and a failed simulation with its kind (`PULSEOS_SIM_FAILED`). A failure names the revision, the sequence and the engine, then the engine's own reason, or the parameter-set problem (unknown set, not synced, tissue not covered).

**References.** Before a model step, each user message that contains `[[sim:r<rev>/<phantom>]]` tokens is followed by one context message. Its source kind is `pulseos-sim-reference`, and it holds the summary of each referenced run (the latest run of that revision and phantom), or `unresolved`. At most 8 tokens per message are expanded.

## Model Experience

### Tool schemas

#### What the model sees

Two tool schemas, written in `src/index.ts`. Both end with this sentence:

##### Verbatim citation instruction

```markdown
Cite runs in replies as [[sim:r<rev>/<phantom>]] so the user can open them in the Simulation panel.
```

#### Token effect

About 550–650 tokens for the two schemas (estimated from their character count), on every request.

#### KV Cache effect

The schemas are part of the stable tool prefix. They change only when this plugin is loaded, unloaded or reconfigured.

### Tool results

#### What the model sees

Plain-text summaries. `apps/pulseos/tests/__snapshots__/headless-sim-tool-results.md` shows a scripted run that builds, simulates, changes the flip angle, simulates again (once from the cache) and summarizes. It ends with a Z-spectrum run from the fake engine's `voxel` phantom, a coronal slice of its 3D `brain-cest` phantom, and two refused slice requests. Those runs use the fake engine.

#### Token effect

About 9–11 lines per summary (roughly 200–300 tokens; the `Parameters:` line groups tissues that share an entry), and one line more for the comparison. A Z-spectrum summary is 6–8 lines.

#### KV Cache effect

Results are appended to the conversation.

### Simulation reference context

#### What the model sees

One `user/message` after a user message with `[[sim:...]]` tokens. It's wrapped in `<simulation-references>` and holds one summary per token. It is logged with source kind `pulseos-sim-reference`, so the model's input can be rebuilt from the session log.

#### Token effect

One summary per distinct token (up to 8), or one line for an unresolved token.

#### KV Cache effect

The message is appended after the user's message and doesn't change earlier tokens.

## Known Limitations and Deferred Work

- **Image magnitude only.** Tissue means are image magnitudes inside voxels that are at least 80% one tissue. There is no SNR estimate without noise, and no artefact detection yet.
- **No assistant-text highlighting** for `[[sim:...]]` tokens. The chips render in user messages only.
