/**
 * Three linked orthogonal panes over a volume, in the manner of 3D Slicer and ITK-SNAP: axial, sagittal and coronal
 * planes through one crosshair, plus an info pane. Click or drag to move the crosshair, scroll to step through a
 * pane's slices, right-drag for window/level, double-click a pane's title to enlarge it. With a plan, the
 * prescribed region is drawn in every pane and can be moved (drag inside) or resized (drag an edge).
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { SLICE_ORIENTATIONS, type SliceOrientation } from '@pulseos/sim-protocol'
import { num, type Palette } from './draw.ts'
import {
  AXIS_ENDS, AXIS_NAMES, dragPrescription, dragWindow, hitRegion, inside, paneLayout, planeOf, pointAt, stepNormal, toPixel,
  voxelCentre, voxelIndex, windowed, type Handle, type PaneLayout, type Point3, type Prescription, type Region, type Volume,
} from './ortho.ts'
import styles from './panel.module.css'

/** Pane colours of 3D Slicer: a crosshair line takes the colour of the pane whose plane it is. */
export const PANE_COLOURS: Record<SliceOrientation, string> = { axial: '#e5484d', sagittal: '#e2b714', coronal: '#30a46c' }
/** Pane order in the grid: axial top left, sagittal top right, coronal bottom left; the info pane fills the last cell. */
const PANES: SliceOrientation[] = ['axial', 'sagittal', 'coronal']

export interface Plan {
  prescription: Prescription
  region: Region
  positions: number[]
  /** The phantom's box: the region stays inside it. */
  bounds: Region
  onChange(next: Prescription): void
}

export interface OrthoProps {
  volume: Volume
  palette: Palette
  cursor: Point3
  onCursor(cursor: Point3): void
  window: [number, number]
  onWindow(window: [number, number]): void
  /** Value range of the volume, for the window/level drag speed. */
  range: [number, number]
  plan?: Plan | undefined
  /** Accessible name of the whole view. */
  label: string
  /** Text of a voxel value in the info pane. */
  valueText?: (value: number) => string
  /** Extra content of the info pane, below the cursor readout. */
  info?: ReactNode
}

function useSize<T extends HTMLElement>(): [React.RefObject<T>, { width: number; height: number }] {
  const ref = useRef<T>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const element = ref.current
    if (element === null) return
    const observer = new ResizeObserver(([entry]) => {
      const box = entry!.contentRect
      setSize(s => (s.width === box.width && s.height === box.height ? s : { width: Math.floor(box.width), height: Math.floor(box.height) }))
    })
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [])
  return [ref, size]
}

const valueAt = (volume: Volume, point: Point3): number | undefined => {
  if (!([0, 1, 2] as const).every(axis => inside(volume, axis, point[axis]))) return undefined
  const [x, y, z] = ([0, 1, 2] as const).map(axis => voxelIndex(volume, axis, point[axis]))
  return volume.data[(z! * volume.dims[1] + y!) * volume.dims[0] + x!]
}

const signed = (mm: number) => `${mm > 0 ? '+' : ''}${num(Math.round(mm * 10) / 10)}`

export function OrthoView({ volume, palette, cursor, onCursor, window, onWindow, range, plan, label, valueText = num, info }: OrthoProps) {
  const [maximized, setMaximized] = useState<SliceOrientation | null>(null)
  const value = valueAt(volume, cursor)
  const shown = maximized === null ? PANES : [maximized]
  return (
    <div className={`${styles.ortho} ${maximized === null ? '' : styles.orthoSingle}`} role="group" aria-label={label} data-pulseos-sim-ortho="">
      {shown.map(orientation => (
        <Pane key={orientation} orientation={orientation} volume={volume} palette={palette} cursor={cursor} onCursor={onCursor}
          window={window} onWindow={onWindow} range={range} plan={plan}
          maximized={maximized === orientation} onToggle={() => { setMaximized(m => (m === orientation ? null : orientation)) }} />
      ))}
      {maximized === null && (
        <div className={styles.orthoInfo} aria-label="Cursor">
          <div className={styles.mono} data-pulseos-sim-cursor={cursor.map(c => Math.round(c * 10) / 10).join(',')}>
            x {signed(cursor[0])} · y {signed(cursor[1])} · z {signed(cursor[2])} mm
          </div>
          <div className={`${styles.mono} ${styles.muted}`}>{value === undefined || Number.isNaN(value) ? 'outside' : `value ${valueText(value)}`}</div>
          <div className={`${styles.mono} ${styles.muted}`}>
            window {valueText(window[0])} – {valueText(window[1])}
            <button type="button" className={styles.linkButton} onClick={() => { onWindow(range) }}>reset</button>
          </div>
          {info}
          <div className={styles.hint}>
            Click to position the crosshair · scroll through slices · right-drag for window/level · Shift-drag to pan · double-click a title to enlarge
            {plan === undefined ? '' : ' · drag the box to move it, its edges to resize (edges along the slice normal add slices)'}
          </div>
        </div>
      )}
    </div>
  )
}

