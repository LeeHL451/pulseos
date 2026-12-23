/** Per-session state of the Simulation page, shared by the page and the `[[sim:...]]` chips. */
import type { ParamSetInfo } from '@pulseos/sim-library'
import type { SequenceModel, ShownSequenceChannel } from '@pulseos/seq-protocol'
import { decodePart, FLOAT_PARTS, fovPair, SLICE_ORIENTATIONS, type EngineState, type PhantomInfo, type SimPart, type SimRunRecord, type SimSettings, type SliceOrientation } from '@pulseos/sim-protocol'
import { SIM_CANCEL_PATH, SIM_CONNECT_PATH, SIM_RESULT_PATH, SIM_RUN_PATH, SIM_SCOUT_PATH, SIM_STATE_PATH, SHAPE_HEADER, type ScoutResponse, type SimPanelState } from '../routes.ts'
import type { Point3, Prescription, Volume } from './ortho.ts'

/** The sequence viewer's model route (`@pulseos/seq-viewer`); used to name ADC events. */
const MODEL_PATH = '/api/pulseos.model'

/** Views of an imaging run (`image`, `kspace`, `signal`) and of a spectral run (`zspec`, `asym`). */
export type SimView = 'image' | 'kspace' | 'signal' | 'zspec' | 'asym'

/** A decoded stored array, row-major `[rows, cols]` (`shape` has every axis): interleaved re/im for complex parts, plain values for float32 parts. */
export interface PartArray { rows: number; cols: number; data: Float32Array; shape?: number[] }

/** The slice picks; null is the engine's default. */
export interface SlicePick {
  slice: number | null
  orientation: SliceOrientation | null
  fov: [number, number] | null
  offset: [number, number] | null
  slices: number | null
  spacing: number | null
}

/** What the page body shows: the planning view on the phantom scout, or the shown run. */
export type PanelMode = 'plan' | 'result'

/** The scout of a phantom as the page uses it. */
export type ScoutState =
  | { status: 'loading' }
  | { status: 'ready'; scout: ScoutResponse; volume: Volume }
  | { status: 'none'; error: string }

export interface SimSnapshot {
  readonly status: 'loading' | 'ready' | 'unavailable'
  readonly error: string | null
  readonly state: SimPanelState | null
  /** Run shown; null follows the latest run. */
  readonly pinnedRun: string | null
  readonly view: SimView
  readonly phase: boolean
  /** Revision the Sequence viewer shows; null until it has shown something. */
  readonly viewerRev: number | null
  /** Picker values; null means the viewer's revision (else the latest) / the configured default / the engine's default slice. */
  readonly pick: { rev: number | null; phantom: string | null; engine: string | null; params: string | null } & SlicePick
  /** Plan or result; null: plan until the first run, then result. */
  readonly mode: PanelMode | null
  /** Crosshair of the three-pane views, world mm; null centres it on the planned slices. */
  readonly cursor: Point3 | null
  /** List the MT/CEST parameter sets an engine that simulates the water pool only would otherwise hide. */
  readonly showExchangeSets: boolean
  readonly toast: string | null
  /** Bumped whenever a part or ADC name list finishes loading. */
  readonly loaded: number
}

/** The slice picks left at the engine's defaults. */
export const NO_SLICE: SlicePick = { slice: null, orientation: null, fov: null, offset: null, slices: null, spacing: null }

const INITIAL: SimSnapshot = {
  status: 'loading', error: null, state: null, pinnedRun: null, view: 'image', phase: false,
  viewerRev: null, pick: { rev: null, phantom: null, engine: null, params: null, ...NO_SLICE }, showExchangeSets: false, mode: null, cursor: null, toast: null, loaded: 0,
}

/**
 * The slice picks that re-run a recorded request with the settings it had.
 * @param settings - settings of a run or failure record.
 * @returns the picks, null where the record had none.
 */
