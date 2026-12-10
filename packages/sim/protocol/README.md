# @pulseos/sim-protocol

The simulation contract shared by the engines, the DSH host plugins and the browser page. It is plain TypeScript with no runtime dependencies, so the page can bundle it.

- **`pulseos.sim/1` MCP tool contract.** Every engine is an MCP server with three tools:
  - `engine_info()` returns `{protocol, engine, title, version, engineVersion, device, gpu, license}`.
  - `list_phantoms()` returns `{phantoms: [{id, title, description, dims, fov, tissues, hash}]}`.
  - `simulate({seqText, seqHash, phantom, resultKey, settings?, params?})` writes its arrays and `meta.json` to `<result dir>/<resultKey>/` and returns metadata as `structuredContent`. `params` is the `SimParams` of a parameter set (the pulseq-cest YAML text per tissue, `*` for every tissue not named). A result is one of two kinds:
    - **image** (no `kind`, or `kind: "image"`): `image.c64`, `kspace.c64` and `signal.c64`, with `{resultKey, parts, stats, timing, grid, warnings, device, phantomHash, params?}`. An imaging engine reports what it applied as `AppliedParams` (`{set, hash, tissues: {tissue: {entry, t1, t2, pd}}}`) and stores it in `meta.json`.
    - **spectrum** (`kind: "spectrum"`): `spectrum.f32`, float32 `[3, n]` with rows offset (ppm), Z and MTRasym (NaN where undefined), with `{resultKey, kind, parts, spectrum, timing, warnings, device, phantomHash}`. `spectrum` is the summary (`SpectrumStats`): the minimum, the `APT`, `NOE` and `MT` points, the largest MTRasym, pools and B0.
  - Arrays are little-endian and row-major: interleaved complex64 (`.c64`) or float32 (`.f32`). Large data never travels in MCP messages.
  - An error result is shown to the user. Text starting with `engine error:` means a failure inside the engine; any other error result means the input can't be simulated.
  - `simulate` reports `notifications/progress` when the caller sends a progress token, and stops when the caller cancels.
- **Reply checks.** Engines run out of process, so their replies are input. `parseSimulateReply`, `parseEngineInfo` and `parsePhantoms` reject replies that are malformed or that name files outside the result directory. `isPartInfo` and `partByteLength` do the same for stored parts.
- **Session records.** Two DSH plugin records (`ignorable`): `plugin:pulseos/sim-run` (`SimRunRecord`: revision, engine and version, phantom, settings, `params` (`RunParams`: set ID, hash, the entry ID per tissue, and `inline` for YAML sent with the request; absent only in logs written before parameter sets), result key, timing, cached flag, and by kind either stats and grid or the spectrum summary; records without `kind` are image runs) and `plugin:pulseos/sim-failed` (`SimFailedRecord`, with the requested set ID; the error kind is `unavailable`, `input`, `engine`, `timeout`, `cancelled` or `superseded`).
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
- **`SimSettings` are MRzero's.** The settings type lists the PDG options; a spectral engine takes its options from the parameter set and rejects settings.
