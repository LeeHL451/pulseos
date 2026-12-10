/**
 * Session records of the simulation service (DSH plugin records) and the `[[sim:...]]` reference.
 */
import type { SimGrid, SimSettings, SimStats, SpectrumStats } from './contract.ts'

export const SIM_RUN_RECORD = 'plugin:pulseos/sim-run'
export const SIM_FAILED_RECORD = 'plugin:pulseos/sim-failed'

/** Who asked for a simulation. */
export type SimAuthor = 'model' | 'user'

/** The parameter set a run used. */
export interface RunParams {
  /** Parameter-set ID, or the name given to inline YAML. */
  set: string
  /** `SimParams.hash`: what was simulated, whatever the IDs. */
  hash: string
  /** Tissue (or `*`) to library entry ID; for inline YAML, to the inline name. */
  entries: Record<string, string>
  /** True when the YAML came with the request instead of from the library. */
  inline?: boolean
}

interface RunCommon {
  /** Run ID, unique in the session. */
  id: string
  rev: number
  seq: string
  engine: string
  engineVersion: string
  phantom: string
  settings: SimSettings
  /** Absent only in session logs written before parameter sets existed. */
  params?: RunParams
  /** `sha256:<hex>` over seq, engine, phantom, parameters and settings. */
  resultKey: string
  seqHash: string
  device: string
  /** True when the result came from the cache without running the engine. */
  cached: boolean
  timing: Record<string, number>
  warnings: string[]
  author: SimAuthor
  cause: string
}

/** A finished imaging simulation. Records written before spectral engines existed have no `kind`. */
export interface ImageRunRecord extends RunCommon { kind?: 'image'; grid: SimGrid; stats: SimStats }

/** A finished spectral simulation (Z-spectrum). */
export interface SpectrumRunRecord extends RunCommon { kind: 'spectrum'; spectrum: SpectrumStats }

/** One finished simulation; its arrays are stored under `dataDir/sim/<hex of resultKey>/`. */
export type SimRunRecord = ImageRunRecord | SpectrumRunRecord

/** Failure kinds: engine `unavailable`, `input` (the engine rejected the sequence or settings), `engine`, `timeout`, `cancelled`, `superseded`. */
export type SimFailureKind = 'unavailable' | 'input' | 'engine' | 'timeout' | 'cancelled' | 'superseded'

/** A simulation that produced no result. */
export interface SimFailedRecord {
  id: string
  rev: number
  engine: string
  phantom: string
  settings: SimSettings
  /** Parameter-set ID that was asked for; absent in older logs. */
  params?: string
  author: SimAuthor
  cause: string
  error: { kind: SimFailureKind; message: string }
}

/** One `[[sim:r<rev>/<phantom>]]` or `[[sim:r<rev>/<phantom>@<engine>]]` token. */
export interface SimReferenceToken {
  raw: string
  start: number
  end: number
  rev: number
  phantom: string
  engine: string | null
}

const SIM_TOKEN_RE = /\[\[sim:r(\d+)\/([A-Za-z0-9][A-Za-z0-9_-]*)(?:@([A-Za-z0-9][A-Za-z0-9_-]*))?\]\]/g

/**
 * Find simulation reference tokens.
 * @param text - chat text.
 * @returns tokens in order of appearance.
 */
export function findSimReferences(text: string): SimReferenceToken[] {
  return [...text.matchAll(SIM_TOKEN_RE)].map(m => ({
    raw: m[0], start: m.index, end: m.index + m[0].length, rev: Number(m[1]), phantom: m[2]!, engine: m[3] ?? null,
  }))
}

/**
 * Format a simulation reference.
 * @param rev - revision.
 * @param phantom - phantom ID.
 * @param engine - engine ID; omitted for the default engine.
 * @returns the token.
 */
export function formatSimReference(rev: number, phantom: string, engine?: string | null): string {
  return `[[sim:r${rev}/${phantom}${engine ? `@${engine}` : ''}]]`
}

/** Engine connection state as `ctx.pulseSim` reports it. */
export type EngineStatus = 'stopped' | 'starting' | 'ready' | 'unavailable'

/** Progress of a running simulation. */
export interface Progress { done: number; total: number | null; message: string | null }

/** A queued or running simulation job (in memory on the host; not a record). */
export interface SimJob {
  id: string
  sessionId: string
  rev: number
  engine: string
  phantom: string
  /** Parameter-set ID. */
  params: string
  author: SimAuthor
  state: 'queued' | 'running'
  progress: Progress | null
  queuedAt: number
  startedAt: number | null
}

/** An engine and its connection state. */
export interface EngineState {
  id: string
  launcher: 'docker' | 'local' | 'fake'
  status: EngineStatus
  error: string | null
  info: import('./contract.ts').EngineInfo | null
  phantoms: import('./contract.ts').PhantomInfo[] | null
  /** Phantom used when a request for this engine names none. */
  defaultPhantom: string
}