export function slicePicks(settings: SimSettings): SlicePick {
  return {
    slice: settings.slice ?? null, orientation: settings.orientation ?? null, fov: settings.fov === undefined ? null : fovPair(settings.fov),
    offset: settings.offset ?? null, slices: settings.slices ?? null, spacing: settings.spacing ?? null,
  }
}

/**
 * Query parameters of the slice picks; defaults are left out, a square fov is one number and pairs are `u,v`.
 * @param pick - the picks.
 * @returns parameters for the run route.
 */
export function sliceQuery(pick: SlicePick): Record<string, string | number> {
  const out: Record<string, string | number> = {}
  if (pick.slice !== null) out.slice = pick.slice
  if (pick.orientation !== null) out.orientation = pick.orientation
  if (pick.fov !== null) out.fov = pick.fov[0] === pick.fov[1] ? pick.fov[0] : pick.fov.join(',')
  if (pick.offset !== null && (pick.offset[0] !== 0 || pick.offset[1] !== 0)) out.offset = pick.offset.join(',')
  if (pick.slices !== null && pick.slices > 1) {
    out.slices = pick.slices
    if (pick.spacing !== null) out.spacing = pick.spacing
  }
  return out
}

/**
 * The picks with every default filled in from the phantom: the engine's default position, the whole phantom, one slice,
 * contiguous slices.
 * @param pick - the picks.
 * @param phantom - the phantom as listed (extent in metres).
 * @param centres - default position per orientation, from the scout; 0 without one.
 * @returns the prescription in mm.
 */
export function prescriptionOf(pick: SlicePick, phantom: Pick<PhantomInfo, 'dims' | 'fov'>, centres?: Record<SliceOrientation, number>): Prescription {
  const orientation = pick.orientation ?? 'axial'
  const { normal, inPlane: [u, v] } = SLICE_ORIENTATIONS[orientation]
  const thickness = phantom.fov[normal] * 1e3 / phantom.dims[normal]
  return {
    orientation, thickness,
    position: pick.slice ?? centres?.[orientation] ?? 0,
    fov: pick.fov ?? [phantom.fov[u] * 1e3, phantom.fov[v] * 1e3],
    offset: pick.offset ?? [0, 0],
    slices: pick.slices ?? 1,
    spacing: pick.spacing ?? thickness,
  }
}

/** Round to a tenth of a millimetre, the precision the slice controls keep. */
const tenth = (mm: number) => Math.round(mm * 10) / 10

/**
 * The picks that request a prescription, given the phantom: a value equal to its default stays null.
 * @param p - the prescription, e.g. after a drag.
 * @param phantom - the phantom as listed.
 * @param centres - default position per orientation.
 * @returns the picks.
 */
export function picksOf(p: Prescription, phantom: Pick<PhantomInfo, 'dims' | 'fov'>, centres?: Record<SliceOrientation, number>): SlicePick {
  const full = prescriptionOf({ ...NO_SLICE, orientation: p.orientation }, phantom, centres)
  const fov: [number, number] = [tenth(p.fov[0]), tenth(p.fov[1])]
  const offset: [number, number] = [tenth(p.offset[0]), tenth(p.offset[1])]
  return {
    orientation: p.orientation === 'axial' ? null : p.orientation,
    slice: tenth(p.position) === tenth(full.position) ? null : tenth(p.position),
    fov: fov[0] >= tenth(full.fov[0]) && fov[1] >= tenth(full.fov[1]) ? null : fov,
    offset: offset[0] === 0 && offset[1] === 0 ? null : offset,
    slices: p.slices > 1 ? p.slices : null,
    spacing: p.slices > 1 && tenth(p.spacing) !== tenth(full.thickness) ? tenth(p.spacing) : null,
  }
}

/**
 * A phantom as its engine lists it.
 * @param state - panel state.
 * @param engine - engine ID.
 * @param phantom - phantom ID.
 * @returns the phantom, or undefined while the engine has not listed its phantoms.
 */
export function phantomInfo(state: SimPanelState, engine: string, phantom: string): PhantomInfo | undefined {
  return state.engines.find(e => e.id === engine)?.phantoms?.find(p => p.id === phantom)
}

