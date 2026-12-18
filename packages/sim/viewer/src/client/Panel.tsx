/** The Simulation page body. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ParamSetInfo } from '@pulseos/sim-library'
import { describeSlice, MAX_SLICES, SLICE_ORIENTATION_IDS, SLICE_ORIENTATIONS, type ImageRunRecord, type PhantomInfo, type SimJob, type SimRunRecord, type SliceOrientation, type SpectrumRunRecord } from '@pulseos/sim-protocol'
import type { SimPanelState } from '../routes.ts'
import { busiestSlice, cestMap, complexValues, DARK, fitAspect, LIGHT, linePeak, mapDims, num, pixels, signalEnvelope, sliceOf, spectrumOf, spectrumTrace, voxelAtPoint, voxelSpectrum, voxelWeights, type Palette, type PixelMode, type Spectrum, type SpectrumCurve, type TissueSpectra } from './draw.ts'
import { autoWindow, dragWindow, nearestPlane, previewSlabs, stackCursor, stackVolume, voxelIndex, type Point3, type Region, type Volume } from './ortho.ts'
import { OrthoView } from './OrthoView.tsx'
import { defaultParams, exchangeNote, isVolume, NO_SLICE, paramChoices, phantomChoices, phantomInfo, picksOf, poolsText, prescriptionOf, shownRun, slicePicks, targetRev, type PartArray, type SimSnapshot, type SimStore, type SimView } from './store.ts'
import type { SchemeSource } from './theme.ts'
import styles from './panel.module.css'

/** Actions the page needs from the host page. */
export interface PanelActions {
  /** Insert a `[[sim:...]]` chip for a run into this session's composer. */
  reference(run: SimRunRecord): boolean
}

export interface PanelProps {
  sessionId: string
  store: SimStore
  actions: PanelActions
  scheme: SchemeSource
}

const IMAGE_VIEWS: [SimView, string][] = [['image', 'Image'], ['kspace', 'k-space'], ['signal', 'Signal']]
const SPECTRUM_VIEWS: [SimView, string][] = [['zspec', 'Z-spectrum'], ['asym', 'MTRasym']]

function useSize<T extends HTMLElement>(): [React.RefObject<T>, { width: number; height: number }] {
  const ref = useRef<T>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const element = ref.current
    if (element === null) return
    const observer = new ResizeObserver(([entry]) => {
      const box = entry!.contentRect
      setSize(s => (s.width === box.width && s.height === box.height ? s : { width: box.width, height: box.height }))
    })
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [])
  return [ref, size]
}

function prepareCanvas(canvas: HTMLCanvasElement, width: number, height: number): CanvasRenderingContext2D | null {
  const dpr = window.devicePixelRatio || 1
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
    canvas.style.width = `${width}px`
    canvas.style.height = `${height}px`
  }
  const g = canvas.getContext('2d')
  g?.setTransform(dpr, 0, 0, dpr, 0, 0)
  return g
}

const seconds = (ms: number | undefined) => (ms === undefined ? '?' : ms >= 1000 ? `${num(ms / 1000)} s` : `${Math.round(ms)} ms`)

/** What a running job reports, e.g. ` · line 12/64`; the engine's message wins over the counts. */
function progressDetail(progress: SimJob['progress']): string {
  if (progress === null) return ''
  const text = progress.message ?? (progress.total === null ? '' : `${progress.done}/${progress.total}`)
  return text === '' ? '' : ` · ${text}`
}

/** Total time and the phases the engine reported, e.g. `0.85 s (graph 24 ms · simulate 601 ms · recon 1 ms)`. */
function timingText(timing: Record<string, number>): string {
  const phases = ([['graphMs', 'graph'], ['simulateMs', 'simulate'], ['recoMs', 'recon']] as const)
    .filter(([key]) => timing[key] !== undefined).map(([key, label]) => `${label} ${seconds(timing[key])}`)
  const total = timing.totalMs ?? Object.values(timing).reduce((a, b) => a + b, 0)
  return phases.length > 0 ? `${seconds(total)} (${phases.join(' · ')})` : seconds(total)
}

function runLabel(run: SimRunRecord, state: SimPanelState): string {
  const set = run.params?.set
  return `r${run.rev} · ${run.phantom}${set === undefined || set === defaultParams(state, run.phantom, run.engine) ? '' : ` · ${set}`}${run.engine === state.defaults.engine ? '' : ` · ${run.engine}`}`
}

const SYNC_HINT = 'Not downloaded yet; the first simulation with it downloads it (needs network).'

export function Panel({ sessionId, store, actions, scheme }: PanelProps) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const theme = useSyncExternalStore(scheme.subscribe, scheme.getSnapshot, scheme.getSnapshot)
  const palette = theme === 'dark' ? DARK : LIGHT
  useEffect(() => {
    if (snap.toast === null) return
    const timer = setTimeout(() => { store.dismissToast() }, 4500)
    return () => { clearTimeout(timer) }
  }, [snap.toast, store])

  const state = snap.state
  const run = shownRun(snap)
  const wantedRev = state === null ? null : snap.viewerRev ?? state.revisions.at(-1)?.rev ?? null
  const job = state?.jobs.find(j => j.state === 'running') ?? state?.jobs[0] ?? null
  const engineId = snap.pick.engine ?? state?.defaults.engine ?? ''
  const engine = state?.engines.find(e => e.id === engineId) ?? null
  const jobEngine = job === null ? null : state?.engines.find(e => e.id === job.engine) ?? null
  const failure = state?.lastFailure !== null && state?.lastFailure !== undefined && state.lastFailure.afterRuns === state.runs.length && job === null
    ? state.lastFailure : null

  return (
    <div className={styles.root} data-pulseos-sim={sessionId} data-theme={theme} tabIndex={-1}>
      {state !== null && <Toolbar snap={snap} state={state} store={store} busy={job !== null} />}
      {snap.status === 'unavailable' && (
        <div className={styles.bannerBad} role="alert">
          Simulation service unavailable — {snap.error}
          <button type="button" className={styles.linkButton} onClick={() => { void store.refresh() }}>Retry</button>
        </div>
      )}
      {job !== null && (
        <div className={styles.progress} role="status" aria-label="Simulation progress" {...(jobEngine?.status === 'setup' ? { 'data-pulseos-sim-setup': '' } : {})}>
          <span className={styles.spinner} aria-hidden="true" />
          {jobEngine?.status === 'setup' ? (
            <span>
              Setting up the {job.engine} engine (first run)… {jobEngine.setup?.step}
              {state!.jobs.length > 1 ? ` (+${state!.jobs.length - 1} queued)` : ''}
            </span>
          ) : (
            <span>
              {job.state === 'queued' ? 'Queued' : jobEngine?.status === 'starting' && job.progress === null ? `Starting ${job.engine}` : 'Simulating'} r{job.rev} · {job.phantom}
              {progressDetail(job.progress)}
              {state!.jobs.length > 1 ? ` (+${state!.jobs.length - 1} queued)` : ''}
            </span>
          )}
          {jobEngine?.status !== 'setup' && <span className={styles.bar}><span style={{ width: `${job.progress?.total ? Math.round(100 * job.progress.done / job.progress.total) : 0}%` }} /></span>}
          {jobEngine?.status === 'setup' && <span className={styles.spacer} />}
          <button type="button" className={styles.plain} onClick={() => { void store.cancel() }}>Cancel</button>
          {jobEngine?.status === 'setup' && jobEngine.setup !== null && jobEngine.setup.log.length > 0 && (
            <pre className={`${styles.trace} ${styles.progressLog}`}>{jobEngine.setup.log.join('\n')}</pre>
          )}
        </div>
      )}
      {engine?.status === 'unavailable' && (
        <div className={styles.bannerBad} role="alert" data-pulseos-sim-unavailable="">
          <b>The {engine.id} engine is unavailable.</b>
          <pre className={styles.trace}>{engine.error}</pre>
          <button type="button" className={styles.linkButton} onClick={() => { void store.connect(engine.id) }}>Retry</button>
        </div>
      )}
      {failure !== null && failure.error.kind !== 'unavailable' && (
        <div className={styles.bannerBad} role="alert" data-pulseos-sim-failed="">
          <span>Simulation of r{failure.rev} on {failure.phantom}{failure.params !== undefined && failure.params !== defaultParams(state!, failure.phantom, failure.engine) ? ` with ${failure.params}` : ''} {failure.error.kind === 'cancelled' ? 'was cancelled' : `failed (${failure.error.kind})`}: {failure.error.message}</span>
          <button type="button" className={styles.linkButton} onClick={() => { void store.simulate({ rev: failure.rev, phantom: failure.phantom, engine: failure.engine, params: failure.params ?? null, ...slicePicks(failure.settings) }) }}>Retry</button>
        </div>
      )}
      {run !== null && wantedRev !== null && run.rev !== wantedRev && job === null && (
        <div className={styles.bannerInfo} data-pulseos-sim-stale="">
          <span className={styles.badge}>stale</span>
          {snap.viewerRev === null ? 'The sequence changed since this run' : 'The Sequence tab shows another revision than this run'} (r{run.rev} → r{wantedRev}).
          <button type="button" className={styles.linkButton} onClick={() => { void store.simulate({ rev: wantedRev, phantom: run.phantom, engine: run.engine, params: run.params?.set ?? null, ...slicePicks(run.settings) }) }}>Simulate r{wantedRev}</button>
        </div>
      )}
      {state !== null && planning(snap, state)
        ? <PlanView snap={snap} state={state} store={store} palette={palette} />
        : state === null || run === null
          ? <EmptyState snap={snap} store={store} running={job !== null} />
          : <Result run={run} state={state} snap={snap} store={store} actions={actions} palette={palette} />}
      {snap.toast !== null && <div className={styles.toast} role="status">{snap.toast}</div>}
    </div>
  )
}