type Drag =
  | { kind: 'cursor' }
  | { kind: 'pan'; x: number; y: number }
  | { kind: 'window'; x: number; y: number; start: [number, number] }
  | { kind: 'region'; x: number; y: number; handle: Handle; start: Prescription }

const CURSORS: Record<string, string> = { move: 'move', left: 'ew-resize', right: 'ew-resize', top: 'ns-resize', bottom: 'ns-resize', 'left,top': 'nwse-resize', 'bottom,right': 'nwse-resize', 'right,top': 'nesw-resize', 'bottom,left': 'nesw-resize' }
const cursorOf = (handle: Handle | undefined) => (handle === undefined ? 'crosshair' : handle === 'move' ? 'move' : CURSORS[Object.keys(handle).toSorted().join(',')] ?? 'crosshair')

function pixelOf(event: React.PointerEvent): { x: number; y: number } {
  const rect = event.currentTarget.getBoundingClientRect()
  return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

interface PaneProps extends Pick<OrthoProps, 'volume' | 'palette' | 'cursor' | 'onCursor' | 'window' | 'onWindow' | 'range' | 'plan'> {
  orientation: SliceOrientation
  maximized: boolean
  onToggle(): void
}

function Pane({ orientation, volume, palette, cursor, onCursor, window, onWindow, range, plan, maximized, onToggle }: PaneProps) {
  const [box, size] = useSize<HTMLDivElement>()
  const canvas = useRef<HTMLCanvasElement>(null)
  const drag = useRef<Drag | null>(null)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [hover, setHover] = useState<string>('crosshair')
  const { normal, inPlane: [u, v] } = SLICE_ORIENTATIONS[orientation]
  const layout: PaneLayout | null = size.width > 0 && size.height > 0 ? paneLayout(volume, orientation, size, zoom) : null
  if (layout !== null) {
    layout.x0 += pan.x
    layout.y0 += pan.y
  }
  const index = voxelIndex(volume, normal, cursor[normal])
  const within = inside(volume, normal, cursor[normal])
  // The latest props for the native wheel listener.
  const latest = useRef({ volume, cursor, onCursor })
  latest.current = { volume, cursor, onCursor }

  useEffect(() => {
    const element = canvas.current
    if (element === null) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const { volume: vol, cursor: at, onCursor: move } = latest.current
      move(stepNormal(vol, orientation, at, event.deltaY > 0 ? -1 : 1))
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => { element.removeEventListener('wheel', onWheel) }
  }, [orientation])

  useEffect(() => {
    const element = canvas.current
    if (element === null || layout === null) return
    const dpr = globalThis.devicePixelRatio || 1
    if (element.width !== Math.round(size.width * dpr) || element.height !== Math.round(size.height * dpr)) {
      element.width = Math.round(size.width * dpr)
      element.height = Math.round(size.height * dpr)
      element.style.width = `${size.width}px`
      element.style.height = `${size.height}px`
    }
    const g = element.getContext('2d')
    if (g === null) return
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.fillStyle = '#000'
    g.fillRect(0, 0, size.width, size.height)
    const plane = planeOf(volume, orientation, cursor)
    const bitmap = document.createElement('canvas')
    bitmap.width = plane.width
    bitmap.height = plane.height
    bitmap.getContext('2d')!.putImageData(new ImageData(windowed(plane.values, window), plane.width, plane.height), 0, 0)
    g.imageSmoothingEnabled = false
    const planes = volume.planes
    if (!planes || planes.axis === normal) {
      g.drawImage(bitmap, layout.x0, layout.y0, layout.width, layout.height)
    } else {
      // Draw each strip up to its neighbours' midpoints, matching nearestPlane even for uneven spacing.
      const positions = planes.positions
      const horizontal = planes.axis === u
      const [lo, hi] = horizontal ? layout.uRange : layout.vRange
      let start = lo
      positions.forEach((mm, i) => {
        const end = i + 1 === positions.length ? hi : (mm + positions[i + 1]!) / 2
        const length = (end - start) * layout.scale
        if (horizontal) g.drawImage(bitmap, i, 0, 1, plane.height, layout.x0 + (start - lo) * layout.scale, layout.y0, length, layout.height)
        else g.drawImage(bitmap, 0, positions.length - i - 1, plane.width, 1, layout.x0, layout.y0 + (hi - end) * layout.scale, layout.width, length)
        start = end
      })
    }

    // The planned region and its slices.
    if (plan !== undefined) {
      const p = plan.prescription
      const region = plan.region
      const a = toPixel(layout, [region.min[u], region.max[v]])
      const b = toPixel(layout, [region.max[u], region.min[v]])
      const crosses = cursor[normal] >= region.min[normal] && cursor[normal] <= region.max[normal]
      const pNormal = SLICE_ORIENTATIONS[p.orientation].normal
      g.strokeStyle = palette.accent
      g.lineWidth = 1.5
      g.setLineDash(crosses ? [] : [5, 4])
      g.globalAlpha = crosses ? 1 : 0.6
      g.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y)
      g.setLineDash([])
      if (pNormal === u || pNormal === v) {
        // The slices are seen edge-on: one line per slab centre.
        g.lineWidth = 1
        g.globalAlpha = 0.75
        for (const position of plan.positions) {
          g.beginPath()
          if (pNormal === u) {
            const x = toPixel(layout, [position, 0]).x
            g.moveTo(x, a.y)
            g.lineTo(x, b.y)
          } else {
            const y = toPixel(layout, [0, position]).y
            g.moveTo(a.x, y)
            g.lineTo(b.x, y)
          }
          g.stroke()
        }
      }
      g.globalAlpha = 1
      g.fillStyle = palette.accent
      for (const corner of [a, b, { x: a.x, y: b.y }, { x: b.x, y: a.y }]) g.fillRect(corner.x - 3, corner.y - 3, 6, 6)
    }

    // Crosshair: the line where another pane's plane cuts this one, in that pane's colour.
    const at = toPixel(layout, [cursor[u], cursor[v]])
    const of = (axis: number) => PANES.find(o => SLICE_ORIENTATIONS[o].normal === axis)!
    g.lineWidth = 1
    g.globalAlpha = 0.85
    g.strokeStyle = PANE_COLOURS[of(u)]
    g.beginPath()
    g.moveTo(at.x, layout.y0)
    g.lineTo(at.x, layout.y0 + layout.height)
    g.stroke()
    g.strokeStyle = PANE_COLOURS[of(v)]
    g.beginPath()
    g.moveTo(layout.x0, at.y)
    g.lineTo(layout.x0 + layout.width, at.y)
    g.stroke()
    g.globalAlpha = 1

    // Orientation letters at the edges.
    g.font = '11px ui-monospace, monospace'
    g.fillStyle = palette.muted
    g.textAlign = 'left'
    g.fillText(AXIS_ENDS[u][0], 4, size.height / 2 + 4)
    g.textAlign = 'right'
    g.fillText(AXIS_ENDS[u][1], size.width - 4, size.height / 2 + 4)
    g.textAlign = 'center'
    g.fillText(AXIS_ENDS[v][1], size.width / 2, 12)
    g.fillText(AXIS_ENDS[v][0], size.width / 2, size.height - 4)
  }, [volume, orientation, cursor, window, plan, palette, size.width, size.height, layout?.scale, pan, u, v, normal])

  const clampToVolume = (point: Point3): Point3 => point.map((mm, axis) => {
    const n = volume.dims[axis as 0 | 1 | 2]
    return Math.min(Math.max(mm, voxelCentre(volume, axis as 0 | 1 | 2, 0)), voxelCentre(volume, axis as 0 | 1 | 2, n - 1))
  }) as Point3

  return (
    <div className={styles.orthoPane} style={{ borderColor: PANE_COLOURS[orientation] }} data-pulseos-sim-pane={orientation}>
      <div className={styles.orthoTitle} onDoubleClick={onToggle} title="Double-click to enlarge or restore">
        <span style={{ color: PANE_COLOURS[orientation] }}>■</span> {orientation}
        <span className={styles.muted}>
          {AXIS_NAMES[normal]} {within ? `${index + 1}/${volume.dims[normal]} · ${signed(voxelCentre(volume, normal, index))} mm` : `outside (${signed(cursor[normal])} mm)`}
        </span>
        <span className={styles.spacer} />
        <span className={styles.paneZoom} onDoubleClick={(e) => { e.stopPropagation() }}>
          <button type="button" className={styles.iconButton} disabled={zoom === 1} aria-label={`Zoom out ${orientation}`}
            onClick={() => { setZoom(zoom / 2); setPan({ x: pan.x / 2, y: pan.y / 2 }) }}>−</button>
          <button type="button" className={styles.iconButton} aria-label={`Fit ${orientation}`} title="Fit and centre"
            onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }) }}>{zoom}×</button>
          <button type="button" className={styles.iconButton} disabled={zoom >= 8} aria-label={`Zoom in ${orientation}`}
            onClick={() => { setZoom(zoom * 2); setPan({ x: pan.x * 2, y: pan.y * 2 }) }}>+</button>
        </span>
        <button type="button" className={styles.iconButton} aria-label={maximized ? `Restore the ${orientation} pane` : `Enlarge the ${orientation} pane`} onClick={onToggle}>{maximized ? '⊟' : '⊞'}</button>
      </div>
      <div className={styles.orthoCanvas} ref={box}>
        <canvas
          ref={canvas} role="img" aria-label={`${orientation} plane, ${AXIS_NAMES[normal]} ${signed(cursor[normal])} mm`} style={{ cursor: hover }}
          onContextMenu={(e) => { e.preventDefault() }}
          onPointerDown={(e) => {
            if (layout === null) return
            const pixel = pixelOf(e)
            e.currentTarget.setPointerCapture(e.pointerId)
            if (e.button === 2) {
              drag.current = { kind: 'window', x: pixel.x, y: pixel.y, start: window }
              return
            }
            if (e.button === 1 || (e.button === 0 && e.shiftKey)) {
              e.preventDefault()
              drag.current = { kind: 'pan', x: pixel.x - pan.x, y: pixel.y - pan.y }
              return
            }
            if (e.button !== 0) return
            const handle = plan === undefined ? undefined : hitRegion(layout, plan.region, pixel)
            if (plan !== undefined && handle !== undefined) {
              drag.current = { kind: 'region', x: pixel.x, y: pixel.y, handle, start: plan.prescription }
              return
            }
            drag.current = { kind: 'cursor' }
            onCursor(clampToVolume(pointAt(layout, pixel, cursor)))
          }}
          onPointerMove={(e) => {
            if (layout === null) return
            const pixel = pixelOf(e)
            const current = drag.current
            if (current === null) {
              setHover(cursorOf(plan === undefined ? undefined : hitRegion(layout, plan.region, pixel)))
              return
            }
            if (current.kind === 'pan') setPan({ x: pixel.x - current.x, y: pixel.y - current.y })
            else if (current.kind === 'cursor') onCursor(clampToVolume(pointAt(layout, pixel, cursor)))
            else if (current.kind === 'window') onWindow(dragWindow(current.start, range, pixel.x - current.x, pixel.y - current.y))
            else if (plan !== undefined) plan.onChange(dragPrescription(current.start, orientation, current.handle, [(pixel.x - current.x) / layout.scale, (current.y - pixel.y) / layout.scale], plan.bounds))
          }}
          onPointerUp={(e) => {
            const current = drag.current
            if (layout && current?.kind === 'region') {
              const pixel = pixelOf(e)
              if (Math.hypot(pixel.x - current.x, pixel.y - current.y) < 3) onCursor(clampToVolume(pointAt(layout, pixel, cursor)))
            }
            drag.current = null
            if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
          }}
          onPointerCancel={() => { drag.current = null }}
        />
      </div>
    </div>
  )
}