/**
 * Whether a phantom has more than one slice, so that a slice can be picked; false when unknown.
 * @param info - the phantom as listed.
 * @returns true for a 3D phantom.
 */
export const isVolume = (info: PhantomInfo | undefined): info is PhantomInfo => info !== undefined && info.dims[2] > 1


function api(path: string, params: Record<string, string | number>): string {
  const url = new URL(path.slice(1), document.baseURI)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v))
  return url.toString()
}

async function failure(response: Response): Promise<Error> {
  let message = `HTTP ${response.status}`
  try {
    message = ((await response.json()) as { error?: string }).error ?? message
  } catch {
    // The body was not JSON; keep the status line.
  }
  return new Error(message)
}

/**
 * The run a snapshot shows: the pinned run, else the latest run.
 * @param snap - the snapshot.
 * @returns the run, or null before the first run.
 */
export function shownRun(snap: SimSnapshot): SimRunRecord | null {
  const runs = snap.state?.runs ?? []
  return (snap.pinnedRun === null ? runs.at(-1) : runs.find(r => r.id === snap.pinnedRun)) ?? null
}

/**
 * Phantom choices for an engine: its listed phantoms once it has started, else the default and
 * every phantom used so far.
 * @param state - panel state.
 * @param engine - engine ID.
 * @returns phantom IDs and titles.
 */
export function phantomChoices(state: SimPanelState, engine: string): { id: string; title: string }[] {
  const found = state.engines.find(e => e.id === engine)
  const listed = found?.phantoms
  if (listed !== null && listed !== undefined) return listed.filter(p => p.id !== 'broken').map(p => ({ id: p.id, title: p.title }))
  const ids = [...new Set([found?.defaultPhantom ?? state.defaults.phantom, ...state.runs.filter(r => r.engine === engine).map(r => r.phantom)])]
  return ids.map(id => ({ id, title: id }))
}

/**
 * The revision a simulation runs when the picker names none: the one the Sequence viewer shows,
 * else the latest.
 * @param snap - the snapshot.
 * @returns the revision, or null before the first build.
 */
export function targetRev(snap: SimSnapshot): number | null {
  return snap.pick.rev ?? snap.viewerRev ?? snap.state?.revisions.at(-1)?.rev ?? null
}

/**
 * The set a simulation of a phantom uses when the picker names none.
 * @param state - panel state.
 * @param phantom - phantom ID.
 * @param engine - engine ID; an `<engine>/<phantom>` default wins over the phantom's.
 * @returns the set ID, or undefined when the phantom has no default.
 */
export function defaultParams(state: SimPanelState, phantom: string, engine: string): string | undefined {
  return state.defaults.params[`${engine}/${phantom}`] ?? state.defaults.params[phantom]
}

/** What the params picker lists: `sets` plainly, `waterOnly` under a group that says the engine uses their water pool only. */
export interface ParamChoices {
  sets: ParamSetInfo[]
  waterOnly: ParamSetInfo[]
  /** MT/CEST sets this phantom has under an engine that ignores their pools, listed or not; the toggle's count. */
  exchangeCount: number
}

/**
 * Sets the params picker offers for a phantom: sets made for it first, then the implicit
 * single-entry sets. Sets for other phantoms are left out. Under an engine that simulates the
 * water pool only, sets with MT or CEST pools move to `waterOnly`, which holds them all when
 * `showExchange` is set and otherwise only the chosen one, so the picker's value is always listed.
 * @param state - panel state.
 * @param phantom - phantom ID.
 * @param engine - the engine the run goes to.
 * @param showExchange - whether the hidden sets are revealed.
 * @param chosen - the chosen set ID.
 * @returns the sets in picker order.
 */
