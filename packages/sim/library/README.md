# @pulseos/sim-library

Loads the simulation parameter library in [`profiles/sim-library`](../../../profiles/sim-library/README.md) and resolves a named parameter set to the `SimParams` of the `pulseos.sim/1` contract. The module is plain TypeScript: reads happen only in `loadLibrary`, everything else is pure.

## API

```ts
const library = await loadLibrary({ libraryDir: BUNDLED_LIBRARY_DIRECTORY, dataDir: '.pulseos-data' })
listSets(library, 'brainweb-axial')              // ParamSetInfo[] for a picker
resolveParams(library, 'brainweb-3t', ['gm'])    // SimParams; throws ParamSetError
```

- `loadLibrary({ libraryDir, dataDir })` validates every sidecar and set file and throws an error naming file and field. Upstream YAML is read from `<dataDir>/sim-library/<id>.yaml`; a missing file gives `yaml: null` (not synced yet), a file whose sha256 differs from the sidecar's also gives `yaml: null` with `stale: true`, for that entry only. `resolveParams` then names the entry and says to rerun `pnpm run sim-library:sync`.
- `listSets(library, phantom?)` lists id, title, description, `implicit`, `available` (every entry has its YAML), `exchangePools` (MT and CEST pools of the set's distinct entries, added up), `sources` and de-duplicated `references`. With a phantom it keeps sets for that phantom and sets for any phantom. Explicit sets come first.
- `resolveParams(library, setId, tissues)` returns only the tissues asked for, with `*` expanded. With no tissues it returns `{ '*': ... }` for a set that has `*`, otherwise every tissue the set names. `hash` is `sha256:` over the sorted `[tissue, sha256(yaml)]` pairs, so it ignores IDs and titles.
- `ParamSetError` (`kind`: `unknown-set`, `not-synced`, `tissue-not-covered`) carries a message meant for the user.

## Model Experience

### No model-visible surface

#### What the model sees

None. This package registers no tool, prompt text or context injection. The service and tools packages that build on it decide what the model sees, for example the set IDs a `sim_run` call may name.

#### Token effect

None.

#### KV Cache effect

None.

## Known Limitations and Deferred Work

- **No live reload.** The library is read once per `loadLibrary` call.
- **No YAML parsing.** Entries travel as text; the library never reads pool values, so it cannot check them. Each engine validates the YAML it receives.
- **Upstream entries need a sync.** Until `pnpm run sim-library:sync` has run, they are listed as unavailable.
