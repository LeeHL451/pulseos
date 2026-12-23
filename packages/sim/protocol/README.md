# @pulseos/sim-protocol

The simulation contract shared by the engines, the DSH host plugins and the browser page. It is plain TypeScript with no runtime dependencies, so the page can bundle it.

- **`pulseos.sim/1` MCP tool contract.** Every engine is an MCP server with three tools:
  - `engine_info()` returns `{protocol, engine, title, version, engineVersion, device, gpu, license}`.
  - `list_phantoms()` returns `{phantoms: [{id, title, description, dims, fov, tissues, hash}]}`.
  - `simulate({seqText, seqHash, phantom, resultKey, settings?, params?})` writes its arrays and `meta.json` to `<result dir>/<resultKey>/` and returns metadata as `structuredContent`. `params` is the `SimParams` of a parameter set (the pulseq-cest YAML text per tissue, `*` for every tissue not named). A result is one of two kinds:
    - **image** (no `kind`, or `kind: "image"`): `image.c64`, `kspace.c64` and `signal.c64`, with `{resultKey, parts, stats, timing, grid, warnings, device, phantomHash, params?}`. An imaging engine reports what it applied as `AppliedParams` (`{set, hash, tissues: {tissue: {entry, t1, t2, pd}}, ignoredPools?}`; `ignoredPools` counts the MT and CEST pools of the entries in use that the engine did not simulate, and is omitted when none) and stores it in `meta.json`.
    - **spectrum** (`kind: "spectrum"`): `spectrum.f32`, float32 `[3, n]` with rows offset (ppm), Z and MTRasym (NaN where undefined), with `{resultKey, kind, parts, spectrum, timing, warnings, device, phantomHash}`. `spectrum` is the summary (`SpectrumStats`): the minimum, the `APT`, `NOE` and `MT` points, the largest MTRasym, pools and B0.
  - **Slice settings.** For a 2D sequence on a 3D phantom, `settings` takes `slice` (mm from the phantom centre along the slice normal, the centre of the stack; default the middle of the brain), `orientation` (`axial`, `coronal` or `sagittal`; default axial), `fov` (the in-plane region in mm, one number for a square or `[u, v]`; default the whole phantom; engines clamp it to the phantom extent), `offset` (`[u, v]` mm, the region's centre; default `[0, 0]`), `slices` (1 to `MAX_SLICES` = 64; default 1) and `spacing` (mm between slice centres; default the voxel size along the normal). Phantom arrays are `[x, y, z]`; `SLICE_ORIENTATIONS` maps each orientation to its normal axis (z axial, y coronal, x sagittal) and in-plane axes `[u, v]` ((x, y), (x, z), (y, z)). `parseSliceSettings` is the one validator of the raw values (pairs also as `u,v` text from a query string); it leaves out values equal to the default, so equal requests hash equally. When the engine cut slices, the reply carries `slice: AppliedSlice` (`{orientation, position, thickness, fov: [u, v]}`, mm, plus `offset` when the region is not centred and `slices`, `spacing` and `positions` for a stack) and a bmc `maps` part is `[T, S, nv, nu]`. An image result of S > 1 slices has `grid.slices` = S and a leading slice axis on `signal`, `kspace` and `image`.
  - **`phantom_scout`** (optional). `phantom_scout({phantom, resultKey})` stores a picture of a 3D phantom to plan slices on as the float32 part `scout` (`[nz, ny, nx]`, peak 1) and returns `ScoutReply` with `centres`, the default slice position per orientation. `parseScoutReply` checks it. An engine without the tool still works; the page then has no Plan picture. A 3D sequence returns the whole volume with no `slice`. The single-voxel phantom takes no settings.
  - Arrays are little-endian and row-major: interleaved complex64 (`.c64`) or float32 (`.f32`). Large data never travels in MCP messages.
  - An error result is shown to the user. Text starting with `engine error:` means a failure inside the engine; any other error result means the input can't be simulated.
  - `simulate` reports `notifications/progress` when the caller sends a progress token, and stops when the caller cancels.
- **Reply checks.** Engines run out of process, so their replies are input. `parseSimulateReply` (including `slice`), `parseEngineInfo` and `parsePhantoms` reject replies that are malformed or that name files outside the result directory. `isPartInfo` and `partByteLength` do the same for stored parts.
- **Session records.** Two DSH plugin records (`ignorable`): `plugin:pulseos/sim-run` (`SimRunRecord`: revision, engine and version, phantom, settings, `params` (`RunParams`: set ID, hash, the entry ID per tissue, `inline` for YAML sent with the request, and `ignoredPools` when the engine ignored MT or CEST pools; absent only in logs written before parameter sets), result key, `slice` (`AppliedSlice`, when the engine cut one slice), timing, cached flag, and by kind either stats and grid or the spectrum summary; records without `kind` are image runs) and `plugin:pulseos/sim-failed` (`SimFailedRecord`, with the requested set ID; the error kind is `unavailable`, `input`, `engine`, `timeout`, `cancelled` or `superseded`).
- **Status types.** `SimJob` (with its parameter set), `EngineState` and `Progress` describe in-memory host state for the panel.
- **References.** `[[sim:r<rev>/<phantom>]]`, or `[[sim:r<rev>/<phantom>@<engine>]]` for a non-default engine. `findSimReferences` and `formatSimReference` handle them. `sim:` is reserved: `@pulseos/seq-protocol`'s `findReferences` skips it.

## Model Experience

### No model-visible surface

#### What the model sees

None. This package defines types and pure functions. `@pulseos/sim-tools` decides what reaches the model.

#### Token effect

None.

#### KV Cache effect

None.

## Known Limitations and Deferred Work

- **2D Cartesian only.** `grid` describes one Cartesian 2D acquisition. Non-Cartesian and 3D results need a richer grid description.
- **`SimSettings` are mostly MRzero's.** The settings type lists the PDG options; a spectral engine takes its options from the parameter set and rejects them, except the three slice settings, which it takes for a 3D phantom.