export function paramChoices(state: SimPanelState, phantom: string, engine: EngineState | undefined, showExchange: boolean, chosen: string): ParamChoices {
  const fits = state.paramSets.filter(set => set.phantoms.length === 0 || set.phantoms.includes(phantom))
  const ordered = [...fits.filter(set => !set.implicit), ...fits.filter(set => set.implicit)]
  if (engine === undefined || engine.exchange) return { sets: ordered, waterOnly: [], exchangeCount: 0 }
  const exchange = ordered.filter(set => set.exchangePools > 0)
  return {
    sets: ordered.filter(set => set.exchangePools === 0),
    waterOnly: exchange.filter(set => showExchange || set.id === chosen),
    exchangeCount: exchange.length,
  }
}

/**
 * @param count - number of MT/CEST pools.
 * @returns `1 MT/CEST pool`, `2 MT/CEST pools`.
 */
export function poolsText(count: number): string {
  return `${count} MT/CEST pool${count === 1 ? '' : 's'}`
}

/**
 * The note shown beside the picker when the chosen set has pools the engine will not simulate.
 * @param state - panel state.
 * @param engine - the engine the run goes to.
 * @param setId - the chosen set ID.
 * @returns the note, or null when nothing is ignored.
 */
export function exchangeNote(state: SimPanelState, engine: EngineState | undefined, setId: string): string | null {
  const pools = state.paramSets.find(set => set.id === setId)?.exchangePools ?? 0
  return engine === undefined || engine.exchange || pools === 0 ? null : `water pool only · ${poolsText(pools)} ignored`
}

export class SimStore {
  private snapshot: SimSnapshot = INITIAL
  private readonly listeners = new Set<() => void>()
  private readonly parts = new Map<string, Promise<PartArray>>()
  private readonly settled = new Map<string, PartArray>()
  private readonly adcNames = new Map<number, string[]>()
  private readonly scouts = new Map<string, ScoutState>()
  private refreshTimer: ReturnType<typeof setTimeout> | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private inflight: Promise<void> | undefined
  private expectUntil = 0
  private disposed = false
  private unfollow: (() => void) | undefined

  /**
   * @param sessionId - the session.
   * @param viewer - the Sequence viewer's channel, read when needed because that plugin may load after this one.
   */
  constructor(readonly sessionId: string, private readonly viewer: () => ShownSequenceChannel | undefined = () => undefined) {
    this.followViewer()
  }

  private followViewer(): void {
    if (this.unfollow !== undefined) return
    const channel = this.viewer()
    if (channel === undefined) return
    const read = () => { this.set({ viewerRev: channel.get(this.sessionId)?.rev ?? null }) }
    this.unfollow = channel.subscribe((id) => { if (id === this.sessionId) read() })
    read()
  }