function SetOption({ set, isDefault }: { set: ParamSetInfo; isDefault: boolean }) {
  return <option value={set.id} title={set.available ? set.description : SYNC_HINT}>{isDefault ? `${set.title} (default)` : set.title}</option>
}

/** The engine, phantom ID and listed phantom the toolbar has chosen. */
function chosenPhantom(snap: SimSnapshot, state: SimPanelState): { engineId: string; phantom: string; info: PhantomInfo | undefined } {
  const engineId = snap.pick.engine ?? state.defaults.engine
  const phantom = snap.pick.phantom ?? state.engines.find(e => e.id === engineId)?.defaultPhantom ?? state.defaults.phantom
  return { engineId, phantom, info: phantomInfo(state, engineId, phantom) }
}

/** Whether the page shows the planning view: a 3D phantom is chosen, and the user picked Plan (or there is no run yet). */
function planning(snap: SimSnapshot, state: SimPanelState): boolean {
  if (!isVolume(chosenPhantom(snap, state).info)) return false
  return (snap.mode ?? (state.runs.length === 0 && state.revisions.length > 0 ? 'plan' : 'result')) === 'plan'
}

function Toolbar({ snap, state, store, busy }: { snap: SimSnapshot; state: SimPanelState; store: SimStore; busy: boolean }) {
  const latest = state.revisions.at(-1)
  const engineId = snap.pick.engine ?? state.defaults.engine
  const phantoms = phantomChoices(state, engineId)
  const engine = state.engines.find(e => e.id === engineId)
  const phantom = snap.pick.phantom ?? engine?.defaultPhantom ?? state.defaults.phantom
  const info = phantomInfo(state, engineId, phantom)
  const params = snap.pick.params ?? defaultParams(state, phantom, engineId) ?? ''
  const choices = paramChoices(state, phantom, engine, snap.showExchangeSets, params)
  const note = exchangeNote(state, engine, params)
  const dot = engine?.status === 'ready' ? styles.ok : engine?.status === 'unavailable' ? styles.bad : engine?.status === 'starting' || engine?.status === 'setup' ? styles.chg : styles.faintDot
  return (
    <div className={styles.toolbar} role="toolbar" aria-label="Simulation toolbar">
      <label className={styles.chipBox}>
        rev
        <select className={styles.select} aria-label="Revision" value={snap.pick.rev ?? 'viewer'} disabled={latest === undefined}
          onChange={(e) => { store.setPick({ rev: e.target.value === 'viewer' ? null : Number(e.target.value) }) }}>
          <option value="viewer">{latest === undefined ? 'none' : snap.viewerRev === null ? `latest (r${latest.rev})` : `viewer (r${snap.viewerRev})`}</option>
          {state.revisions.toReversed().map(r => <option key={r.rev} value={r.rev}>r{r.rev} · {r.cause}</option>)}
        </select>
      </label>
      <label className={styles.chipBox}>
        phantom
        <select className={styles.select} aria-label="Phantom" value={phantom} onChange={(e) => { store.setPick({ phantom: e.target.value, params: null, ...NO_SLICE }) }}>
          {phantoms.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
        </select>
      </label>
      <label className={styles.chipBox}>
        params
        <select className={styles.select} aria-label="Parameter set" value={params} onChange={(e) => { store.setPick({ params: e.target.value }) }}>
          {params === '' && <option value="" disabled>choose a set</option>}
          {choices.sets.map(set => <SetOption key={set.id} set={set} isDefault={set.id === defaultParams(state, phantom, engineId)} />)}
          {choices.waterOnly.length > 0 && (
            <optgroup label={`${engineId} uses their water pool only`}>
              {choices.waterOnly.map(set => <SetOption key={set.id} set={set} isDefault={set.id === defaultParams(state, phantom, engineId)} />)}
            </optgroup>
          )}
        </select>
      </label>
      {choices.exchangeCount > 0 && (
        <button type="button" className={snap.showExchangeSets ? `${styles.plain} ${styles.on}` : styles.plain} aria-pressed={snap.showExchangeSets}
          title={`Show the parameter sets with MT or CEST pools; ${engineId} simulates their water pool only`} onClick={() => { store.toggleExchangeSets() }}>
          MT/CEST sets ({choices.exchangeCount})
        </button>
      )}
      {note !== null && <span className={styles.note}>{note}</span>}
      <label className={styles.chipBox} title={engine?.info ? `${engine.info.title} ${engine.info.engineVersion} · ${engine.info.device}${engine.info.gpu ? ` (${engine.info.gpu})` : ''} · ${engine.info.license}` : `${engineId}: ${engine?.status === 'setup' ? 'setting up (first run)' : engine?.status ?? 'unknown'} (starts on the first simulation)`}>
        <span className={`${styles.dot} ${dot}`} aria-label={`engine ${engine?.status ?? 'unknown'}`} />
        <select className={styles.select} aria-label="Engine" value={engineId} onChange={(e) => { store.setPick({ engine: e.target.value, phantom: null, params: null, ...NO_SLICE }) }}>
          {state.engines.map(e => <option key={e.id} value={e.id}>{e.id}{e.info ? ` ${e.info.device}` : ''}</option>)}
        </select>
      </label>
      {engine && engine.phantoms === null && engine.status !== 'unavailable' && (
        <button type="button" className={styles.plain} disabled={engine.status !== 'stopped'}
          title="Start the engine to choose a phantom and plan slices before simulation" onClick={() => { void store.connect(engine.id) }}>
          {engine.status === 'stopped' ? 'Load phantoms' : 'Loading phantoms…'}
        </button>
      )}
      {isVolume(info) && <SliceControls pick={snap.pick} phantom={info} store={store} />}
      <span className={styles.spacer} />
      {isVolume(info) && (
        <span className={`${styles.segmented} ${styles.modeSwitch}`} role="tablist" aria-label="Page">
          <button type="button" role="tab" aria-selected={planning(snap, state)} className={planning(snap, state) ? styles.on : ''} title="Place the slices on the phantom"
            onClick={() => { store.setMode('plan') }}>Plan</button>
          <button type="button" role="tab" aria-selected={!planning(snap, state)} className={planning(snap, state) ? '' : styles.on} disabled={state.runs.length === 0}
            title={state.runs.length === 0 ? 'No simulation yet' : 'Show the simulation result'} onClick={() => { store.setMode('result') }}>Result</button>
        </span>
      )}
      <button type="button" className={styles.primary} disabled={latest === undefined || params === ''} onClick={() => { void store.simulate() }}
        title={busy ? 'Queue another simulation' : 'Simulate the chosen revision'}>
        ▶ Simulate
      </button>
    </div>
  )
}

/** An empty number input is the engine's default. */
const number = (value: string) => (value === '' ? null : Number(value))
const mmOf = (metres: number) => Math.round(metres * 1e4) / 10

/**
 * Slice orientation, stack position, number of slices and their spacing, and the in-plane FOV of a 2D sequence on a 3D
 * phantom; empty means the engine's default. The Plan view edits the same values by dragging, plus the region's offset.
 */
function SliceControls({ pick, phantom, store }: { pick: SimSnapshot['pick']; phantom: PhantomInfo; store: SimStore }) {
  const orientation = pick.orientation ?? 'axial'
  const { normal, inPlane } = SLICE_ORIENTATIONS[orientation]
  const half = mmOf(phantom.fov[normal]) / 2
  const extents = inPlane.map(axis => mmOf(phantom.fov[axis])) as [number, number]
  const thickness = mmOf(phantom.fov[normal] / phantom.dims[normal])
  const fov = pick.fov
  const setFov = (axis: 0 | 1, value: number | null) => {
    const next: [number, number] = [fov?.[0] ?? extents[0], fov?.[1] ?? extents[1]]
    next[axis] = value ?? extents[axis]
    store.setPick({ fov: next[0] >= extents[0] && next[1] >= extents[1] ? null : next })
  }
  return (
    <>
      <label className={styles.chipBox} title="Orientation of the slices a 2D sequence is simulated on">
        slice
        <select className={styles.select} aria-label="Slice orientation" value={orientation}
          onChange={(e) => {
            const next = e.target.value as SliceOrientation
            const reach = mmOf(phantom.fov[SLICE_ORIENTATIONS[next].normal]) / 2
            // The in-plane axes change with the orientation, so the region goes back to the whole phantom.
            store.setPick({ orientation: next === 'axial' ? null : next, slice: pick.slice !== null && Math.abs(pick.slice) > reach ? null : pick.slice, fov: null, offset: null })
          }}>
          {SLICE_ORIENTATION_IDS.map(id => <option key={id} value={id}>{id}</option>)}
        </select>
      </label>
      <label className={styles.chipBox} title={`Centre of the slices from the phantom centre, ${-half} to ${half} mm; empty is the middle of the brain`}>
        at
        <input type="number" className={styles.number} aria-label="Slice position (mm)" placeholder="mid-brain" min={-half} max={half} step={1} value={pick.slice ?? ''}
          onChange={(e) => { store.setPick({ slice: number(e.target.value) }) }} />
        mm
      </label>
      <label className={styles.chipBox} title={`Number of slices, 1 to ${MAX_SLICES}; each is simulated on its own`}>
        ×
        <input type="number" className={`${styles.number} ${styles.narrow}`} aria-label="Slices" placeholder="1" min={1} max={MAX_SLICES} step={1} value={pick.slices ?? ''}
          onChange={(e) => { const n = number(e.target.value); store.setPick({ slices: n === null || n <= 1 ? null : Math.min(MAX_SLICES, Math.round(n)) }) }} />
        {(pick.slices ?? 1) > 1 && (
          <>
            spacing
            <input type="number" className={`${styles.number} ${styles.narrow}`} aria-label="Slice spacing (mm)" placeholder={String(thickness)} min={0.1} step={0.5} value={pick.spacing ?? ''}
              onChange={(e) => { store.setPick({ spacing: number(e.target.value) }) }} />
            mm
          </>
        )}
      </label>
      <label className={styles.chipBox} title={`In-plane region, up to ${extents.join(' × ')} mm; empty is the whole phantom. Drag it in the Plan view to move it.`}>
        FOV
        <input type="number" className={`${styles.number} ${styles.narrow}`} aria-label="FOV along u (mm)" placeholder={String(extents[0])} min={1} max={extents[0]} step={1} value={fov?.[0] ?? ''}
          onChange={(e) => { setFov(0, number(e.target.value)) }} />
        ×
        <input type="number" className={`${styles.number} ${styles.narrow}`} aria-label="FOV along v (mm)" placeholder={String(extents[1])} min={1} max={extents[1]} step={1} value={fov?.[1] ?? ''}
          onChange={(e) => { setFov(1, number(e.target.value)) }} />
        mm
      </label>
    </>
  )
}

const signedMm = (mm: number) => `${mm > 0 ? '+' : ''}${num(Math.round(mm * 10) / 10)}`

const centreOf = (region: Region): Point3 => [0, 1, 2].map(a => (region.min[a as 0]! + region.max[a as 0]!) / 2) as Point3

/**
 * The planning view: the phantom's scout in three linked panes, with the prescribed region drawn in each. Dragging the
 * region (or its edges) sets the slice picks the next simulation uses.
 */
function PlanView({ snap, state, store, palette }: { snap: SimSnapshot; state: SimPanelState; store: SimStore; palette: Palette }) {
  useSyncExternalStore(store.subscribe, () => store.getSnapshot().loaded, () => 0)
  const { engineId, phantom, info } = chosenPhantom(snap, state)
  const scout = store.scout(engineId, phantom)
  const volume = scout.status === 'ready' ? scout.volume : undefined
  const range = useMemo(() => (volume === undefined ? [0, 1] as [number, number] : autoWindow(volume.data)), [volume])
  const [window, setWindow] = useState<[number, number] | null>(null)
  useEffect(() => { setWindow(null) }, [volume])
  if (info === undefined) return <div className={styles.empty} />
  if (scout.status === 'loading') {
    return <div className={styles.empty} data-pulseos-sim-plan="loading"><span className={styles.spinner} /> Loading the {phantom} phantom from the {engineId} engine (it starts on first use)…</div>
  }
  if (scout.status === 'none') {
    return (
      <div className={styles.empty} data-pulseos-sim-plan="none">
        <div className={styles.emptyTitle}>No picture of this phantom to plan on</div>
        <div className={styles.muted}>{scout.error}. The slice controls above still set the slices.</div>
        <button type="button" className={styles.plain} onClick={() => { store.retryScout(engineId, phantom) }}>Retry</button>
      </div>
    )
  }
  const { centres } = scout.scout
  const prescription = prescriptionOf(snap.pick, info, centres)
  const extent = info.fov.map(m => m * 1e3) as Point3
  const bounds: Region = { min: extent.map(e => -e / 2) as Point3, max: extent.map(e => e / 2) as Point3 }
  const { region, positions, warning } = previewSlabs(prescription, scout.volume)
  const centre = centreOf(region)
  const cursor = snap.cursor ?? centre
  const { normal, inPlane: [u, v] } = SLICE_ORIENTATIONS[prescription.orientation]
  const applied = describeSlice({
    ...prescription, position: centre[normal], positions,
    fov: [region.max[u] - region.min[u], region.max[v] - region.min[v]], offset: [centre[u], centre[v]],
  })
  return (
    <OrthoView
      volume={scout.volume} palette={palette} cursor={cursor} onCursor={(c) => { store.setCursor(c) }}
      window={window ?? range} onWindow={setWindow} range={range}
      label={`Plan the slices on ${phantom}`}
      plan={{ prescription, region, positions, bounds, onChange: (next) => { store.setPick(picksOf(next, info, centres)) } }}
      info={(
        <>
          <div className={styles.planSummary} data-pulseos-sim-prescription={applied}>{applied}</div>
          {warning !== null && <div className={styles.chg} role="alert">{warning}</div>}
          <label className={styles.chipBox} title="Centre of the in-plane region from the phantom centre, along u and v; drag the box to set it">
            offset
            <input type="number" className={`${styles.number} ${styles.narrow}`} aria-label="Offset along u (mm)" step={1} value={snap.pick.offset?.[0] ?? 0}
              onChange={(e) => { store.setPick({ offset: [number(e.target.value) ?? 0, snap.pick.offset?.[1] ?? 0] }) }} />
            <input type="number" className={`${styles.number} ${styles.narrow}`} aria-label="Offset along v (mm)" step={1} value={snap.pick.offset?.[1] ?? 0}
              onChange={(e) => { store.setPick({ offset: [snap.pick.offset?.[0] ?? 0, number(e.target.value) ?? 0] }) }} />
            mm
          </label>
          <div>
            <button type="button" className={styles.plain} onClick={() => { store.setPick({ ...NO_SLICE, orientation: snap.pick.orientation }); store.setCursor(null) }}>Reset region</button>{' '}
            <button type="button" className={styles.plain} title="Put the crosshair at the centre of the slices" onClick={() => { store.setCursor(null) }}>Centre crosshair</button>
          </div>
          <div className={styles.muted}>
            The box follows the phantom voxel grid. Each slab is {num(prescription.thickness)} mm thick ({['x', 'y', 'z'][normal]} voxel). A 3D sequence ignores the slices and is simulated on the whole phantom (bmc).
          </div>
        </>
      )}
    />
  )
}

function EmptyState({ snap, store, running }: { snap: SimSnapshot; store: SimStore; running: boolean }) {
  if (snap.status === 'loading') return <div className={styles.empty}><span className={styles.spinner} /> Loading…</div>
  const state = snap.state
  if (state === null) return <div className={styles.empty} />
  if (state.revisions.length === 0) {
    return (
      <div className={styles.empty} data-pulseos-sim-empty="no-sequence">
        <div className={styles.emptyTitle}>No sequence built yet</div>
        <div className={styles.muted}>Build the sequence in chat or in the Sequence tab, then simulate it here.</div>
      </div>
    )
  }
  const latest = state.revisions.at(-1)!
  const engine = state.engines.find(e => e.id === (snap.pick.engine ?? state.defaults.engine))
  return (
    <div className={styles.empty} data-pulseos-sim-empty="no-run">
      <div className={styles.emptyTitle}>{running ? 'Simulating…' : 'No simulation yet'}</div>
      <div className={styles.muted}>Simulate the sequence on a digital phantom to see the image, k-space and ADC signal, or a CEST sequence on the bmc engine to see its Z-spectrum. Ask in chat, or:</div>
      {!running && (
        <button type="button" className={styles.primary} onClick={() => { void store.simulate() }}>
          Simulate r{targetRev(snap) ?? latest.rev} on {snap.pick.phantom ?? engine?.defaultPhantom ?? state.defaults.phantom}
        </button>
      )}
    </div>
  )
}

function Result({ run, state, snap, store, actions, palette }: { run: SimRunRecord; state: SimPanelState; snap: SimSnapshot; store: SimStore; actions: PanelActions; palette: Palette }) {
  const [referenced, setReferenced] = useState<string | null>(null)
  // The view tabs follow the kind of the shown run; a view of the other kind falls back to the first tab.
  const views = run.kind === 'spectrum' ? SPECTRUM_VIEWS : IMAGE_VIEWS
  const view = views.some(([id]) => id === snap.view) ? snap.view : views[0]![0]
  return (
    <div className={styles.result}>
      <div className={styles.toolbar} role="toolbar" aria-label="Result toolbar">
        <label className={styles.chipBox}>
          run
          <select className={styles.select} aria-label="Run" value={snap.pinnedRun ?? 'latest'} onChange={(e) => { store.pin(e.target.value === 'latest' ? null : e.target.value) }}>
            <option value="latest">latest ({runLabel(state.runs.at(-1)!, state)})</option>
            {state.runs.toReversed().map(r => <option key={r.id} value={r.id}>{runLabel(r, state)} · {r.cause}</option>)}
          </select>
        </label>
        <span className={styles.segmented} role="tablist" aria-label="View">
          {views.map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={view === id} className={view === id ? styles.on : ''} onClick={() => { store.setView(id) }}>{label}</button>
          ))}
        </span>
        {view === 'image' && (
          <span className={styles.segmented} aria-label="Image component">
            <button type="button" aria-pressed={!snap.phase} className={snap.phase ? '' : styles.on} onClick={() => { if (snap.phase) store.togglePhase() }}>|M|</button>
            <button type="button" aria-pressed={snap.phase} className={snap.phase ? styles.on : ''} onClick={() => { if (!snap.phase) store.togglePhase() }}>∠</button>
          </span>
        )}
        <span className={styles.spacer} />
        <button type="button" className={styles.plain} title="Insert a [[sim:...]] reference to this run into the composer"
          onClick={() => { setReferenced(actions.reference(run) ? run.id : null) }}>
          {referenced === run.id ? 'Referenced ✓' : 'Reference in chat'}
        </button>
      </div>
      {run.kind === 'spectrum'
        ? <SpectrumBody run={run} store={store} palette={palette} curve={view === 'asym' ? 'asym' : 'z'} />
        : <ImageBody run={run} snap={snap} store={store} palette={palette} view={view} phase={snap.phase} />}
      <div className={styles.footer}>
        <span title={run.params === undefined ? undefined : `${Object.entries(run.params.entries).map(([tissue, entry]) => `${tissue}: ${entry}`).join('\n')}`}>
          {run.params === undefined ? 'parameters not recorded' : `params ${run.params.set}${run.params.inline ? ' (inline)' : ''}`}
        </span>
        <span>{run.engine} {run.engineVersion} · {run.device}</span>
        {run.slice !== undefined && <span data-pulseos-sim-slice="">{describeSlice(run.slice)}</span>}
        <span>{run.cached ? 'from cache' : timingText(run.timing)}</span>
        {run.kind === 'spectrum'
          ? <span>{run.spectrum.points} offsets · {num(run.spectrum.offsetRange[0])} to {num(run.spectrum.offsetRange[1])} ppm · {num(run.spectrum.b0)} T</span>
          : <span>{run.grid.nx}×{run.grid.ny} · acquisition FOV {num(run.grid.fov[0] * 1e3)} × {num(run.grid.fov[1] * 1e3)} mm · {run.stats.repetitions} TRs</span>}
        {run.params?.ignoredPools !== undefined && (
          <span title={`${run.engine} simulates the water pool only. Use the bmc engine for exchange effects.`}>{poolsText(run.params.ignoredPools)} ignored (water pool only)</span>
        )}
        {run.warnings.map(w => <span key={w} className={styles.chg}>⚠ {w}</span>)}
      </div>
    </div>
  )
}

