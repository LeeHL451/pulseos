# mrzero-mcp

An MCP server (stdio) that simulates Pulseq `.seq` files with [MRzero-Core](https://github.com/MRsources/MRzero-Core), a phase distribution graph (PDG) simulator on PyTorch. It implements the PulseOS `pulseos.sim/1` tool contract.

**License: AGPL-3.0-only** (see `LICENSE`), because it imports MRzero-Core. It is a separate program: PulseOS talks to it only over MCP and doesn't import it. Publish this directory's source with any image you distribute or host.

## Tools

| Tool | Result |
|---|---|
| `engine_info` | Protocol, engine, versions (server, MRzero-Core, torch), device, GPU name, license |
| `list_phantoms` | `brainweb-3d` and `brainweb-axial` (once prepared) and `tubes`, with content hashes |
| `simulate(seqText, seqHash, phantom, resultKey, settings?, params?)` | Writes `image.c64`, `kspace.c64`, `signal.c64` (interleaved complex64) and `meta.json` to `<out>/<resultKey>/`; returns metadata, stats and timing |

**Settings.** All optional:

| Setting | Default | Meaning |
|---|---|---|
| `resolution` | the sequence matrix (8–256) | Simulation grid |
| `maxStates` | 200 | PDG state budget |
| `minStateMag` | 1e-4 | PDG threshold |
| `minEmitted` | 0.01 | PDG threshold |
| `minLatent` | 0.01 | PDG threshold |
| `noise` | 0 | Complex Gaussian noise, as a fraction of the peak signal |
| `b0` | true | Use the phantom's B0 map |
| `b1` | true | Use the phantom's B1 map |

**Parameters (`params`).** Optional. Without it the phantom's own maps are used, so the server works standalone. With it, the tissue values come from pulseq-cest YAML (see `profiles/sim-library/README.md`):

```
params: { set: "tubes-3t", hash: "sha256:<hex>", tissues: { "<phantom tissue or *>": { id: "<entry id>", yaml: "<pulseq-cest text>" } } }
```

`*` covers every phantom tissue not named. Every phantom tissue needs an entry; entries for tissues the phantom lacks are ignored. The reply and `meta.json` gain `params: { set, hash, tissues: { <phantom tissue>: { entry, t1, t2, pd } } }`, the values applied. `phantom.hash` stays the geometry hash; the host keys its cache on `params.hash`.

| YAML field | Applied as |
|---|---|
| `water_pool.f` | PD of the tissue (`scale` is not PD) |
| `water_pool.t1`, `water_pool.t2` (or `r1`, `r2`) | T1, T2 in seconds (rates in 1/s are inverted) |
| `b0_inhom` [ppm] | uniform B0 offset: `b0_inhom * 1e-6 * b0[T] * gamma/(2 pi)` Hz, with `gamma` in rad/(s uT) (267.5153 is 42.5764 MHz/T) |
| `rel_b1` | multiplies the B1 map |
| `mt_pool`, `cest_pool` | ignored, with a warning naming the entry and its pool count |
| `b0`, `gamma` | used for the B0 offset only |

Maps are rebuilt from the phantom's tissue fraction maps: `PD = sum(pd_t * fraction_t)`, T1 and T2 are the PD-weighted means, and voxels without PD keep the phantom's values. T2' and D stay the phantom's. `b0_inhom` and `rel_b1` act on whole maps, so the entries in use must agree; otherwise the call fails naming the two entries. The `b0` setting set to false drops the whole B0 map, offset included. Numbers written without a dot, such as `62e-3`, are accepted as upstream files use them. Bad YAML, a missing `water_pool`, or a non-positive `t1`, `t2` or `f` fails naming the entry and field. MRzero models the water pool only, so use the Bloch-McConnell engine for exchange effects.

**Pipeline.** The `.seq` is parsed by MRzero. The Cartesian grid and FOV are inferred from the ADC trajectory. Then the PDG pre-pass and main pass run, and the image is reconstructed by a centred inverse FFT. That FFT equals MRzero's adjoint operator in magnitude, which `tests/test_simulate.py` checks; the adjoint itself is a dense DFT that does not fit 256² into 16 GB. Non-Cartesian trajectories fall back to the adjoint.

**Progress and cancellation.** `notifications/progress` is sent once per sequence repetition, at most 10/s. Cancellation stops the simulation between repetitions. Jobs run one at a time per server.

**Errors.** Errors in the input (unreadable `.seq`, unsupported sequence, unknown phantom, bad settings or params) are returned as plain messages. Unexpected failures start with `engine error:`.

**Sequences the engine rejects.** The engine reconstructs single-slice 2D Cartesian sequences. Each message says what was found:

| Found | Message starts |
|---|---|
| Unreadable file, or a Pulseq version MRzero does not read (it reads 1.5) | `MRzero could not read the .seq file (it declares Pulseq version 1.6.0; MRzero reads 1.5): ...` |
| No RF pulse | `the sequence has no RF pulse, so nothing is excited ...` |
| No ADC | `the sequence has no ADC samples, so nothing is acquired to reconstruct` |
| ADC events with different sample counts | `ADC readouts have different sample counts (32 samples x 10, 64 samples x 54); ...` |
| Several kz planes (3D) | `the ADC trajectory covers 3 kz planes; ...` |
| Readouts not along kx (radial, spiral, a single readout) | `the ADC trajectory is not a set of readout lines along kx: ...` |
| More lines than distinct ky positions (several slices, averages, contrasts) | `the sequence acquires 32 readout lines at only 16 distinct ky positions; ...` |

Cartesian data that is slightly off the grid (for example ramp sampling) is still reconstructed with the adjoint operator, with a warning. A phantom wider than the sequence's field of view is simulated as well, since a scanner would alias it the same way; the reply warns that the image wraps around and that per-tissue means mix tissues. `tests/data/make_fixtures.py` regenerates the fixtures behind these tests.

**stdout.** stdout carries only the MCP stream. At startup the server keeps the original descriptor for MCP and points fd 1 at stderr, so prints from MRzero (Python or Rust) go to stderr.

## Phantoms

Phantoms:

- **`tubes`**: six vials with distinct T1/T2 (fat-, WM-, GM- and CSF-like, long T2, short T2), 200 mm FOV, generated in code.
- **`brainweb-axial`**: one 1 mm axial slice of BrainWeb subject 04 through the lateral ventricles. It uses the 3 T tissue values from MRzero's BrainWeb table and synthetic B0/B1 maps. `mrzero-mcp prepare-phantoms --phantoms <dir>` downloads it once (needs network). The Docker image bakes it into `/opt/phantoms` at build time, because the container runs without network. BrainWeb: https://brainweb.bic.mni.mcgill.ca/
- **`brainweb-3d`** (the host's default phantom): the whole head of the same subject at 2 mm isotropic, 108 x 108 x 90 voxels, with 3D synthetic B0/B1 maps; prepared together with `brainweb-axial`. A 2D sequence is simulated on one 2 mm axial slice of it: setting `slice` (mm from the head centre, default +19.5 mm, the slice of `brainweb-axial`). 3D sequences are still rejected, as on every phantom.

## Run

**Docker** (what `ctx.pulseSim` runs by default):

```sh
docker build -t pulseos/mrzero-mcp:dev sims/mrzero-mcp
docker run -i --rm --network none --read-only --tmpfs /tmp:rw,nosuid,nodev,size=1g \
  --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
  --memory 16g --gpus device=0 -e MRZERO_DEVICE=cuda \
  -v "$PWD/.pulseos-data/sim:/data:rw" pulseos/mrzero-mcp:dev
```

The image is about 7.5 GB: torch with CUDA 12.8 wheels on `python:3.12-slim`. Those wheels run on the CPU too (`-e MRZERO_DEVICE=cpu`, without `--gpus`).

**Local** (no Docker):

```sh
uv sync --project sims/mrzero-mcp
sims/mrzero-mcp/.venv/bin/mrzero-mcp prepare-phantoms     # ~/.cache/mrzero-mcp/phantoms
sims/mrzero-mcp/.venv/bin/mrzero-mcp serve --out .pulseos-data/sim --device cpu
```

## Measured (Phase 0, lab box: TITAN RTX, 96-core CPU, MRzero-Core 1.6.0, torch 2.11 cu128)

These are measured from the hardened container and reported by the engine; wall time includes the MCP round trip. The phantom is `brainweb-axial`, simulated on a grid that matches the sequence matrix.

| `gre2d` matrix | GPU warm | GPU first call | CPU warm |
|---|---|---|---|
| 64² (64 TRs) | **0.85–1.0 s** (simulate 0.6 s) | 4.0 s (CUDA init) | 0.95–1.07 s |
| 128² (128 TRs) | 1.5 s | — | 4.3 s |
| 256² (256 TRs) | 3.4 s | — | 107 s (outside Docker) |

- **Startup.** A cold container start through MCP `initialize` takes 2.2–3.0 s.
- **Cancellation.** It takes effect at the next repetition, about 10 ms apart at 64² on the GPU.
- **Progress.** Ten notifications per second at most; 8–12 per 64² run.

## Tests

```sh
uv run --project sims/mrzero-mcp pytest sims/mrzero-mcp/tests       # or: pnpm run test:sim
```

The tests use the `tubes` phantom on the CPU. The BrainWeb parameter test skips unless the slice is prepared (`MRZERO_PHANTOMS=<dir>` or the default cache). `tests/test_server.py` drives the server over real MCP stdio: the tool list, a simulation with progress, input errors, and cancelling mid-run with the server still answering afterwards.
