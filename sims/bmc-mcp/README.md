# bmc-mcp

An MCP server (stdio) that simulates [pulseq-cest](https://pulseq-cest.github.io/) `.seq` files with [BMCTool](https://github.com/schuenke/BMCTool), a Bloch–McConnell solver for water, semi-solid MT and CEST pools. It implements the PulseOS `pulseos.sim/1` tool contract and returns a **Z-spectrum**. MRzero doesn't model exchanging pools, so CEST and MT preparations need this engine.

**License: MIT**, like the rest of PulseOS. BMCTool 1.0.3 and pypulseq 1.5 are MIT too; `engine_info` reports all three. pypulseq-cest was the other candidate: its repository has no license file and it needs a compiled C++ extension, so it isn't used.

## Tools

| Tool | Result |
|---|---|
| `engine_info` | Protocol, engine, versions (server, BMCTool, pypulseq), device (`cpu`), licenses. `engineVersion` names BMCTool and this server (`1.0.3+bmc-mcp.0.1.1`), because it is part of the result cache key. |
| `list_phantoms` | `voxel`: one voxel whose pools come from the parameter set; `brainweb-3d` (once prepared): the BrainWeb head at 2 mm, as tissue fraction maps |
| `simulate(seqText, seqHash, phantom, resultKey, params)` | Writes `spectrum.f32` and `meta.json` to `<out>/<resultKey>/`; returns `kind: "spectrum"`, the summary and timing |

**Inputs.**

- `seqText` is a pulseq-cest sequence: its `offsets_ppm` definition lists the saturation offsets, and it has one ADC event per offset. A sequence without `offsets_ppm` (an imaging sequence) is rejected with a message that says so.
- `params` is the host's `SimParams` (`{set, hash, tissues}`, see `@pulseos/sim-protocol`). The voxel uses the `*` entry, or the set's only entry; a set naming several tissues is rejected. `brainweb-3d` needs an entry (or `*`) for each of its tissues (gm, wm, csf, vessels, fat); the host's default set for it is `brainweb-cest-3t`. Each entry's `yaml` is in the pulseq-cest `sim-library` format: `water_pool`, `mt_pool`, `cest_pool`, `b0`, `gamma`, `b0_inhom`, `rel_b1`, `scale`, `reset_init_mag`, `max_pulse_samples`. The engine has no settings of its own; `settings` must be empty.

**Output.** `spectrum.f32` is little-endian float32 with shape `[3, n]`, in acquisition order:

| Row | Content |
|---|---|
| 0 | Offset in ppm, M0 scans left out |
| 1 | Z = Mz / M0 |
| 2 | MTRasym(Δ) = Z(−Δ) − Z(+Δ) at each offset Δ ≥ 0 whose mirror was measured; NaN elsewhere |

- **M0.** The M0 scans are the measurements at the sequence's `M0_offset` definition. Without that definition they are the offsets at least 295 ppm from water (BMCTool's threshold). Their mean Mz normalises the spectrum. A sequence without an M0 scan is normalised to the equilibrium water magnetisation, with a warning.
- **Summary** (`spectrum` in the reply and in `meta.json`): the number of offsets and their range, M0, the minimum, the largest |MTRasym|, the pool names, B0, and named points:
  - `APT` at +3.5 ppm and `NOE` at −3.5 ppm, when an offset was measured within one step of them;
  - `MT` at the measured offset farthest from water, when the parameter set has an MT pool and that offset is at least 10 ppm from water. Closer in, direct saturation, CEST and NOE shape Z, so no MT point is reported. When both sides reach equally far, the negative one is used, because the CEST pools sit at positive offsets.

**Progress and cancellation.** `notifications/progress` is sent once per measured offset. Cancellation stops the simulation before the next offset. Jobs run one at a time per server.

**Errors.** Errors in the input (unreadable `.seq`, no `offsets_ppm`, ADC count that doesn't match the offsets, missing or malformed parameter set, a parameter set for another field strength than the sequence's `B0` definition, unknown phantom) are returned as plain messages. Unexpected failures start with `engine error:`.

**stdout.** stdout carries only the MCP stream. At startup the server keeps the original descriptor for MCP and points fd 1 at stderr.

## Run

**Docker** (what `ctx.pulseSim` runs by default for the `bmc` engine):

```sh
docker build -t pulseos/bmc-mcp:dev sims/bmc-mcp
docker run -i --rm --network none --read-only --tmpfs /tmp:rw,nosuid,nodev,size=1g \
  --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
  --pids-limit 512 --memory 2g -v "$PWD/.pulseos-data/sim:/data:rw" pulseos/bmc-mcp:dev
```

