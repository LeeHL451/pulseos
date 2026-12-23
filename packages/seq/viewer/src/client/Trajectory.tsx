/** The k-space trajectory tab body: the readouts of the shown revision in k-space, with play mode. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { parseElementId, type Trajectory as TrajectoryData } from '@pulseos/seq-protocol'
import { DARK, LIGHT } from './draw.ts'
import { formatTime } from './geometry.ts'
import type { ViewerStore } from './store.ts'
import type { SchemeSource } from './theme.ts'
import { drawTrajectory } from './trajectory-draw.ts'
import {
  fitCamera, focusedReadouts, hitReadout, pan, playReadouts, reveal, rotate, stepReadout, zoomAt,
  type Camera, type PlayScope, type Size, type TrajectoryMode,
} from './trajectory-view.ts'
import styles from './viewer.module.css'

/** Actions the trajectory tab needs from the host page. */
export interface TrajectoryActions {
  /** Select and frame an element in the sequence viewer tab, opening it. */
  showInViewer(id: string): void
}

export interface TrajectoryProps {
  sessionId: string
  store: ViewerStore
  actions: TrajectoryActions
  scheme: SchemeSource
}

const SPEEDS = [0.25, 0.5, 1, 2, 4, 16] as const
/** At 1× one readout of average length plays in this many seconds. */
const SECONDS_PER_READOUT = 2

/**
 * Short label of a readout focus, e.g. `readout.adc · slice=0, line=32`.
 * @param id - element ID.
 * @returns the label without the sequence name.
 */
export function readoutLabel(id: string): string {
  try {
    const parsed = parseElementId(id)
    const name = parsed.event === undefined ? parsed.role : `${parsed.role}.${parsed.event}`
    return parsed.loop.length === 0 ? name : `${name} · ${parsed.loop.map(([k, v]) => `${k}=${v}`).join(', ')}`
  } catch {
    // Not an element ID: show it as given.
    return id
  }
}

export function Trajectory({ sessionId, store, actions, scheme }: TrajectoryProps) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const theme = useSyncExternalStore(scheme.subscribe, scheme.getSnapshot, scheme.getSnapshot)
  const model = snap.model
  const trajectory = useMemo(() => (model === null ? null : store.trajectory(model)), [model, store])
  let body
  if (model === null || trajectory === null) {
    body = <div className={styles.empty}>{snap.status === 'loading' || (snap.state?.revisions.length ?? 0) > 0 ? 'Loading…' : <><div className={styles.emptyTitle}>No sequence built yet</div><div className={styles.muted}>Build a sequence, then click a readout (ADC) to see its k-space trajectory.</div></>}</div>
  } else if (trajectory.readouts.length === 0) {
    body = <div className={styles.empty}><div className={styles.emptyTitle}>No readouts</div><div className={styles.muted}>r{snap.shownRev} has no ADC events, so it samples no k-space.</div></div>
  } else {
    body = <Plot key={`${snap.shownRev}`} store={store} actions={actions} trajectory={trajectory} focus={snap.readout} theme={theme} seq={model.seq} rev={snap.shownRev} />
  }
  return (
    <div className={styles.root} data-pulseos-trajectory={sessionId} data-theme={theme} tabIndex={-1}>
      {body}
    </div>
  )
}

