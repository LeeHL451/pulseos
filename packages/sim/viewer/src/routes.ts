/** HTTP paths served by the simulation panel's host face. */
import type { ParamSetInfo } from '@pulseos/sim-library'
import type { EngineState, SimFailedRecord, SimJob, SimRunRecord, SliceOrientation } from '@pulseos/sim-protocol'

/** `GET ?sessionId=`: runs, jobs, engines, revisions and parameter sets. */
export const SIM_STATE_PATH = '/api/pulseos.sim.state'
/** `GET ?key=&part=image|kspace|signal|spectrum|tissues|maps|scout|meta`: a stored array or the result metadata. */
export const SIM_RESULT_PATH = '/api/pulseos.sim.result'
/**
 * `POST ?sessionId=&rev=&engine=&phantom=&params=&slice=&orientation=&fov=&offset=&slices=&spacing=`: queue a simulation; replies `{ id }` at once.
 * `slice` (mm from the phantom centre along the slice normal, the centre of the stack), `orientation` (`axial`, `coronal` or `sagittal`),
 * `fov` (mm, > 0; `u` or `u,v`), `offset` (`u,v` mm), `slices` (1 to 64) and `spacing` (mm) become the run's settings for a 2D
 * sequence on a 3D phantom; omitted or empty means the engine's default. A bad value is a 400 naming it; nothing is queued.
 */
export const SIM_RUN_PATH = '/api/pulseos.sim.run'
/** `POST ?sessionId=&id=`: cancel a job (all of the session's jobs without `id`). */
export const SIM_CANCEL_PATH = '/api/pulseos.sim.cancel'
/**
 * `GET ?engine=&phantom=`: the scout of a 3D phantom ({@link ScoutResponse}), stored on first request; read its `scout`
 * part from {@link SIM_RESULT_PATH}. 404 when the engine offers none (a one-slice phantom, or an engine without `phantom_scout`).
 */
export const SIM_SCOUT_PATH = '/api/pulseos.sim.scout'
/** Response of {@link SIM_SCOUT_PATH}. */
export interface ScoutResponse {
  engine: string
  phantom: string
  /** Voxels in x, y, z and extent in metres, as the engine lists the phantom. */
  dims: [number, number, number]
  fov: [number, number, number]
  resultKey: string
  /** Default slice position per orientation, mm from the phantom centre (the middle of the brain). */
  centres: Record<SliceOrientation, number>
}
/** `POST ?engine=`: start an engine and list its phantoms. */
export const SIM_CONNECT_PATH = '/api/pulseos.sim.connect'

/** Response header carrying a part's shape, e.g. `64,64`. */
export const SHAPE_HEADER = 'x-pulseos-shape'

/** Response of {@link SIM_STATE_PATH}. */
export interface SimPanelState {
  runs: SimRunRecord[]
  lastFailure: (SimFailedRecord & { afterRuns: number }) | null
  jobs: SimJob[]
  engines: EngineState[]
  defaults: { engine: string; phantom: string; params: Record<string, string> }
  /** Every set, whatever its phantoms; the panel filters by phantom. Reread from disk on each request. */
  paramSets: ParamSetInfo[]
  revisions: { rev: number; seq: string; cause: string }[]
}
