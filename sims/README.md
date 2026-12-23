# Simulation engines

Each directory is a standalone **MCP server** that implements the `pulseos.sim/1` tool contract (`packages/sim/protocol`). PulseOS reaches engines only through `ctx.pulseSim` (`packages/sim/service`), over MCP on stdio. Engines never import PulseOS code, and PulseOS never imports theirs.

| Engine | Directory | License | Status |
|---|---|---|---|
| MRzero (PDG, PyTorch) | `mrzero-mcp/` | **AGPL-3.0-only** (its own `LICENSE`) | Docker image or local uv environment (set up on first use); takes `params` (pulseq-cest YAML, water pool only; MT and CEST pools are ignored and counted as `ignoredPools`, and the panel hides sets that have them); 2D sequences run on one slice of a 3D phantom |
| BMCTool (Bloch–McConnell: CEST, MT) | `bmc-mcp/` | MIT | Docker image; local uv environment; CPU only; takes `params` (pulseq-cest YAML, all pools); 2D sequences run on one slice of the brain phantom |
| KomaMRI.jl | `koma-mcp/` | MIT | planned (POS-15) |

The MRzero server is AGPL because it imports MRzero-Core. Keeping it in its own directory, process and image is what lets the rest of PulseOS stay unaffected. If a hosted or distributed PulseOS ships this image, publish this directory's source with it.

## Quick start (laptop, no Docker)

```sh
pnpm run web
```

Open the Simulation tab and press Simulate. The first run sets the engines up: it needs network and takes minutes. It installs a Python environment with `uv` and downloads the BrainWeb phantoms and the parameter library. It runs on the CPU. Pressing Simulate again after a failure retries. Cancel in the panel stops the setup.

To do the setup ahead of time, or to see its output as it runs:

```sh
pnpm run sim:setup                   # mrzero and bmc, then the parameter library
pnpm run sim:setup --engine bmc      # one engine
```

`uv` is the only prerequisite besides what `pnpm run bootstrap` already needs; if it is missing, the panel says how to install it. The setup log is `.pulseos-data/logs/sim-setup-<engine>.log`.

## Quick start (lab GPU box)

With Docker, the engine image and an NVIDIA GPU the service picks Docker on its own (`launcher: auto`), exactly as before:

```sh
docker build -t pulseos/mrzero-mcp:dev sims/mrzero-mcp     # ~7.5 GB; bakes in the BrainWeb slice
pnpm run web                                               # engine "mrzero": docker, --gpus device=0
```

The `bmc` engine simulates pulseq-cest sequences and returns a Z-spectrum. It takes its tissue from a parameter set in the pulseq-cest YAML format:

```sh
docker build -t pulseos/bmc-mcp:dev sims/bmc-mcp           # ~525 MB, CPU only
```

Both engines simulate a 2D sequence on one slice, or a stack of slices, of a 3D phantom, and a 3D sequence (bmc only) on the whole volume. The settings `slice` (mm from the phantom centre), `orientation` (`axial`, `coronal`, `sagittal`), `slices` and `spacing` (a stack, each slice simulated on its own), `fov` (mm, square or `[u, v]`) and `offset` (`[u, v]` mm, the region's centre) choose the slices; the default is one axial slice in the middle of the brain, and the reply's `slice` says what was cut. Both engines reject stacks that repeat a voxel plane. For uneven spacing, use the reported `positions` to locate each slice. Both engines also offer `phantom_scout`, a T1-weighted picture of a 3D phantom the Simulation page plans slices on. See each engine's README.

The service checks the host each time it starts an engine: Docker runs and has the image (`docker image inspect`), and `nvidia-smi` works. Build the image later and the next engine start uses it. Without the image, or without Docker, it uses the local uv environment.

## Overrides

Anything you set in a patch file wins over the automatic choice. Engines you leave out of `engines` are not configured, so list each engine you want (see `packages/sim/service/README.md` for every field):

```yaml
- id: pulseos-sim-service
  config:
    engines:
      mrzero: { gpu: 2 }                          # another GPU
      # mrzero: { gpu: null }                     # Docker, but on the CPU
      # mrzero: { launcher: local, device: cpu }  # never Docker: the uv environment, set up on first use
      # mrzero: { launcher: docker }              # never the local environment
      # mrzero: { command: [/path/to/engine, serve] }  # your own command; the service does not set it up
      bmc: {}                                     # CEST/MT Z-spectra
```

The `bmc` default parameter set needs the upstream library, which the first run that needs it downloads (`pnpm run sim-library:sync` does it by hand).
