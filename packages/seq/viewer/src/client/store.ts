/**
 * Per-session viewer state shared by the viewer tab and the reference chips. The viewer follows the
 * session's active sequence: when it changes (here, in chat or in another tab), the shown revision,
 * selection and view reset to the new sequence's latest revision.
 */
import {
  parseElementId, resolve, resolveBetween, ElementIdError, formatElementId, sequenceOf,
  computeTrajectory, type Channel, type NavigateRecord, type SequenceModel, type SequenceTemplate, type Trajectory,
} from '@pulseos/seq-protocol'
import {
  BUILD_PATH, MAX_SEQ_FILE_BYTES, MODEL_PATH, PROFILE_PATH, READ_PATH, RECIPE_PATH, SEQ_PATH, SEQUENCES_PATH, STATE_PATH, TEMPLATES_PATH,
  type ReadResult, type SequenceStart, type ViewerState,
} from '../routes.ts'
import { clampView, SequenceIndex, type Viewport } from './geometry.ts'

/** Chip presentation state for one `[[id|rN]]`. */
export type ChipStatus = 'current' | 'changed' | 'gone' | 'unresolved' | 'loading'
export interface ChipState { status: ChipStatus; channel: Channel | 'param' | 'block' | null; rev: number | null; latest: number | null; detail: string }

export interface ViewerSnapshot {
  readonly status: 'loading' | 'ready' | 'unavailable'
  readonly error: string | null
  readonly state: ViewerState | null
  /** Revision shown; null follows the latest. */
  readonly pinnedRev: number | null
  readonly shownRev: number | null
  readonly model: SequenceModel | null
  readonly index: SequenceIndex | null
  readonly view: Viewport | null
  readonly selection: string | null
  readonly hover: { id: string; rev: number | null } | null
  readonly pulse: number
  readonly recipe: { rev: number; source: string } | null
  readonly phaseOpen: boolean
  readonly hidden: readonly Channel[]
  readonly toast: string | null
  readonly flash: { ids: ReadonlySet<string>; at: number } | null
  readonly chips: number
  /** Readout the k-space trajectory tab highlights: an ADC instance, its role-level ID or its block; null for none. */
  readonly readout: string | null
  /** Template catalogue; null until loaded. */
  readonly templates: readonly SequenceTemplate[] | null
  /**
   * An uploaded `.seq` file shown read-only instead of the session's sequence: `reading` while the
   * host renders it, then `model`/`index`/`view` show the file. It is not part of the session.
   */
  readonly file: { name: string; status: 'reading' | 'shown' } | null
  /**
   * The "Start from template" page is open over the viewer. With no revision yet the page is the
   * empty state, whatever this says.
   */
  readonly picker: boolean
}

const INITIAL: ViewerSnapshot = {
  status: 'loading', error: null, state: null, pinnedRev: null, shownRev: null, model: null, index: null, view: null,
  selection: null, hover: null, pulse: 0, recipe: null, phaseOpen: false, hidden: [], toast: null, flash: null, chips: 0,
  readout: null,
  templates: null, file: null, picker: false,
}

function api(path: string, params: Record<string, string | number>): string {
  const url = new URL(path.slice(1), document.baseURI)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v))
  return url.toString()
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal: signal ?? null, credentials: 'same-origin' })
  if (!response.ok) {
    let message = `HTTP ${response.status}`
    try {
      message = ((await response.json()) as { error?: string }).error ?? message
    } catch {
      // The body was not JSON; keep the status line.
    }
    throw new Error(message)
  }
  return await response.json() as T
}

/**
 * Role-level IDs to flash after a live update: events whose content changed, and roles without
 * events (delay blocks) whose duration changed. A role with changed events flashes only those events.
 * @param older - model shown before.
 * @param newer - model shown now.
 * @returns role-level element IDs.
 */
export function changedIds(older: SequenceModel, newer: SequenceModel): Set<string> {
  const ids = new Set<string>()
  const before = new Map(older.roles.flatMap(r => [[r.id, r.fingerprint] as const, ...r.events.map(e => [e.id, e.fingerprint] as const)]))
  for (const role of newer.roles) {
    const events = role.events.filter(e => before.get(e.id) !== e.fingerprint)
    for (const event of events) ids.add(event.id)
    if (role.events.length === 0 && before.get(role.id) !== role.fingerprint) ids.add(role.id)
  }
  return ids
}