/** Index of the slice of a stacked result nearest the crosshair (0 for a one-slice result). */
function stackIndex(run: ImageRunRecord, cursor: Point3 | null): number {
  const positions = run.slice?.positions
  if (positions === undefined || positions.length < 2 || run.slice === undefined) return 0
  const at = stackCursor({ slice: run.slice, grid: run.grid }, cursor)
  return nearestPlane(positions, at[SLICE_ORIENTATIONS[run.slice.orientation].normal])
}

function ImageBody({ run, snap, store, palette, view, phase }: { run: ImageRunRecord; snap: SimSnapshot; store: SimStore; palette: Palette; view: SimView; phase: boolean }) {
  const tissues = Object.entries(run.stats.tissueMeans).toSorted(([, a], [, b]) => b - a)
  const top = tissues[0]?.[1] ?? 1
  const count = run.grid.slices ?? 1
  const index = stackIndex(run, snap.cursor)
  return (
    <>
      {count > 1 && run.slice?.positions !== undefined && (
        <div className={styles.mapControls}>
          <label className={styles.chipBox}>
            slice
            <input type="range" aria-label="Slice" min={0} max={count - 1} value={index}
              onChange={(e) => {
                const next = stackCursor({ slice: run.slice!, grid: run.grid }, snap.cursor)
                next[SLICE_ORIENTATIONS[run.slice!.orientation].normal] = run.slice!.positions![Number(e.target.value)]!
                store.setCursor(next)
              }} />
            <span className={styles.mono}>{index + 1}/{count} · {signedMm(run.slice.positions[index]!)} mm</span>
          </label>
        </div>
      )}
      {view === 'signal'
        ? <SignalView run={run} store={store} palette={palette} slice={index} />
        : count > 1 && view === 'image'
          ? <StackView run={run} snap={snap} store={store} palette={palette} phase={phase} />
          : <ImageView run={run} store={store} palette={palette} mode={view === 'kspace' ? 'log' : phase ? 'phase' : 'magnitude'} slice={index} />}
      {tissues.length > 0 && (
        <table className={styles.tissues} aria-label="Mean signal per tissue">
          <tbody>
            {tissues.map(([name, value]) => (
              <tr key={name}>
                <th scope="row">{name}</th>
                <td className={styles.mono}>{num(value)}</td>
                <td className={styles.barCell}><span className={styles.tissueBar} style={{ width: `${Math.round(100 * value / top)}%` }} /></td>
                <td className={`${styles.mono} ${styles.muted}`}>{(value / top).toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  )
}

const asPercent = (value: number) => `${num(value * 100)}%`

/** The voxel under the pointer on a CEST map: its indices, its own spectrum and a label. */
interface HoveredVoxel { at: [number, number, number]; spectrum: Spectrum | undefined; label: string }

function SpectrumBody({ run, store, palette, curve }: { run: SpectrumRunRecord; store: SimStore; palette: Palette; curve: SpectrumCurve }) {
  const { min, markers } = run.spectrum
  const [voxel, setVoxel] = useState<HoveredVoxel | null>(null)
  useEffect(() => { setVoxel(null) }, [run.resultKey])
  return (
    <>
      {run.spectrum.tissues === undefined
        ? <SpectrumView run={run} store={store} palette={palette} curve={curve} voxel={null} />
        : (
            <div className={styles.split}>
              <CestMapView run={run} store={store} palette={palette} curve={curve} onVoxel={setVoxel} />
              <SpectrumView run={run} store={store} palette={palette} curve={curve} voxel={voxel} />
            </div>
          )}
      <table className={styles.tissues} aria-label="Z-spectrum points">
        <tbody>
          <tr>
            <th scope="row">minimum</th>
            <td className={styles.mono}>{num(min.ppm)} ppm</td>
            <td className={styles.mono}>Z {num(min.z)}</td>
            <td />
          </tr>
          {markers.map(m => (
            <tr key={m.name}>
              <th scope="row">{m.name}</th>
              <td className={styles.mono}>{num(m.ppm)} ppm</td>
              <td className={styles.mono}>Z {num(m.z)}</td>
              <td className={`${styles.mono} ${styles.muted}`}>{m.mtrAsym === null ? '' : `MTRasym ${asPercent(m.mtrAsym)}`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  )
}

const PLOT = { left: 44, right: 16, top: 10, bottom: 30 }

const nearestOffset = (spectrum: Spectrum, ppm: number) => [...spectrum.offsets.keys()].reduce((best, i) => (Math.abs(spectrum.offsets[i]! - ppm) < Math.abs(spectrum.offsets[best]! - ppm) ? i : best), 0)

/**
 * One slice of a 3D phantom (a result of one slice has no slice slider), coloured by each voxel's Z (or MTRasym) at one offset. Hovering a
 * voxel hands its own spectrum (its tissues' spectra mixed by their weights in it) to the plot.
 */
function CestMapView({ run, store, palette, curve, onVoxel }: { run: SpectrumRunRecord; store: SimStore; palette: Palette; curve: SpectrumCurve; onVoxel: (voxel: HoveredVoxel | null) => void }) {
  useSyncExternalStore(store.subscribe, () => store.getSnapshot().loaded, () => 0)
  const array = store.loadedPart(run.resultKey, 'spectrum')
  const tissuePart = store.loadedPart(run.resultKey, 'tissues')
  const mapsPart = store.loadedPart(run.resultKey, 'maps')
  const parts: TissueSpectra | undefined = useMemo(() => (tissuePart !== undefined && mapsPart !== undefined ? { tissues: tissuePart, maps: mapsPart } : undefined), [tissuePart, mapsPart])
  const spectrum = useMemo(() => (array === undefined ? undefined : spectrumOf(array)), [array])
  const names = run.spectrum.tissues ?? []
  const meanOf = run.spectrum.meanOf
  const [box, size] = useSize<HTMLDivElement>()
  const canvas = useRef<HTMLCanvasElement>(null)
  const [pickedSlice, setSlice] = useState<number | null>(null)
  const [pickedOffset, setOffset] = useState<number | null>(null)
  const dims = parts === undefined ? undefined : mapDims(parts)
  const defaultSlice = useMemo(() => (parts === undefined ? 0 : busiestSlice(parts, (meanOf ?? []).map(n => names.indexOf(n)).filter(i => i >= 0))), [parts, meanOf, names])
  const slice = Math.min(pickedSlice ?? defaultSlice, (dims?.[2] ?? 1) - 1)
  const offset = pickedOffset ?? (spectrum === undefined ? 0 : nearestOffset(spectrum, 3.5))
  const map = useMemo(() => (parts === undefined || spectrum === undefined ? undefined : cestMap(spectrum, parts, slice, offset, curve)), [parts, spectrum, slice, offset, curve])
  // A slice is drawn at its physical aspect (coronal 216 x 180 mm is not square); a whole volume is axial, with square voxels.
  const aspect = run.slice !== undefined ? run.slice.fov[0] / run.slice.fov[1] : dims === undefined ? 1 : dims[0] / dims[1]
  const { width, height } = fitAspect({ width: size.width - 8, height: size.height - 8 }, aspect)
  const oneSlice = dims?.[2] === 1
  useEffect(() => {
    const element = canvas.current
    if (element === null || width === 0 || height === 0) return
    const g = prepareCanvas(element, width, height)
    if (g === null) return
    g.fillStyle = palette.bg
    g.fillRect(0, 0, width, height)
    if (map === undefined) return
    const [low, high] = map.range
    const rgba = new Uint8ClampedArray(map.nx * map.ny * 4)
    for (let y = 0; y < map.ny; y++) {
      for (let x = 0; x < map.nx; x++) {
        const value = map.values[y * map.nx + x]!
        if (Number.isNaN(value)) continue
        // Anterior (high y) at the top.
        const i = ((map.ny - 1 - y) * map.nx + x) * 4
        const level = high > low ? Math.round((value - low) / (high - low) * 255) : 128
        rgba[i] = level
        rgba[i + 1] = level
        rgba[i + 2] = level
        rgba[i + 3] = 255
      }
    }
    const bitmap = document.createElement('canvas')
    bitmap.width = map.nx
    bitmap.height = map.ny
    bitmap.getContext('2d')!.putImageData(new ImageData(rgba, map.nx, map.ny), 0, 0)
    g.imageSmoothingEnabled = false
    g.drawImage(bitmap, 0, 0, width, height)
  }, [map, width, height, palette])
  const what = curve === 'z' ? 'Z' : 'MTRasym'
  const ppm = spectrum?.offsets[offset]
  const sorted = spectrum === undefined ? [] : [...spectrum.offsets.keys()].toSorted((a, b) => spectrum.offsets[b]! - spectrum.offsets[a]!)
  return (
    <div className={styles.mapColumn}>
      <div className={styles.mapControls}>
        <label className={styles.chipBox}>
          offset
          <select className={styles.select} aria-label="Map offset" value={offset} onChange={(e) => { setOffset(Number(e.target.value)) }}>
            {sorted.map(i => <option key={i} value={i}>{num(spectrum!.offsets[i]!)} ppm</option>)}
          </select>
        </label>
        {!oneSlice && (
          <label className={styles.chipBox}>
            slice
            <input type="range" aria-label="Slice" min={0} max={Math.max(0, (dims?.[2] ?? 1) - 1)} value={slice} disabled={dims === undefined}
              onChange={(e) => { setSlice(Number(e.target.value)) }} />
            <span className={styles.mono}>{slice + 1}/{dims?.[2] ?? 1}{run.slice?.positions?.[slice] === undefined ? '' : ` · ${signedMm(run.slice.positions[slice]!)} mm`}</span>
          </label>
        )}
        {map !== undefined && <span className={`${styles.mono} ${styles.muted}`}>{what} {curve === 'z' ? num(map.range[0]) : asPercent(map.range[0])} – {curve === 'z' ? num(map.range[1]) : asPercent(map.range[1])}</span>}
      </div>
      <div className={styles.canvasBox} ref={box}>
        <canvas
          ref={canvas} role="img" aria-label={`Simulated ${what} map at ${ppm === undefined ? '?' : num(ppm)} ppm, ${oneSlice && run.slice !== undefined ? `${run.slice.orientation} slice` : `slice ${slice + 1}`}, r${run.rev}, ${run.phantom}`}
          data-loaded={map === undefined ? 'false' : 'true'}
          onMouseMove={(e) => {
            if (map === undefined || parts === undefined || spectrum === undefined || width === 0 || height === 0) return
            const rect = e.currentTarget.getBoundingClientRect()
            const voxel = voxelAtPoint(map, { x: e.clientX - rect.left, y: e.clientY - rect.top }, { width, height })
            if (voxel === undefined) return
            const [x, y] = voxel
            const at: [number, number, number] = [x, y, slice]
            const weights = voxelWeights(parts, at)
            const total = weights.reduce((a, b) => a + b, 0)
            const mix = weights.map((w, t) => [names[t] ?? `t${t}`, w / (total || 1)] as const).filter(([, w]) => w >= 0.05).toSorted((a, b) => b[1] - a[1])
            onVoxel({ at, spectrum: voxelSpectrum(spectrum, parts, at), label: `voxel ${x},${y},${slice}${mix.length === 0 ? ' · background' : ` · ${mix.map(([n, w]) => `${n} ${Math.round(w * 100)}%`).join(' ')}`}` })
          }}
          onMouseLeave={() => { onVoxel(null) }}
        />
        {map === undefined && <span className={styles.overlay}><span className={styles.spinner} /></span>}
      </div>
    </div>
  )
}

function SpectrumView({ run, store, palette, curve, voxel }: { run: SpectrumRunRecord; store: SimStore; palette: Palette; curve: SpectrumCurve; voxel: HoveredVoxel | null }) {
  useSyncExternalStore(store.subscribe, () => store.getSnapshot().loaded, () => 0)
  const array = store.loadedPart(run.resultKey, 'spectrum')
  const [box, size] = useSize<HTMLDivElement>()
  const canvas = useRef<HTMLCanvasElement>(null)
  const [hover, setHover] = useState<number | null>(null)
  const width = Math.max(0, Math.floor(size.width))
  const height = Math.max(0, Math.floor(size.height))
  const plot = { width: Math.max(1, width - PLOT.left - PLOT.right), height: Math.max(1, height - PLOT.top - PLOT.bottom) }
  const mean = array === undefined ? undefined : spectrumOf(array)
  // Over a voxel of the map, the plot shows that voxel's spectrum, with the reported mean behind it.
  const spectrum = voxel?.spectrum ?? mean
  const trace = spectrum === undefined ? undefined : spectrumTrace(spectrum, curve, plot)
  const meanTrace = voxel?.spectrum === undefined || mean === undefined ? undefined : spectrumTrace(mean, curve, plot)
  const markers = run.spectrum.markers
  useEffect(() => {
    const element = canvas.current
    if (element === null || width === 0 || height === 0) return
    const g = prepareCanvas(element, width, height)
    if (g === null) return
    g.fillStyle = palette.bg
    g.fillRect(0, 0, width, height)
    if (trace === undefined || trace.points.length === 0) return
    const [lowPpm, highPpm] = trace.ppm
    const [low, high] = trace.value
    const xOf = (ppm: number) => PLOT.left + (highPpm === lowPpm ? plot.width / 2 : (highPpm - ppm) / (highPpm - lowPpm) * plot.width)
    const yOf = (value: number) => PLOT.top + plot.height - (value - low) / (high - low) * plot.height
    g.font = '11px ui-monospace, monospace'
    g.lineWidth = 1
    // Horizontal grid with value labels; the zero line of MTRasym is drawn stronger.
    for (let i = 0; i <= 4; i++) {
      const value = low + (high - low) * i / 4
      g.strokeStyle = palette.line
      g.beginPath()
      g.moveTo(PLOT.left, yOf(value))
      g.lineTo(PLOT.left + plot.width, yOf(value))
      g.stroke()
      g.fillStyle = palette.muted
      g.textAlign = 'right'
      g.fillText(curve === 'z' ? num(value) : asPercent(value), PLOT.left - 6, yOf(value) + 4)
    }
    if (curve === 'asym') {
      g.strokeStyle = palette.muted
      g.beginPath()
      g.moveTo(PLOT.left, yOf(0))
      g.lineTo(PLOT.left + plot.width, yOf(0))
      g.stroke()
    }
    // Offset ticks at whole ppm (thinned to fit), highest offset on the left.
    const step = Math.max(1, Math.ceil((highPpm - lowPpm) / Math.max(1, Math.floor(plot.width / 48))))
    g.textAlign = 'center'
    g.fillStyle = palette.muted
    for (let ppm = Math.ceil(lowPpm / step) * step; ppm <= highPpm; ppm += step) g.fillText(String(ppm), xOf(ppm), PLOT.top + plot.height + 14)
    g.fillText('offset [ppm]', PLOT.left + plot.width / 2, height - 3)
    // Named points.
    g.setLineDash([3, 3])
    for (const marker of markers) {
      if (marker.ppm < lowPpm || marker.ppm > highPpm) continue
      g.strokeStyle = palette.centre
      g.beginPath()
      g.moveTo(xOf(marker.ppm), PLOT.top)
      g.lineTo(xOf(marker.ppm), PLOT.top + plot.height)
      g.stroke()
      g.fillStyle = palette.centre
      g.fillText(marker.name, Math.min(Math.max(xOf(marker.ppm), PLOT.left + 14), PLOT.left + plot.width - 14), PLOT.top + 10)
    }
    g.setLineDash([])
    if (meanTrace !== undefined && meanTrace.points.length > 0) {
      // The mean, on the voxel's axes (its own range may differ slightly).
      g.strokeStyle = palette.muted
      g.lineWidth = 1
      g.setLineDash([4, 3])
      g.beginPath()
      meanTrace.points.forEach((p, i) => {
        const x = xOf(p.ppm)
        const y = Math.min(Math.max(yOf(p.value), PLOT.top), PLOT.top + plot.height)
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y)
      })
      g.stroke()
      g.setLineDash([])
    }
    g.strokeStyle = palette.accent
    g.fillStyle = palette.accent
    g.lineWidth = 1.5
    g.beginPath()
    trace.points.forEach((p, i) => { if (i === 0) g.moveTo(PLOT.left + p.x, PLOT.top + p.y); else g.lineTo(PLOT.left + p.x, PLOT.top + p.y) })
    g.stroke()
    for (const p of trace.points) {
      g.beginPath()
      g.arc(PLOT.left + p.x, PLOT.top + p.y, p.index === hover ? 4 : 2, 0, 2 * Math.PI)
      g.fill()
    }
  }, [trace, meanTrace, width, height, plot.width, plot.height, palette, hover, curve, markers])
  const hovered = hover === null || trace === undefined ? undefined : trace.points.find(p => p.index === hover)
  const what = curve === 'z' ? 'Z-spectrum' : 'MTRasym'
  return (
    <div className={styles.canvasBox} ref={box}>
      <canvas
        ref={canvas} role="img" aria-label={`Simulated ${what}, r${run.rev}, ${run.phantom}${voxel === null ? '' : `, ${voxel.label}`}`} data-loaded={array === undefined ? 'false' : 'true'}
        onMouseMove={(e) => {
          if (trace === undefined || trace.points.length === 0) return
          const x = e.clientX - e.currentTarget.getBoundingClientRect().left - PLOT.left
          setHover(trace.points.reduce((best, p) => (Math.abs(p.x - x) < Math.abs(best.x - x) ? p : best)).index)
        }}
        onMouseLeave={() => { setHover(null) }}
      />
      {hovered !== undefined && spectrum !== undefined && (
        <div className={styles.tooltip} style={{ left: Math.min(PLOT.left + hovered.x + 12, Math.max(0, width - 200)), top: 10 }} data-pulseos-sim-offset={num(hovered.ppm)}>
          <div className={styles.mono}>{num(hovered.ppm)} ppm</div>
          <div className={styles.muted}>
            Z {num(spectrum.z[hovered.index]!)}{Number.isNaN(spectrum.asym[hovered.index]!) ? '' : ` · MTRasym ${asPercent(spectrum.asym[hovered.index]!)}`}
          </div>
        </div>
      )}
      {voxel !== null && (
        <div className={`${styles.voxelLabel} ${styles.mono}`} data-pulseos-sim-voxel={voxel.at.join(',')}>
          {voxel.label}{voxel.spectrum === undefined ? ' · no signal' : ''} <span className={styles.muted}>(dashed: {run.spectrum.meanOf?.join('+') ?? 'mean'} mean)</span>
        </div>
      )}
      {array === undefined && <span className={styles.overlay}><span className={styles.spinner} /></span>}
    </div>
  )
}

function ImageView({ run, store, palette, mode, slice = 0 }: { run: ImageRunRecord; store: SimStore; palette: Palette; mode: PixelMode; slice?: number }) {
  useSyncExternalStore(store.subscribe, () => store.getSnapshot().loaded, () => 0)
  const part = mode === 'log' ? 'kspace' : 'image'
  const stored = store.loadedPart(run.resultKey, part)
  const array = useMemo(() => (stored === undefined ? undefined : sliceOf(stored, slice)), [stored, slice])
  const [box, size] = useSize<HTMLDivElement>()
  const canvas = useRef<HTMLCanvasElement>(null)
  const aspect = part === 'image' ? run.grid.fov[0] / run.grid.fov[1] : run.grid.nx / run.grid.ny
  const { width, height } = fitAspect({ width: size.width - 8, height: size.height - 8 }, aspect)
  const [window, setWindow] = useState<[number, number]>([0, 1])
  const drag = useRef<{ x: number; y: number; start: [number, number] } | null>(null)
  useEffect(() => { setWindow([0, 1]) }, [run.resultKey, mode])
  useEffect(() => {
    const element = canvas.current
    if (element === null || width === 0 || height === 0) return
    const g = prepareCanvas(element, width, height)
    if (g === null) return
    g.fillStyle = palette.bg
    g.fillRect(0, 0, width, height)
    if (array === undefined) return
    const bitmap = document.createElement('canvas')
    bitmap.width = array.cols
    bitmap.height = array.rows
    bitmap.getContext('2d')!.putImageData(new ImageData(pixels(array, mode, window) as Uint8ClampedArray<ArrayBuffer>, array.cols, array.rows), 0, 0)
    g.imageSmoothingEnabled = false
    g.drawImage(bitmap, 0, 0, width, height)
  }, [array, width, height, mode, palette, window])
  const what = part === 'kspace' ? 'k-space (log magnitude)' : mode === 'phase' ? 'image phase' : 'image magnitude'
  return (
    <div className={styles.canvasBox} ref={box}>
      <canvas ref={canvas} role="img" aria-label={`Simulated ${what}, r${run.rev}, ${run.phantom}`} data-loaded={array === undefined ? 'false' : 'true'}
        title="Right-drag for window/level"
        onContextMenu={e => { e.preventDefault() }}
        onPointerDown={e => {
          if (e.button !== 2) return
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { x: e.clientX, y: e.clientY, start: window }
        }}
        onPointerMove={e => {
          const d = drag.current
          if (d) setWindow(dragWindow(d.start, [0, 1], e.clientX - d.x, e.clientY - d.y))
        }}
        onLostPointerCapture={() => { drag.current = null }}
      />
      {(window[0] !== 0 || window[1] !== 1) && (
        <button type="button" className={styles.resetWindow} onClick={() => { setWindow([0, 1]) }}>Reset window</button>
      )}
      {array === undefined && <span className={styles.overlay}><span className={styles.spinner} /></span>}
    </div>
  )
}

/** A result of several slices in the three linked panes, placed where the engine cut the slices. */
function StackView({ run, snap, store, palette, phase }: { run: ImageRunRecord; snap: SimSnapshot; store: SimStore; palette: Palette; phase: boolean }) {
  useSyncExternalStore(store.subscribe, () => store.getSnapshot().loaded, () => 0)
  const stored = store.loadedPart(run.resultKey, 'image')
  const count = run.grid.slices ?? 1
  const volume: Volume | undefined = useMemo(() => (stored === undefined || run.slice === undefined
    ? undefined
    : stackVolume(complexValues(stored.data, phase), count, { slice: run.slice, grid: run.grid })), [stored, phase, count, run.slice, run.grid])
  const range = useMemo((): [number, number] => (phase ? [-Math.PI, Math.PI] : volume === undefined ? [0, 1] : [0, autoWindow(volume.data)[1]]), [volume, phase])
  const [window, setWindow] = useState<[number, number] | null>(null)
  useEffect(() => { setWindow(null) }, [run.resultKey, phase])
  if (volume === undefined) return <div className={styles.canvasBox}><span className={styles.overlay}><span className={styles.spinner} /></span></div>
  const cursor = stackCursor({ slice: run.slice!, grid: run.grid }, snap.cursor)
  const { normal } = SLICE_ORIENTATIONS[run.slice!.orientation]
  return (
    <OrthoView
      volume={volume} palette={palette} cursor={cursor} onCursor={(c) => { store.setCursor(c) }}
      window={window ?? range} onWindow={setWindow} range={range}
      label={`Simulated image ${phase ? 'phase' : 'magnitude'}, ${count} slices, r${run.rev}, ${run.phantom}`}
      valueText={phase ? (v) => `${num(v)} rad` : num}
      info={(
        <div className={`${styles.mono} ${styles.muted}`}>
          slice {voxelIndex(volume, normal, cursor[normal]) + 1}/{count} of {run.slice!.orientation} · image {run.grid.nx}×{run.grid.ny} · acquisition FOV {num(run.grid.fov[0] * 1e3)} × {num(run.grid.fov[1] * 1e3)} mm
        </div>
      )}
    />
  )
}

function SignalView({ run, store, palette, slice = 0 }: { run: ImageRunRecord; store: SimStore; palette: Palette; slice?: number }) {
  useSyncExternalStore(store.subscribe, () => store.getSnapshot().loaded, () => 0)
  const stored = store.loadedPart(run.resultKey, 'signal')
  const signal = useMemo(() => (stored === undefined ? undefined : sliceOf(stored, slice)), [stored, slice])
  const ids = store.adcIds(run.rev)
  const [box, size] = useSize<HTMLDivElement>()
  const canvas = useRef<HTMLCanvasElement>(null)
  const [hover, setHover] = useState<{ line: number; x: number } | null>(null)
  const width = Math.max(0, Math.floor(size.width))
  const height = Math.max(0, Math.floor(size.height))
  useEffect(() => {
    const element = canvas.current
    if (element === null || width === 0 || height === 0) return
    const g = prepareCanvas(element, width, height)
    if (g === null) return
    g.fillStyle = palette.bg
    g.fillRect(0, 0, width, height)
    if (signal === undefined) return
    const { columns, peak } = signalEnvelope(signal, width)
    const top = 8
    const plot = height - top - 18
    const lineWidth = width / signal.rows
    // Centre line of k-space, and the hovered line.
    g.fillStyle = palette.centre
    g.globalAlpha = 0.18
    g.fillRect(run.stats.centreLine * lineWidth, top, Math.max(1, lineWidth), plot)
    if (hover !== null) {
      g.fillStyle = palette.accent
      g.fillRect(hover.line * lineWidth, top, Math.max(1, lineWidth), plot)
    }
    g.globalAlpha = 1
    g.strokeStyle = palette.trace
    g.beginPath()
    for (let x = 0; x < columns.length; x++) {
      const y = top + plot - (peak === 0 ? 0 : plot * columns[x]! / peak)
      if (x === 0) g.moveTo(x * width / columns.length, y)
      else g.lineTo(x * width / columns.length, y)
    }
    g.stroke()
    g.fillStyle = palette.muted
    g.font = '11px ui-monospace, monospace'
    g.fillText(`|signal| per ADC, ${signal.rows} lines × ${signal.cols} samples; peak ${num(peak)}`, 4, height - 4)
  }, [signal, width, height, palette, hover, run.stats.centreLine])
  const line = hover?.line ?? null
  return (
    <div className={styles.canvasBox} ref={box}>
      <canvas
        ref={canvas} role="img" aria-label={`Simulated ADC signal, r${run.rev}, ${run.phantom}`} data-loaded={signal === undefined ? 'false' : 'true'}
        onMouseMove={(e) => {
          if (signal === undefined) return
          const rect = e.currentTarget.getBoundingClientRect()
          const at = Math.min(signal.rows - 1, Math.max(0, Math.floor((e.clientX - rect.left) / rect.width * signal.rows)))
          setHover({ line: at, x: e.clientX - rect.left })
        }}
        onMouseLeave={() => { setHover(null) }}
      />
      {signal !== undefined && line !== null && (
        <div className={styles.tooltip} style={{ left: Math.min(hover!.x + 12, Math.max(0, width - 270)), top: 10 }} data-pulseos-sim-adc={ids?.[line] ?? `adc ${line}`}>
          <div className={styles.mono}>{ids?.[line] ?? `ADC ${line}`}</div>
          <div className={styles.muted}>ADC {line} of {signal.rows}{line === run.stats.centreLine ? ' · k-space centre' : ''} · peak {num(linePeak(signal as PartArray, line))}</div>
        </div>
      )}
      {signal === undefined && <span className={styles.overlay}><span className={styles.spinner} /></span>}
    </div>
  )
}
