/** Shapes of the files in `profiles/sim-library/` and of the loaded library. */

/** Where an entry's YAML comes from. Upstream YAML is never committed: the sidecar pins and hashes it. */
export type EntrySource =
  | { kind: 'pulseos' }
  | { kind: 'upstream'; repo: 'kherz/pulseq-cest-library'; commit: string; path: string; sha256: string }

export interface Reference {
  citation: string
  doi?: string
  url?: string
}

/** `entries/<id>.meta.json`: the sidecar of one pulseq-cest YAML (one tissue or voxel). */
export interface EntryMeta {
  /** `[A-Za-z0-9][A-Za-z0-9._-]*`; equals the file stem. */
  id: string
  title: string
  source: EntrySource
  references: Reference[]
  appliesTo: { tissues: string[]; fieldStrengthT?: number; sequences?: string[]; phantoms?: string[] }
  /** MT and CEST pools besides water: 1 for a non-empty `mt_pool` plus the keys of `cest_pool`. An engine that simulates the water pool only ignores them. */
  exchangePools: number
  notes?: string
}

/** `sets/<id>.json`: the file form of a parameter set. */
export interface ParamSetFile {
  id: string
  title: string
  description: string
  phantoms: string[]
  /** Tissue name to entry ID; `*` covers every tissue not named. */
  tissues: Record<string, string>
}

export interface ParamSet extends ParamSetFile {
  /** True for the set every entry makes for itself (`{'*': id}`, any phantom). */
  implicit: boolean
}

export interface LibraryEntry {
  meta: EntryMeta
  /** The YAML text; null for an upstream entry that has not been synced or whose synced file does not match its pinned sha256. */
  yaml: string | null
  /** The synced file exists but its sha256 differs from the sidecar; `yaml` is null. */
  stale: boolean
}

export interface Library {
  entries: ReadonlyMap<string, LibraryEntry>
  /** Explicit sets and one implicit set per entry, by set ID. */
  sets: ReadonlyMap<string, ParamSet>
}

/** What a picker shows for one set. */
export interface ParamSetInfo {
  id: string
  title: string
  description: string
  implicit: boolean
  phantoms: string[]
  /** Every entry of the set has its YAML (upstream entries are synced). */
  available: boolean
  /** MT and CEST pools of the set's distinct entries, added up; 0 for a water-only set. */
  exchangePools: number
  sources: EntrySource['kind'][]
  references: Reference[]
}