/**
 * The window a newly shown sequence opens with: its first two repetitions, or all of it.
 * @param model - the sequence model.
 * @param index - its index.
 * @returns the window.
 */
export function defaultView(model: SequenceModel, index: SequenceIndex): Viewport {
  const first = index.repetitions[0]
  return clampView({ t0: 0, t1: first === undefined ? model.duration : Math.min(model.duration, index.repetitions[1]?.end ?? first.end) }, model.duration)
}

export class ViewerStore {
  private snapshot: ViewerSnapshot = INITIAL
  private readonly listeners = new Set<() => void>()
  /** Models by `<sequence>/<rev>`. */
  private readonly models = new Map<string, Promise<SequenceModel>>()
  private readonly settled = new Map<string, SequenceModel>()
  private refreshTimer: ReturnType<typeof setTimeout> | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private inflight: Promise<void> | undefined
  private stale = false
  private disposed = false
  private readonly trajectories = new WeakMap<SequenceModel, Trajectory>()

  constructor(readonly sessionId: string) {}

  getSnapshot = (): ViewerSnapshot => this.snapshot
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    if (this.listeners.size === 1 && this.snapshot.status === 'loading') void this.refresh()
    return () => { this.listeners.delete(listener) }
  }

  private set(patch: Partial<ViewerSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
  }

  dispose(): void {
    this.disposed = true
    clearTimeout(this.refreshTimer)
    clearInterval(this.pollTimer)
    this.listeners.clear()
  }

  /** Coalesce bursts of session events into one refresh. */
  scheduleRefresh(delayMs = 250): void {
    clearTimeout(this.refreshTimer)
    this.refreshTimer = setTimeout(() => { void this.refresh() }, delayMs)
  }

  /** Reload the revision list and, when the shown revision changed, its model. */
  refresh(): Promise<void> {
    // A refresh requested during a load runs another load after it, so a caller that changed
    // host state (created or switched a sequence) never settles on a response from before the change.
    if (this.inflight !== undefined) {
      this.stale = true
      return this.inflight
    }
    this.inflight = (async () => {
      do {
        this.stale = false
        await this.load()
      } while (this.stale && !this.disposed)
    })().finally(() => { this.inflight = undefined })
    return this.inflight
  }

  private async load(): Promise<void> {
    let state: ViewerState
    try {
      state = await getJson<ViewerState>(api(STATE_PATH, { sessionId: this.sessionId }))
    } catch (error) {
      if (this.disposed) return
      this.set({ status: 'unavailable', error: (error as Error).message })
      return
    }
    if (this.disposed) return
    const switched = this.snapshot.state !== null && this.snapshot.state.sequence !== state.sequence
    const previousLatest = switched ? null : this.snapshot.state?.revisions.at(-1)?.rev ?? null
    this.set(switched
      ? { state, status: 'ready', error: null, pinnedRev: null, shownRev: null, model: null, index: null, view: null, selection: null, hover: null, recipe: null, flash: null }
      : { state, status: 'ready', error: null })
    clearInterval(this.pollTimer)
    if (state.building) this.pollTimer = setInterval(() => { void this.refresh() }, 1000)
    const latest = state.revisions.at(-1)?.rev ?? null
    const target = this.snapshot.pinnedRev ?? latest
    if (target !== null && target !== this.snapshot.shownRev && this.snapshot.file === null) await this.show(target, previousLatest !== null && latest !== previousLatest && this.snapshot.pinnedRev === null)
    // A new revision (a template, or the model's build after "Start from scratch") or a switch to another
    // sequence replaces the template page.
    if (latest !== previousLatest || switched) this.set({ chips: this.snapshot.chips + 1, picker: switched || previousLatest !== null ? false : this.snapshot.picker })
  }

  /** ID of the sequence the viewer shows (the session's active sequence), or null before the first load. */
  get sequence(): string | null {
    return this.snapshot.state?.sequence ?? null
  }

  private params(extra: Record<string, string | number> = {}): Record<string, string | number> {
    const sequence = this.sequence
    return { sessionId: this.sessionId, ...(sequence === null ? {} : { sequence }), ...extra }
  }

  /** Model of one revision of the shown sequence, cached; rejects when the host cannot provide it. */
  model(rev: number): Promise<SequenceModel> {
    const key = `${this.sequence}/${rev}`
    let pending = this.models.get(key)
    if (pending === undefined) {
      pending = getJson<SequenceModel>(api(MODEL_PATH, this.params({ rev })))
      pending.then(model => { this.settled.set(key, model); this.set({ chips: this.snapshot.chips + 1 }) }, () => { this.models.delete(key) })
      this.models.set(key, pending)
    }
    return pending
  }

  private async show(rev: number, live: boolean): Promise<void> {
    const old = this.snapshot.model
    const sequence = this.sequence
    let model: SequenceModel
    try {
      model = await this.model(rev)
    } catch (error) {
      this.set({ toast: `Could not load r${rev}: ${(error as Error).message}` })
      return
    }
    // The active sequence changed while the model loaded; the newer load shows its own revision.
    if (this.disposed || this.sequence !== sequence) return
    if (this.snapshot.file !== null) return // closeFile() shows the session's sequence again
    const index = new SequenceIndex(model)
    // Keep the window across revisions of one sequence; a different sequence (another template or
    // recipe) gets its own default window, since the old one is in the wrong time scale.
    const view = this.snapshot.view === null || old === null || old.seq !== model.seq
      ? defaultView(model, index)
      : clampView(this.snapshot.view, model.duration)
    let selection = this.snapshot.selection
    let toast = this.snapshot.toast
    if (selection !== null && resolve(model, selection).status === 'gone') {
      toast = `${selection.replace(/^[^:]+:/, '')} no longer exists in r${rev}`
      selection = null
    }
    const flash = live && old !== null ? { ids: changedIds(old, model), at: Date.now() } : this.snapshot.flash
    this.set({ model, index, shownRev: rev, view, selection, toast, flash })
  }

  /** Show a revision; null follows the latest. */
  pin(rev: number | null): Promise<void> {
    this.set({ pinnedRev: rev })
    const latest = this.snapshot.state?.revisions.at(-1)?.rev ?? null
    const target = rev ?? latest
    return target === null ? Promise.resolve() : this.show(target, false)
  }

  /** Apply a navigation the model requested (`seq_show`): show its revision, select and frame. */
  async navigate(record: NavigateRecord): Promise<void> {
    this.closeFile()
    await this.refresh()
    if (sequenceOf(record) !== this.sequence) return
    const latest = this.snapshot.state?.revisions.at(-1)?.rev ?? null
    if (latest === null || this.disposed) return
    const pinned = record.rev === latest ? null : record.rev
    if (pinned !== this.snapshot.pinnedRev || this.snapshot.shownRev !== record.rev) await this.pin(pinned)
    if (this.snapshot.shownRev !== record.rev) return
    this.set({ selection: record.select, pulse: this.snapshot.pulse + 1 })
    this.setView(record.view)
  }

  setView(view: Viewport): void {
    if (this.snapshot.model === null) return
    this.set({ view: clampView(view, this.snapshot.model.duration) })
  }

  /** Highlight a readout in the k-space trajectory tab. */
  focusReadout(id: string | null): void {
    this.set({ readout: id })
  }

  /**
   * k-space trajectory of a model, computed once per model.
   * @param model - a model this store loaded.
   * @returns the trajectory at every ADC sample.
   */
  trajectory(model: SequenceModel): Trajectory {
    let trajectory = this.trajectories.get(model)
    if (trajectory === undefined) {
      trajectory = computeTrajectory(model)
      this.trajectories.set(model, trajectory)
    }
    return trajectory
  }

  select(id: string | null): void {
    this.set({ selection: id, recipe: id === null ? this.snapshot.recipe : this.snapshot.recipe })
  }

  /** Select and frame an element (from a chip click). Gone elements switch to the chip's revision. */
  async reveal(id: string, rev: number | null): Promise<void> {
    this.closeFile()
    await this.refresh()
    const latest = this.snapshot.state?.revisions.at(-1)?.rev ?? null
    if (latest === null) return
    let target = this.snapshot.shownRev ?? latest
    let model = await this.model(target)
    if (resolve(model, id).status === 'gone' && rev !== null) {
      await this.pin(rev)
      target = rev
      model = await this.model(rev)
    }
    this.set({ selection: id, pulse: this.snapshot.pulse + 1 })
    this.frame(id, model)
  }

  /** Frame an element with 10% padding (its first instance for role-level IDs). */
  frame(id: string, model = this.snapshot.model): void {
    if (model === null) return
    let found
    try {
      found = resolve(model, id)
    } catch (error) {
      if (error instanceof ElementIdError) return
      throw error
    }
    if (found.status !== 'ok') return
    let start: number
    let end: number
    switch (found.kind) {
      case 'event': start = found.element.t0; end = found.element.t0 + found.element.duration; break
      case 'block': start = found.element.t0; end = found.element.t0 + found.element.duration; break
      case 'role-event': {
        const e = model.events.find(x => x.role === found.element.role && x.name === found.element.name)!
        start = e.t0; end = e.t0 + e.duration; break
      }
      case 'role': {
        const b = model.blocks.find(x => x.role === found.element.role)!
        start = b.t0; end = b.t0 + b.duration; break
      }
      case 'param':
      case 'marker': {
        const m = model.markers.find(x => x.id === id)
        if (m === undefined) return
        start = m.start ?? m.t; end = m.t; break
      }
    }
    const span = Math.max(end - start, 20e-6)
    this.setView({ t0: start - span * 0.6, t1: end + span * 0.6 })
  }

  highlight(id: string | null, rev: number | null = null): void {
    this.set({ hover: id === null ? null : { id, rev }, pulse: id === null ? this.snapshot.pulse : this.snapshot.pulse + 1 })
  }

  togglePhase(): void { this.set({ phaseOpen: !this.snapshot.phaseOpen }) }
  toggleChannel(channel: Channel): void {
    const hidden = this.snapshot.hidden.includes(channel) ? this.snapshot.hidden.filter(c => c !== channel) : [...this.snapshot.hidden, channel]
    this.set({ hidden })
  }
  dismissToast(): void { this.set({ toast: null }) }

  async loadRecipe(rev: number): Promise<void> {
    if (this.snapshot.recipe?.rev === rev) return
    try {
      const recipe = await getJson<{ rev: number; source: string }>(api(RECIPE_PATH, this.params({ rev })))
      this.set({ recipe: { rev, source: recipe.source } })
    } catch (error) {
      this.set({ toast: `Could not load the recipe of r${rev}: ${(error as Error).message}` })
    }
  }

  seqUrl(rev: number): string {
    return api(SEQ_PATH, this.params({ rev }))
  }

  /**
   * Create a sequence and make it active.
   * @param title - display title.
   * @param start - empty, the bundled default recipe, or a copy of the active sequence's latest revision.
   * @returns true when the sequence was created (a failed first build still creates it).
   */
  async createSequence(title: string, start: SequenceStart): Promise<boolean> {
    if (start !== 'empty') this.set({ state: this.snapshot.state === null ? null : { ...this.snapshot.state, building: true } })
    return await this.sequenceOp({ op: 'create', title, start })
  }

  /** Make a sequence active. */
  selectSequence(id: string): Promise<boolean> {
    return this.sequenceOp({ op: 'select', sequence: id })
  }

  /** Change a sequence's title. */
  renameSequence(id: string, title: string): Promise<boolean> {
    return this.sequenceOp({ op: 'rename', sequence: id, title })
  }

  /** Remove a sequence from the session's list. */
  deleteSequence(id: string): Promise<boolean> {
    return this.sequenceOp({ op: 'delete', sequence: id })
  }

  private async sequenceOp(params: Record<string, string>): Promise<boolean> {
    // Switching sequences leaves a read-only .seq file view; renaming keeps it.
    if (params.op !== 'rename') this.closeFile()
    try {
      const response = await fetch(api(SEQUENCES_PATH, { sessionId: this.sessionId, ...params }), { method: 'POST', credentials: 'same-origin' })
      if (response.ok || response.status === 422) return true
      let message = `HTTP ${response.status}`
      try {
        message = ((await response.json()) as { error?: string }).error ?? message
      } catch {
        // The body was not JSON; keep the status line.
      }
      this.set({ toast: message })
      return false
    } catch (error) {
      this.set({ toast: `Request failed: ${(error as Error).message}` })
      return false
    } finally {
      await this.refresh()
    }
  }

  async buildDefault(): Promise<void> {
    await this.requestBuild({ sessionId: this.sessionId })
  }

  /** Load the template catalogue once. */
  async loadTemplates(): Promise<void> {
    if (this.snapshot.templates !== null) return
    try {
      const templates = await getJson<SequenceTemplate[]>(api(TEMPLATES_PATH, {}))
      if (!this.disposed) this.set({ templates })
    } catch (error) {
      this.set({ templates: [], toast: `Could not load the templates: ${(error as Error).message}` })
    }
  }

  /**
   * Build a template as the session's next revision. A failure is recorded like any build and
   * shown by the failure banner.
   * @param name - template (bundled recipe) name.
   */
  async buildTemplate(name: string): Promise<void> {
    this.closeFile()
    this.set({ pinnedRev: null, picker: false })
    await this.requestBuild({ sessionId: this.sessionId, template: name })
  }

  /** Open or close the "Start from template" page. */
  setPicker(open: boolean): void {
    if (this.snapshot.picker !== open) this.set({ picker: open })
  }

  private async requestBuild(params: Record<string, string>): Promise<void> {
    this.set({ state: this.snapshot.state === null ? null : { ...this.snapshot.state, building: true } })
    try {
      const response = await fetch(api(BUILD_PATH, this.params(params)), { method: 'POST', credentials: 'same-origin' })
      if (!response.ok && response.status !== 422) {
        let message = `HTTP ${response.status}`
        try {
          message = ((await response.json()) as { error?: string }).error ?? message
        } catch {
          // The body was not JSON; keep the status line.
        }
        this.set({ toast: `Build request failed: ${message}` })
      }
    } finally {
      await this.refresh()
    }
  }

  /**
   * Render a `.seq` file read-only in place of the session's sequence. The file goes to the host,
   * which reads it with pypulseq; nothing is added to the session.
   * @param file - the chosen file.
   */
  async openFile(file: File): Promise<void> {
    if (file.size > MAX_SEQ_FILE_BYTES) {
      this.set({ toast: `${file.name} is larger than ${MAX_SEQ_FILE_BYTES >> 20} MiB` })
      return
    }
    const previous = this.snapshot.file
    this.set({ file: { name: file.name, status: 'reading' } })
    let result: ReadResult
    try {
      const response = await fetch(api(READ_PATH, { name: file.name }), {
        method: 'POST', credentials: 'same-origin', body: await file.arrayBuffer(), headers: { 'content-type': 'application/octet-stream' },
      })
      result = response.ok || response.status === 422
        ? await response.json() as ReadResult
        : { ok: false, error: { kind: 'http', message: ((await response.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${response.status}`, line: null } }
    } catch (error) {
      result = { ok: false, error: { kind: 'http', message: (error as Error).message, line: null } }
    }
    if (this.disposed || this.snapshot.file?.name !== file.name || this.snapshot.file.status !== 'reading') return
    if (!result.ok) {
      this.set({ file: previous, toast: `Could not read ${file.name}: ${result.error.message}` })
      if (previous === null) void this.refresh() // a revision that arrived while reading is shown now
      return
    }
    const index = new SequenceIndex(result.model)
    const view = defaultView(result.model, index)
    this.set({ file: { name: result.name, status: 'shown' }, model: result.model, index, view, shownRev: null, selection: null, hover: null, flash: null })
  }

  /** Leave the read-only file view and show the session's sequence again. */
  closeFile(): void {
    if (this.snapshot.file === null) return
    this.set({ file: null, model: null, index: null, view: null, shownRev: null, selection: null, flash: null })
    void this.refresh()
  }

  /**
   * Select the session's scanner profile. The host records the choice and rebuilds the current
   * revision against it; a rebuild that fails shows the failure banner like any other build.
   * @param id - profile id.
   */
  async selectProfile(id: string): Promise<void> {
    const state = this.snapshot.state
    if (state === null || state.profile.id === id) return
    const option = state.profiles.find(p => p.id === id)
    this.set({
      state: {
        ...state,
        building: state.revisions.length > 0,
        profile: { id, title: option?.title ?? id, limits: option === undefined ? {} : { b0_T: option.b0_T } },
      },
    })
    try {
      const response = await fetch(api(PROFILE_PATH, { sessionId: this.sessionId, id }), { method: 'POST', credentials: 'same-origin' })
      if (!response.ok && response.status !== 422) {
        let message = `HTTP ${response.status}`
        try {
          message = ((await response.json()) as { error?: string }).error ?? message
        } catch {
          // The body was not JSON; keep the status line.
        }
        this.set({ toast: `Could not select scanner profile ${id}: ${message}` })
      }
    } catch (error) {
      this.set({ toast: `Could not select scanner profile ${id}: ${(error as Error).message}` })
    } finally {
      await this.refresh()
    }
  }

  /**
   * Chip state for a reference: resolved against its own revision and compared with the latest.
   * Triggers model loads as needed; subscribers are notified when they settle.
   * @param id - element ID text.
   * @param rev - pinned revision, or null for the latest.
   * @returns the presentation state.
   */
  chipState(id: string, rev: number | null): ChipState {
    let parsed
    try {
      parsed = parseElementId(id)
    } catch (error) {
      if (!(error instanceof ElementIdError)) throw error
      return { status: 'unresolved', channel: null, rev, latest: null, detail: 'not a valid element ID' }
    }
    if (this.snapshot.status === 'loading') { void this.refresh(); return { status: 'loading', channel: null, rev, latest: null, detail: '' } }
    const latest = this.snapshot.state?.revisions.at(-1)?.rev ?? null
    if (latest === null) return { status: 'unresolved', channel: null, rev, latest, detail: 'no sequence has been built yet' }
    const own = rev ?? latest
    if (!this.snapshot.state!.revisions.some(r => r.rev === own)) return { status: 'unresolved', channel: null, rev, latest, detail: `there is no revision r${own}` }
    const ownModel = this.settled.get(`${this.sequence}/${own}`)
    const latestModel = this.settled.get(`${this.sequence}/${latest}`)
    if (ownModel === undefined || latestModel === undefined) {
      if (ownModel === undefined) void this.model(own).catch(() => undefined)
      if (latestModel === undefined) void this.model(latest).catch(() => undefined)
      return { status: 'loading', channel: null, rev, latest, detail: '' }
    }
    const found = resolve(ownModel, parsed)
    if (found.status === 'gone') return { status: 'unresolved', channel: null, rev, latest, detail: found.reason }
    const channel = found.kind === 'event' || found.kind === 'role-event' ? found.element.channel
      : found.kind === 'param' || found.kind === 'marker' ? 'param' : 'block'
    if (own === latest) return { status: 'current', channel, rev, latest, detail: '' }
    const now = resolveBetween(ownModel, latestModel, formatElementId(parsed))
    if (now.status === 'gone') return { status: 'gone', channel, rev, latest, detail: `no longer exists at r${latest}` }
    return { status: now.status === 'same' ? 'current' : 'changed', channel, rev, latest, detail: now.status === 'same' ? '' : `changed since r${own}` }
  }
}

/**
 * Whether two element IDs refer to the same element or one contains the other
 * (a role-level ID matches all of its instances and events).
 * @param selected - selected or highlighted ID.
 * @param candidate - an event or block ID being drawn.
 * @returns true when `candidate` belongs to `selected`.
 */
export function matchesSelection(selected: string, candidate: string): boolean {
  if (selected === candidate) return true
  let a
  let b
  try {
    a = parseElementId(selected)
    b = parseElementId(candidate)
  } catch {
    // Malformed IDs match nothing.
    return false
  }
  if (a.seq !== b.seq || a.role !== b.role) return false
  if (a.event !== undefined && a.event !== b.event) return false
  if (a.loop.length > 0 && JSON.stringify(a.loop) !== JSON.stringify(b.loop)) return false
  return true
}