  getSnapshot = (): SimSnapshot => this.snapshot
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    if (this.listeners.size === 1 && this.snapshot.status === 'loading') void this.refresh()
    return () => { this.listeners.delete(listener) }
  }

  private set(patch: Partial<SimSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
  }

  dispose(): void {
    this.disposed = true
    this.unfollow?.()
    clearTimeout(this.refreshTimer)
    clearInterval(this.pollTimer)
    this.listeners.clear()
  }

  /**
   * A job is about to start (the model called sim_run): poll until it shows up, for a while.
   * @param ms - how long to keep polling without a job.
   */
  expectJob(ms = 8000): void {
    this.expectUntil = Date.now() + ms
    this.scheduleRefresh(50)
  }

  /** Coalesce bursts of session events into one refresh. */
  scheduleRefresh(delayMs = 200): void {
    clearTimeout(this.refreshTimer)
    this.refreshTimer = setTimeout(() => { void this.refresh() }, delayMs)
  }

  refresh(): Promise<void> {
    this.inflight ??= this.load().finally(() => { this.inflight = undefined })
    return this.inflight
  }

  private async load(): Promise<void> {
    this.followViewer()
    let state: SimPanelState
    try {
      const response = await fetch(api(SIM_STATE_PATH, { sessionId: this.sessionId }), { credentials: 'same-origin' })
      if (!response.ok) throw await failure(response)
      state = await response.json() as SimPanelState
    } catch (error) {
      if (!this.disposed) this.set({ status: 'unavailable', error: (error as Error).message })
      return
    }
    if (this.disposed) return
    this.set({ state, status: 'ready', error: null })
    // Progress is in memory on the host: poll while a job is queued or running, or an engine is starting or setting itself up.
    clearInterval(this.pollTimer)
    if (state.jobs.length > 0 || state.engines.some(e => e.status === 'starting' || e.status === 'setup') || Date.now() < this.expectUntil) this.pollTimer = setInterval(() => { void this.refresh() }, 400)
  }

  /**
   * One stored array of a result, cached by key.
   * @param resultKey - run result key.
   * @param part - array name.
   * @returns the decoded array.
   */
  part(resultKey: string, part: SimPart): Promise<PartArray> {
    const id = `${resultKey}/${part}`
    let pending = this.parts.get(id)
    if (pending === undefined) {
      pending = (async () => {
        const response = await fetch(api(SIM_RESULT_PATH, { key: resultKey, part }), { credentials: 'same-origin' })
        if (!response.ok) throw await failure(response)
        const shape = (response.headers.get(SHAPE_HEADER) ?? '').split(',').map(Number)
        const [rows = 0, cols = 1] = shape
        return { rows, cols, shape, data: decodePart(await response.arrayBuffer(), { shape, dtype: FLOAT_PARTS.has(part) ? 'float32' : 'complex64' }) }
      })()
      pending.then((array) => { this.settled.set(id, array); this.set({ loaded: this.snapshot.loaded + 1 }) }, (error: Error) => {
        this.parts.delete(id)
        this.set({ toast: `Could not load the ${part}: ${error.message}` })
      })
      this.parts.set(id, pending)
    }
    return pending
  }

  /** A loaded array, or undefined (and a load is started). */
  loadedPart(resultKey: string, part: SimPart): PartArray | undefined {
    const found = this.settled.get(`${resultKey}/${part}`)
    if (found === undefined) void this.part(resultKey, part).catch(() => undefined)
    return found
  }

  /**
   * The scout of a 3D phantom to plan slices on; the first call starts loading it (the engine stores it once).
   * @param engine - engine ID.
   * @param phantom - phantom ID.
   * @returns its state; `none` when the engine offers no scout of it.
   */
  scout(engine: string, phantom: string): ScoutState {
    const id = `${engine}/${phantom}`
    const found = this.scouts.get(id)
    if (found !== undefined) return found
    this.scouts.set(id, { status: 'loading' })
    void (async () => {
      let next: ScoutState
      try {
        const response = await fetch(api(SIM_SCOUT_PATH, { engine, phantom }), { credentials: 'same-origin' })
        if (!response.ok) throw await failure(response)
        const scout = await response.json() as ScoutResponse
        const part = await this.part(scout.resultKey, 'scout')
        const [nz = 0, ny = 0, nx = 0] = part.shape ?? []
        const volume: Volume = { dims: [nx, ny, nz], voxel: [0, 1, 2].map(a => scout.fov[a]! * 1e3 / scout.dims[a]!) as [number, number, number], centre: [0, 0, 0], data: part.data }
        next = { status: 'ready', scout, volume }
      } catch (error) {
        next = { status: 'none', error: (error as Error).message }
      }
      if (this.disposed) return
      this.scouts.set(id, next)
      this.set({ loaded: this.snapshot.loaded + 1 })
    })()
    return { status: 'loading' }
  }

  /** Load the scout again after a failure (e.g. the engine was still setting up). */
  retryScout(engine: string, phantom: string): void {
    this.scouts.delete(`${engine}/${phantom}`)
    this.set({ loaded: this.snapshot.loaded + 1 })
  }

  /**
   * Element IDs of the ADC events of a revision, in acquisition order (index = signal row).
   * @param rev - revision.
   * @returns the IDs, or undefined while loading or when the model is unavailable.
   */
  adcIds(rev: number): string[] | undefined {
    const found = this.adcNames.get(rev)
    if (found !== undefined) return found
    this.adcNames.set(rev, [])
    void (async () => {
      try {
        const response = await fetch(api(MODEL_PATH, { sessionId: this.sessionId, rev }), { credentials: 'same-origin' })
        if (!response.ok) return
        const model = await response.json() as SequenceModel
        this.adcNames.set(rev, model.events.filter(e => e.kind === 'adc').toSorted((a, b) => a.t0 - b.t0).map(e => e.id))
        this.set({ loaded: this.snapshot.loaded + 1 })
      } catch {
        // Without the model the signal view shows ADC indices only.
      }
    })()
    return undefined
  }

  pin(runId: string | null): void { this.set({ pinnedRun: runId }) }
  setView(view: SimView): void { this.set({ view }) }
  togglePhase(): void { this.set({ phase: !this.snapshot.phase }) }
  toggleExchangeSets(): void { this.set({ showExchangeSets: !this.snapshot.showExchangeSets }) }
  setPick(patch: Partial<SimSnapshot['pick']>): void { this.set({ pick: { ...this.snapshot.pick, ...patch } }) }
  setMode(mode: PanelMode): void { this.set({ mode }) }
  setCursor(cursor: Point3 | null): void { this.set({ cursor }) }
  dismissToast(): void { this.set({ toast: null }) }

  /** Show the latest run of a revision and phantom (a chip click); false when there is none. */
  async reveal(rev: number, phantom: string, engine: string | null): Promise<boolean> {
    await this.refresh()
    const run = this.snapshot.state?.runs.findLast(r => r.rev === rev && r.phantom === phantom && (engine === null || r.engine === engine))
    if (run === undefined) {
      this.set({ toast: `No simulation of r${rev} on ${phantom} in this session` })
      return false
    }
    const latest = this.snapshot.state!.runs.at(-1)
    this.set({ pinnedRun: run.id === latest?.id ? null : run.id, mode: 'result' })
    return true
  }

  /** A poll already in flight can return the state from before a POST and stop polling. */
  private async refreshAfterWrite(): Promise<void> {
    await this.inflight
    if (!this.disposed) await this.refresh()
  }

  /** Queue a simulation with the picker values (or explicit overrides). */
  async simulate(overrides: Partial<SimSnapshot['pick']> = {}): Promise<void> {
    const pick = { ...this.snapshot.pick, ...overrides }
    const params: Record<string, string | number> = { sessionId: this.sessionId }
    const rev = pick.rev ?? this.snapshot.viewerRev
    if (rev !== null) params.rev = rev
    if (pick.phantom !== null) params.phantom = pick.phantom
    if (pick.engine !== null) params.engine = pick.engine
    if (pick.params !== null) params.params = pick.params
    Object.assign(params, sliceQuery(pick))
    try {
      const response = await fetch(api(SIM_RUN_PATH, params), { method: 'POST', credentials: 'same-origin' })
      if (!response.ok) throw await failure(response)
      // Follow the new run when it lands.
      this.set({ pinnedRun: null, mode: 'result' })
    } catch (error) {
      this.set({ toast: `Simulation request failed: ${(error as Error).message}` })
    } finally {
      await this.refreshAfterWrite()
    }
  }

  async cancel(id?: string): Promise<void> {
    try {
      const response = await fetch(api(SIM_CANCEL_PATH, { sessionId: this.sessionId, ...(id === undefined ? {} : { id }) }), { method: 'POST', credentials: 'same-origin' })
      if (!response.ok) throw await failure(response)
    } catch (error) {
      this.set({ toast: `Cancel failed: ${(error as Error).message}` })
    } finally {
      await this.refreshAfterWrite()
    }
  }

  /** Start an engine (Retry on an unavailable engine). */
  async connect(engine: string): Promise<void> {
    const request = fetch(api(SIM_CONNECT_PATH, { engine }), { method: 'POST', credentials: 'same-origin' })
    this.scheduleRefresh(50)
    await request.catch(() => undefined)
    await this.refreshAfterWrite()
  }
}
