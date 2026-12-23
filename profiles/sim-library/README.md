## Simulation parameter library

A simulation engine needs tissue parameters. This directory holds them as **entries** in the [pulseq-cest](https://pulseq-cest.github.io/) YAML format, and **parameter sets** that map tissue names to entries. A user picks a parameter set; the host sends the entries' YAML text, unchanged, to the engine as `SimParams` (see `packages/sim/protocol/src/contract.ts`). The TypeScript side is `@pulseos/sim-library`. More than one engine reads these entries (MRzero, Bloch-McConnell), so the YAML format is a shared contract.

```
entries/<id>.meta.json   sidecar for every entry, ours and upstream
entries/<id>.yaml        only for entries whose source.kind is "pulseos"
sets/<set-id>.json       parameter sets
```

### Entries

One entry is one pulseq-cest YAML file for one tissue or voxel: `water_pool {f, t1, t2}`, optional `mt_pool` and `cest_pool`, `b0`, `gamma`, `b0_inhom`, `rel_b1`, `scale`. The upstream [file format](https://github.com/kherz/pulseq-cest-library/tree/a25c1dec8c51a9bd16127237785b1f725f9ab3e0/sim-library) is unchanged.

Every engine reads the fields it supports. For the entries written by PulseOS (`brainweb-3t-*`, `tubes-3t-*`) these conventions hold, and the MRzero engine relies on them:

- `water_pool.f` is the **proton density relative to water**. MRzero reads PD from it. `water_pool.t1` and `water_pool.t2` are T1 and T2 in seconds.
- `b0_inhom` (ppm) shifts the phantom's B0 map and `rel_b1` scales its B1 map. They are `0.0` and `1` when the entry means "use the phantom's maps as they are".
- `scale` is **not** proton density. Upstream defines it as the magnetisation after a reset.
- No `mt_pool` or `cest_pool`: these entries describe plain relaxation.

### Sidecar (`<id>.meta.json`)

| Field | Meaning |
|---|---|
| `id` | `[A-Za-z0-9][A-Za-z0-9._-]*`; equals the file name without `.meta.json`. |
| `title` | Name shown in a picker. |
| `source` | `{ "kind": "pulseos" }`, or `{ "kind": "upstream", "repo", "commit", "path", "sha256" }`. |
| `references` | `{ citation, doi?, url? }` entries. Only sources that were read in a fetched file; never guessed. |
| `appliesTo` | `{ tissues, fieldStrengthT?, sequences?, phantoms? }`. |
| `exchangePools` | Required non-negative integer: MT and CEST pools besides water, counted as 1 for a non-empty `mt_pool` plus the keys of `cest_pool`. The panel hides sets with a non-zero count under an engine that simulates the water pool only. `node scripts/sim-library-exchange-pools.mjs` writes it from the YAML (upstream YAML must be synced first); `--check` only compares. |
| `notes` | Free text: where each number comes from, known gaps. |

Unknown fields are rejected. The loader checks every sidecar and set when the library loads and names the file and field of a problem.

### Parameter sets (`sets/<set-id>.json`)

```json
{ "id": "brainweb-3t", "title": "...", "description": "...", "phantoms": ["brainweb-axial", "brainweb-3d"],
  "tissues": { "gm": "brainweb-3t-gm", "wm": "brainweb-3t-wm" } }
```

`tissues` maps a tissue name to an entry ID. The key `*` covers every tissue not named. `phantoms` lists the phantoms the set is meant for; empty means any. Every entry is also an implicit set with the entry's own ID, `{ "*": <id> }` and no phantoms, so any entry can be picked alone.

Shipped sets: `brainweb-3t` (phantoms `brainweb-axial` and `brainweb-3d`: gm, wm, csf, vessels, fat), `tubes-3t` (phantom `tubes`: the six vials) and `brainweb-cest-3t` (phantom `brainweb-3d`, for the bmc engine: the Wang_3T gm, wm and csf entries with their CEST and MT pools, and the water-only `brainweb-3t` entries for vessels and fat; needs `pnpm run sim-library:sync`). Their numbers are the ones MRzero hard-coded before, so results do not change.

### Upstream entries and the license rule

The upstream repository [kherz/pulseq-cest-library](https://github.com/kherz/pulseq-cest-library) has **no LICENSE**, so its YAML is **never committed here**. For each upstream entry only the sidecar is committed. It pins the repo, commit (`a25c1dec8c51a9bd16127237785b1f725f9ab3e0`), path and sha256, and serves as the sync manifest. An entry's ID is its path under `sim-library/` without `.yaml`, with `/` replaced by `--`.

```sh
pnpm run sim-library:sync                # downloads into .pulseos-data/sim-library/<id>.yaml
pnpm run sim-library:sync -- --data-dir <dir>
```

The script checks each file's sha256, skips files that are already present and correct, writes through a temporary file, and exits non-zero naming every file that failed. Until it has run, upstream entries are listed as unavailable and resolving them fails with a message that names the entry. A synced file that no longer matches its sidecar's sha256 is treated the same way, and the message says it is stale. `.pulseos-data/` is git-ignored. A spec (`packages/sim/library/tests/real-library.spec.ts`) fails if an entry YAML in `entries/` belongs to a sidecar that is not `pulseos`, or has no sidecar.

### Add an entry

1. Write `entries/<id>.yaml` and `entries/<id>.meta.json` with `"source": { "kind": "pulseos" }`. Cite each number where you read it; leave `references` empty if you cannot, and say so in `notes`.
2. To use it with a phantom, add or edit a set in `sets/`.
3. Run `node scripts/sim-library-exchange-pools.mjs` to fill `exchangePools`, then `pnpm run test`. To add an upstream entry, commit only its sidecar (compute `sha256` from the fetched bytes); never commit the YAML.
