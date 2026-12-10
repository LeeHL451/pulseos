/** The Simulation page body. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ImageRunRecord, SimRunRecord, SpectrumRunRecord } from '@pulseos/sim-protocol'
import type { SimPanelState } from '../routes.ts'
import { busiestSlice, cestMap, DARK, LIGHT, linePeak, mapDims, num, pixels, signalEnvelope, spectrumOf, spectrumTrace, voxelSpectrum, voxelWeights, type Palette, type PixelMode, type Spectrum, type SpectrumCurve, type TissueSpectra } from './draw.ts'
import { defaultParams, paramChoices, phantomChoices, shownRun, targetRev, type PartArray, type SimSnapshot, type SimStore, type SimView } from './store.ts'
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

const SYNC_HINT = 'Not downloaded yet. Run `pnpm run sim-library:sync`, then reload.'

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
        <div className={styles.progress} role="status" aria-label="Simulation progress">
          <span className={styles.spinner} aria-hidden="true" />
          <span>
            {job.state === 'queued' ? 'Queued' : engine?.status === 'starting' && job.progress === null ? `Starting ${job.engine}` : 'Simulating'} r{job.rev} · {job.phantom}
            {job.progress !== null && job.progress.total !== null ? ` · ${job.progress.message ?? `${job.progress.done}/${job.progress.total}`}` : ''}
            {state!.jobs.length > 1 ? ` (+${state!.jobs.length - 1} queued)` : ''}
          </span>
          <span className={styles.bar}><span style={{ width: `${job.progress?.total ? Math.round(100 * job.progress.done / job.progress.total) : 0}%` }} /></span>
          <button type="button" className={styles.plain} onClick={() => { void store.cancel() }}>Cancel</button>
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
          <button type="button" className={styles.linkButton} onClick={() => { void store.simulate({ rev: failure.rev, phantom: failure.phantom, engine: failure.engine, params: failure.params ?? null }) }}>Retry</button>
        </div>
      )}
      {run !== null && wantedRev !== null && run.rev !== wantedRev && job === null && (
        <div className={styles.bannerInfo} data-pulseos-sim-stale="">
          <span className={styles.badge}>stale</span>
          {snap.viewerRev === null ? 'The sequence changed since this run' : 'The Sequence tab shows another revision than this run'} (r{run.rev} → r{wantedRev}).
          <button type="button" className={styles.linkButton} onClick={() => { void store.simulate({ rev: wantedRev, phantom: run.phantom, engine: run.engine, params: run.params?.set ?? null }) }}>Simulate r{wantedRev}</button>
        </div>
      )}
      {state === null || run === null
        ? <EmptyState snap={snap} store={store} running={job !== null} />
        : <Result run={run} state={state} snap={snap} store={store} actions={actions} palette={palette} />}
      {snap.toast !== null && <div className={styles.toast} role="status">{snap.toast}</div>}
    </div>
  )
}

function Toolbar({ snap, state, store, busy }: { snap: SimSnapshot; state: SimPanelState; store: SimStore; busy: boolean }) {
  const latest = state.revisions.at(-1)
  const engineId = snap.pick.engine ?? state.defaults.engine
  const phantoms = phantomChoices(state, engineId)
  const engine = state.engines.find(e => e.id === engineId)
  const phantom = snap.pick.phantom ?? engine?.defaultPhantom ?? state.defaults.phantom
  const sets = paramChoices(state, phantom)
  const params = snap.pick.params ?? defaultParams(state, phantom, engineId) ?? ''
  const dot = engine?.status === 'ready' ? styles.ok : engine?.status === 'unavailable' ? styles.bad : engine?.status === 'starting' ? styles.chg : styles.faintDot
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
        <select className={styles.select} aria-label="Phantom" value={phantom} onChange={(e) => { store.setPick({ phantom: e.target.value, params: null }) }}>
          {phantoms.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
        </select>
      </label>
      <label className={styles.chipBox}>
        params
        <select className={styles.select} aria-label="Parameter set" value={params} onChange={(e) => { store.setPick({ params: e.target.value }) }}>
          {params === '' && <option value="" disabled>choose a set</option>}
          {sets.map(set => (
            <option key={set.id} value={set.id} disabled={!set.available} title={set.available ? set.description : SYNC_HINT}>
              {set.id === defaultParams(state, phantom, engineId) ? `${set.title} (default)` : set.title}
            </option>
          ))}
        </select>
      </label>
      <label className={styles.chipBox} title={engine?.info ? `${engine.info.title} ${engine.info.engineVersion} · ${engine.info.device}${engine.info.gpu ? ` (${engine.info.gpu})` : ''} · ${engine.info.license}` : `${engineId}: ${engine?.status ?? 'unknown'} (starts on the first simulation)`}>
        <span className={`${styles.dot} ${dot}`} aria-label={`engine ${engine?.status ?? 'unknown'}`} />
        <select className={styles.select} aria-label="Engine" value={engineId} onChange={(e) => { store.setPick({ engine: e.target.value, phantom: null, params: null }) }}>
          {state.engines.map(e => <option key={e.id} value={e.id}>{e.id}{e.info ? ` ${e.info.device}` : ''}</option>)}
        </select>
      </label>
      <span className={styles.spacer} />
      <button type="button" className={styles.primary} disabled={latest === undefined || params === ''} onClick={() => { void store.simulate() }}
        title={busy ? 'Queue another simulation' : 'Simulate the chosen revision'}>
        ▶ Simulate
      </button>
    </div>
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
        : <ImageBody run={run} store={store} palette={palette} view={view} phase={snap.phase} />}
      <div className={styles.footer}>
        <span title={run.params === undefined ? undefined : `${Object.entries(run.params.entries).map(([tissue, entry]) => `${tissue}: ${entry}`).join('\n')}`}>
          {run.params === undefined ? 'parameters not recorded' : `params ${run.params.set}${run.params.inline ? ' (inline)' : ''}`}
        </span>
        <span>{run.engine} {run.engineVersion} · {run.device}</span>
        <span>{run.cached ? 'from cache' : timingText(run.timing)}</span>
        {run.kind === 'spectrum'
          ? <span>{run.spectrum.points} offsets · {num(run.spectrum.offsetRange[0])} to {num(run.spectrum.offsetRange[1])} ppm · {num(run.spectrum.b0)} T</span>
          : <span>{run.grid.nx}×{run.grid.ny} · FOV {num(run.grid.fov[0] * 1e3)} mm · {run.stats.repetitions} TRs</span>}
        {run.warnings.map(w => <span key={w} className={styles.chg}>⚠ {w}</span>)}
      </div>
    </div>
  )
}

function ImageBody({ run, store, palette, view, phase }: { run: ImageRunRecord; store: SimStore; palette: Palette; view: SimView; phase: boolean }) {
  const tissues = Object.entries(run.stats.tissueMeans).toSorted(([, a], [, b]) => b - a)
  const top = tissues[0]?.[1] ?? 1
  return (
    <>
      {view === 'signal'
        ? <SignalView run={run} store={store} palette={palette} />
        : <ImageView run={run} store={store} palette={palette} mode={view === 'kspace' ? 'log' : phase ? 'phase' : 'magnitude'} />}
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
 * One axial slice of a 3D phantom, coloured by each voxel's Z (or MTRasym) at one offset. Hovering a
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
  const side = Math.max(0, Math.floor(Math.min(size.width, size.height) - 8))
  useEffect(() => {
    const element = canvas.current
    if (element === null || side === 0) return
    const g = prepareCanvas(element, side, side)
    if (g === null) return
    g.fillStyle = palette.bg
    g.fillRect(0, 0, side, side)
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
    g.drawImage(bitmap, 0, 0, side, side)
  }, [map, side, palette])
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
        <label className={styles.chipBox}>
          slice
          <input type="range" aria-label="Slice" min={0} max={Math.max(0, (dims?.[2] ?? 1) - 1)} value={slice} disabled={dims === undefined}
            onChange={(e) => { setSlice(Number(e.target.value)) }} />
          <span className={styles.mono}>{slice + 1}/{dims?.[2] ?? 1}</span>
        </label>
        {map !== undefined && <span className={`${styles.mono} ${styles.muted}`}>{what} {curve === 'z' ? num(map.range[0]) : asPercent(map.range[0])} – {curve === 'z' ? num(map.range[1]) : asPercent(map.range[1])}</span>}
      </div>
      <div className={styles.canvasBox} ref={box}>
        <canvas
          ref={canvas} role="img" aria-label={`Simulated ${what} map at ${ppm === undefined ? '?' : num(ppm)} ppm, slice ${slice + 1}, r${run.rev}, ${run.phantom}`}
          data-loaded={map === undefined ? 'false' : 'true'}
          onMouseMove={(e) => {
            if (map === undefined || parts === undefined || spectrum === undefined || side === 0) return
            const rect = e.currentTarget.getBoundingClientRect()
            const x = Math.floor((e.clientX - rect.left) / side * map.nx)
            const y = map.ny - 1 - Math.floor((e.clientY - rect.top) / side * map.ny)
            if (x < 0 || y < 0 || x >= map.nx || y >= map.ny) return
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

function ImageView({ run, store, palette, mode }: { run: ImageRunRecord; store: SimStore; palette: Palette; mode: PixelMode }) {
  useSyncExternalStore(store.subscribe, () => store.getSnapshot().loaded, () => 0)
  const part = mode === 'log' ? 'kspace' : 'image'
  const array = store.loadedPart(run.resultKey, part)
  const [box, size] = useSize<HTMLDivElement>()
  const canvas = useRef<HTMLCanvasElement>(null)
  const side = Math.max(0, Math.floor(Math.min(size.width, size.height) - 8))
  useEffect(() => {
    const element = canvas.current
    if (element === null || side === 0) return
    const g = prepareCanvas(element, side, side)
    if (g === null) return
    g.fillStyle = palette.bg
    g.fillRect(0, 0, side, side)
    if (array === undefined) return
    const bitmap = document.createElement('canvas')
    bitmap.width = array.cols
    bitmap.height = array.rows
    bitmap.getContext('2d')!.putImageData(new ImageData(pixels(array, mode) as Uint8ClampedArray<ArrayBuffer>, array.cols, array.rows), 0, 0)
    g.imageSmoothingEnabled = false
    g.drawImage(bitmap, 0, 0, side, side)
  }, [array, side, mode, palette])
  const what = part === 'kspace' ? 'k-space (log magnitude)' : mode === 'phase' ? 'image phase' : 'image magnitude'
  return (
    <div className={styles.canvasBox} ref={box}>
      <canvas ref={canvas} role="img" aria-label={`Simulated ${what}, r${run.rev}, ${run.phantom}`} data-loaded={array === undefined ? 'false' : 'true'} />
      {array === undefined && <span className={styles.overlay}><span className={styles.spinner} /></span>}
    </div>
  )
}

function SignalView({ run, store, palette }: { run: ImageRunRecord; store: SimStore; palette: Palette }) {
  useSyncExternalStore(store.subscribe, () => store.getSnapshot().loaded, () => 0)
  const signal = store.loadedPart(run.resultKey, 'signal')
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