The image is about 525 MB (`python:3.12-slim`, numpy, pypulseq, BMCTool; no torch). It is CPU-only.

**Local** (no Docker):

```sh
uv sync --project sims/bmc-mcp
sims/bmc-mcp/.venv/bin/bmc-mcp serve --out .pulseos-data/sim
```

## Validation against pulseq-cest-library

`scripts/validate_upstream.py` simulates the upstream case `APTw_3T_000_2uT_1block_2s_braintumor` with `WM_3T_default_7pool_bmsim.yaml` through this server over MCP, and compares the result with the reference `M_z_*.seq.txt` that pulseq-cest-library stores beside the sequence.

```sh
uv run --project sims/bmc-mcp python sims/bmc-mcp/scripts/validate_upstream.py --plot z.png
BMC_TEST_UPSTREAM=1 uv run --project sims/bmc-mcp pytest sims/bmc-mcp/tests    # the same check as a test
```

The upstream files are fetched at commit `a25c1de` into a temporary directory. They are never stored in this repository, because pulseq-cest-library has no license.

Measured on the lab box (96-core CPU, BMCTool 1.0.3, pypulseq 1.5.0.post2), 33 offsets plus one M0 scan, 7 pools:

| | Value |
|---|---|
| Largest difference from the upstream reference Z | 2.2e-8 (the spectrum is stored as float32) |
| M0 (Mz at −300 ppm) | 0.98774165, the same as upstream to 10 digits |
| One simulation, from the hardened container | 7.5–11.6 s over three runs: 4.5–7.4 s reading the `.seq`, 1.6–4.0 s solving |
| The same with the `local` launcher | 6.1–7.5 s: 4.4–4.6 s reading, 1.6 s solving |
| Container start through MCP `initialize` | 1.2 s |

Reading dominates. This sequence stores each 2 s saturation pulse at a 1 µs raster, so pypulseq decompresses 2 million samples for each of 68 RF events before BMCTool reduces a block pulse to one step. Cancellation takes effect only after the read, at the first offset.

## Tests

```sh
uv run --project sims/bmc-mcp pytest sims/bmc-mcp/tests       # or: pnpm run test:sim:bmc
```

The tests write their own small CEST sequence with pypulseq and their own parameter set, then drive the server over real MCP stdio: the tool list, a Z-spectrum with progress per offset, the MTRasym an amide pool produces, input errors, and cancelling mid-run with the server still answering afterwards.

## Phantoms

`brainweb-3d` is BrainWeb subject 04 (https://brainweb.bic.mni.mcgill.ca/) at 2 mm isotropic, 108 x 108 x 90 voxels: the same grid and tissues as the MRzero engine's `brainweb-3d`. `bmc-mcp prepare-phantoms --phantoms <dir>` downloads it once (needs network) to `<dir>/brainweb-3d.npz`; the server reads `--phantoms`/`BMC_PHANTOMS` (default `~/.cache/bmc-mcp/phantoms`). The Docker image bakes it into `/opt/phantoms`, because the container runs without network. Without it the engine lists only `voxel`.

## Known limitations

- **Pulsed saturation is slow.** Upstream `APTw_3T_001_2uT_36SincGauss_DC90_2s_braintumor` (36 shaped pulses per offset) took 169 s with the local server in review: 32 s reading the `.seq` and 136 s in the solver. It agrees with its upstream reference to 8.9e-5, so `validate_upstream.py --case` needs `--tolerance 1e-4` for it.
- **Tissues, not voxels, are simulated.** On `brainweb-3d` the engine runs one Bloch-McConnell simulation per distinct tissue entry and stores Z per tissue (`tissues.f32`, `[T, n]`) and the tissue fractions times each entry's `water_pool.f` (`maps.f32`, `[T, nz, ny, nx]`, about 21 MB per result). A voxel's spectrum is the weighted mix of its tissues' spectra, computed in the viewer. B0 and B1 inhomogeneity are the single values in each entry, not per-voxel maps, and partial-volume voxels mix spectra linearly rather than exchanging magnetisation.
- **Fat is water.** The default set models fat and vessels as one water pool with their BrainWeb T1/T2; fat's own resonance near -3.4 ppm is not simulated.
- **Readout is not simulated.** As in pulseq-cest, each ADC event samples Mz of the water pool; gradients other than z-spoilers are treated as delays.
- **Spectral results only.** Sequences whose offsets are all equal (for example CEST-MRF schedules) run, but their result is still presented as a spectrum over those offsets.