function useSize<T extends HTMLElement>(): [React.RefObject<T>, Size] {
  const ref = useRef<T>(null)
  const [size, setSize] = useState<Size>({ width: 0, height: 0 })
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

interface PlotProps {
  store: ViewerStore
  actions: TrajectoryActions
  trajectory: TrajectoryData
  focus: string | null
  theme: 'light' | 'dark'
  seq: string
  rev: number | null
}

interface PlayState { playing: boolean; position: number | null; speed: number; scope: PlayScope }

function Plot({ store, actions, trajectory, focus, theme, seq, rev }: PlotProps) {
  const palette = theme === 'dark' ? DARK : LIGHT
  const [plotRef, size] = useSize<HTMLDivElement>()
  const canvas = useRef<HTMLCanvasElement | null>(null)
  const [mode, setMode] = useState<TrajectoryMode>(trajectory.is3d ? '3d' : '2d')
  const [camera, setCamera] = useState<Camera | null>(null)
  const [hover, setHover] = useState<number | null>(null)
  const [play, setPlay] = useState<PlayState>({ playing: false, position: null, speed: 1, scope: 'focused' })
  const focused = useMemo(() => focusedReadouts(trajectory, focus), [trajectory, focus])
  const focusedSet = useMemo(() => new Set(focused), [focused])
  const played = useMemo(() => playReadouts(trajectory, focus, play.scope), [trajectory, focus, play.scope])
  const total = useMemo(() => played.reduce((n, i) => n + trajectory.readouts[i]!.kx.length, 0), [played, trajectory])
  const view = camera ?? (size.width > 0 ? fitCamera(trajectory, size, mode) : null)
  const revealed = play.position === null ? null : reveal(trajectory.readouts, played, play.position)

  // A new focus or scope restarts play mode from the full picture.
  useEffect(() => { setPlay(p => ({ ...p, playing: false, position: null })) }, [focus, play.scope])

  useEffect(() => {
    const element = canvas.current
    if (element === null || view === null || size.width === 0) return
    const dpr = window.devicePixelRatio || 1
    if (element.width !== Math.round(size.width * dpr) || element.height !== Math.round(size.height * dpr)) {
      element.width = Math.round(size.width * dpr)
      element.height = Math.round(size.height * dpr)
      element.style.width = `${size.width}px`
      element.style.height = `${size.height}px`
    }
    const g = element.getContext('2d')
    if (g === null) return
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    drawTrajectory(g, { trajectory, camera: view, size, palette, focused: focusedSet, hover, play: revealed })
  })

  // Play clock: advance by samples, one average readout per SECONDS_PER_READOUT at 1×.
  useEffect(() => {
    if (!play.playing) return
    const rate = (trajectory.samples / trajectory.readouts.length) / SECONDS_PER_READOUT
    let last = performance.now()
    let frame = requestAnimationFrame(function tick(now) {
      const dt = (now - last) / 1000
      last = now
      setPlay((p) => {
        const position = Math.min(total, (p.position ?? 0) + rate * p.speed * dt)
        return { ...p, position, playing: position < total }
      })
      frame = requestAnimationFrame(tick)
    })
    return () => { cancelAnimationFrame(frame) }
  }, [play.playing, total, trajectory])

  const togglePlay = () => {
    setPlay(p => (p.playing ? { ...p, playing: false } : { ...p, playing: true, position: p.position === null || p.position >= total ? 0 : p.position }))
  }
  const setFocus = (id: string | null) => { store.focusReadout(id) }
  const changeMode = (next: TrajectoryMode) => { setMode(next); setCamera(size.width > 0 ? fitCamera(trajectory, size, next) : null) }
  const resetView = () => { setCamera(size.width > 0 ? fitCamera(trajectory, size, mode) : null) }

  useEffect(() => {
    const element = canvas.current
    if (element === null || view === null) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      setCamera(zoomAt(view, size, Math.exp(-event.deltaY * 0.002), event.clientX - rect.left, event.clientY - rect.top))
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => { element.removeEventListener('wheel', onWheel) }
  }, [view, size])

  const drag = useRef<{ x: number; y: number; camera: Camera; rotate: boolean; moved: boolean } | null>(null)
  const onPointerDown = (event: React.PointerEvent) => {
    if (view === null) return
    canvas.current!.setPointerCapture(event.pointerId)
    drag.current = { x: event.clientX, y: event.clientY, camera: view, rotate: mode === '3d' && event.button === 0 && !event.shiftKey, moved: false }
  }
  const onPointerMove = (event: React.PointerEvent) => {
    const d = drag.current
    const rect = canvas.current!.getBoundingClientRect()
    if (d !== null) {
      const dx = event.clientX - d.x
      const dy = event.clientY - d.y
      if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true
      if (d.moved) setCamera(d.rotate ? rotate(d.camera, dx, dy) : pan(d.camera, dx, dy))
      return
    }
    if (view === null) return
    setHover(hitReadout(trajectory, view, size, event.clientX - rect.left, event.clientY - rect.top)?.readout ?? null)
  }
  const onPointerUp = (event: React.PointerEvent) => {
    const d = drag.current
    drag.current = null
    if (d === null || d.moved || view === null) return
    const rect = canvas.current!.getBoundingClientRect()
    const hit = hitReadout(trajectory, view, size, event.clientX - rect.left, event.clientY - rect.top)
    if (hit !== null) setFocus(trajectory.readouts[hit.readout]!.id)
  }

  const onKeyDown = (event: React.KeyboardEvent) => {
    if ((event.target as HTMLElement).closest('select, input, textarea, [contenteditable="true"]')) return
    if (view === null) return
    const centre = (factor: number) => zoomAt(view, size, factor, size.width / 2, size.height / 2)
    const arrow = (dx: number, dy: number) => (mode === '3d' && !event.shiftKey ? rotate(view, dx, dy) : pan(view, dx, dy))
    switch (event.key) {
      case '+': case '=': setCamera(centre(1.25)); break
      case '-': case '_': setCamera(centre(0.8)); break
      case 'ArrowLeft': setCamera(arrow(-20, 0)); break
      case 'ArrowRight': setCamera(arrow(20, 0)); break
      case 'ArrowUp': setCamera(arrow(0, -20)); break
      case 'ArrowDown': setCamera(arrow(0, 20)); break
      case '0': resetView(); break
      case ' ': togglePlay(); break
      case '[': setFocus(stepReadout(trajectory, focus, -1)); break
      case ']': setFocus(stepReadout(trajectory, focus, 1)); break
      case 'Escape': setFocus(null); break
      default: return
    }
    event.preventDefault()
  }

  const current = revealed?.current ?? null
  const currentReadout = current === null ? null : trajectory.readouts[current.readout]!
  const position = play.position ?? total
  const focusLabel = focus === null
    ? 'No readout selected'
    : focused.length === 0 ? `${readoutLabel(focus)} — not in r${rev}` : focused.length === 1 ? readoutLabel(trajectory.readouts[focused[0]!]!.id) : `${readoutLabel(focus)} · ${focused.length} readouts`
  const hint = mode === '3d' ? 'Drag to rotate · Shift-drag to pan · wheel to zoom · click a readout to select it' : 'Drag to pan · wheel to zoom · click a readout to select it'

  return (
    <>
      <div className={styles.toolbar} role="toolbar" aria-label="k-space trajectory toolbar">
        <span className={styles.chipBox}>k-space <b>{seq}</b>{rev !== null && ` r${rev}`}</span>
        <span className={styles.stepper}>
          <button type="button" className={styles.plain} aria-label="Previous readout" title="Previous readout ( [ )" onClick={() => { setFocus(stepReadout(trajectory, focus, -1)) }}>‹</button>
          <span className={`${styles.chipBox} ${focused.length > 0 ? styles.focusOn : ''}`} data-testid="trajectory-focus">{focusLabel}</span>
          <button type="button" className={styles.plain} aria-label="Next readout" title="Next readout ( ] )" onClick={() => { setFocus(stepReadout(trajectory, focus, 1)) }}>›</button>
        </span>
        <div className={styles.segmented} role="group" aria-label="View">
          <button type="button" aria-pressed={mode === '2d'} title="kx–ky plane (kz projected out)" onClick={() => { changeMode('2d') }}>2D</button>
          <button type="button" aria-pressed={mode === '3d'} title="Rotatable kx–ky–kz view" onClick={() => { changeMode('3d') }}>3D</button>
        </div>
        <button type="button" className={styles.plain} onClick={resetView} title="Fit the whole trajectory ( 0 )">Reset view</button>
        <span className={styles.spacer} />
        {focus !== null && focused.length > 0 && (
          <button type="button" className={styles.plain} onClick={() => { actions.showInViewer(focused.length === 1 ? trajectory.readouts[focused[0]!]!.id : focus) }}>Show in sequence</button>
        )}
      </div>
      <div
        className={styles.trajWorkspace}
        tabIndex={0}
        onKeyDown={onKeyDown}
        aria-label="k-space trajectory; arrows pan or rotate, + and − zoom, space plays, [ and ] step readouts"
      >
        <div className={styles.trajPlot} ref={plotRef}>
          <canvas
            ref={canvas}
            role="img"
            aria-label={`k-space trajectory, ${mode === '3d' ? '3D' : '2D'}, ${trajectory.readouts.length} readouts${focused.length > 0 ? `, ${focused.length} highlighted` : ''}`}
            data-mode={mode}
            data-view={view === null ? '' : [view.cx, view.cy, view.scale, view.yaw, view.pitch].map(x => Number(x.toPrecision(6))).join(',')}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerLeave={() => { setHover(null) }}
            onDoubleClick={resetView}
            onContextMenu={(event) => { event.preventDefault() }}
            style={{ cursor: hover !== null ? 'pointer' : mode === '3d' ? 'grab' : 'move' }}
          />
          <div className={styles.trajHint}>{hint}</div>
        </div>
        <div className={styles.playbar}>
          <button type="button" className={styles.primary} aria-label={play.playing ? 'Pause' : 'Play'} onClick={togglePlay}>{play.playing ? '❚❚' : '▶'}</button>
          <input
            type="range"
            className={styles.range}
            aria-label="Play position"
            min={0}
            max={total}
            step={1}
            value={Math.round(position)}
            onChange={(event) => { setPlay(p => ({ ...p, playing: false, position: Number(event.target.value) })) }}
          />
          <span className={styles.mono} data-testid="trajectory-play-label">
            {currentReadout === null || current === null
              ? `${total} samples`
              : `sample ${current.sample + 1}/${currentReadout.kx.length} · t = ${formatTime(current.sample * currentReadout.dwell, 1e-6)}`}
          </span>
          <select className={styles.selectBox} aria-label="Play scope" value={play.scope} onChange={(event) => { setPlay(p => ({ ...p, scope: event.target.value as PlayScope })) }}>
            <option value="focused">{focused.length > 0 ? 'Selected readout' : 'All readouts'}</option>
            <option value="all">All readouts</option>
          </select>
          <select className={styles.selectBox} aria-label="Play speed" value={play.speed} onChange={(event) => { setPlay(p => ({ ...p, speed: Number(event.target.value) })) }}>
            {SPEEDS.map(s => <option key={s} value={s}>{s}×</option>)}
          </select>
        </div>
      </div>
    </>
  )
}
