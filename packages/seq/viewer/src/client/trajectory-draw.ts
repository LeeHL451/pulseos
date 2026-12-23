/** Canvas rendering of the k-space trajectory plot. */
import type { Trajectory } from '@pulseos/seq-protocol'
import type { Palette } from './draw.ts'
import { fromScreen, project, tickStep, toScreen, type Camera, type Size } from './trajectory-view.ts'

export interface TrajectoryDrawInput {
  trajectory: Trajectory
  camera: Camera
  size: Size
  palette: Palette
  /** Highlighted readout indices; when non-empty every other readout is greyed out. */
  focused: ReadonlySet<number>
  /** Readout under the pointer. */
  hover: number | null
  /** Play mode: revealed samples per played readout and the sample being played; null shows everything. */
  play: { shown: ReadonlyMap<number, number>; current: { readout: number; sample: number } | null } | null
}

/** Draw sample dots on highlighted readouts up to this many samples. */
const MAX_DOTS = 6000

function formatK(value: number, step: number): string {
  const digits = Math.max(0, -Math.floor(Math.log10(step)))
  return value.toFixed(Math.min(digits, 4))
}

function drawGrid2d(g: CanvasRenderingContext2D, input: TrajectoryDrawInput): void {
  const { camera, size, palette: p } = input
  const a = fromScreen(camera, size, 0, size.height)
  const b = fromScreen(camera, size, size.width, 0)
  // One step for both axes, from the shorter side, so a narrow pane still gets gridlines across it.
  const step = tickStep(Math.min(b.u - a.u, b.v - a.v), Math.max(3, Math.min(size.width, size.height) / 80))
  g.lineWidth = 1
  g.font = '10px ui-monospace, monospace'
  g.fillStyle = p.faint
  g.strokeStyle = p.line
  g.beginPath()
  for (let u = Math.ceil(a.u / step) * step; u <= b.u; u += step) {
    const x = Math.round(toScreen(camera, size, u, 0).x) + 0.5
    g.moveTo(x, 0); g.lineTo(x, size.height)
  }
  for (let v = Math.ceil(a.v / step) * step; v <= b.v; v += step) {
    const y = Math.round(toScreen(camera, size, 0, v).y) + 0.5
    g.moveTo(0, y); g.lineTo(size.width, y)
  }
  g.stroke()
  g.textAlign = 'center'
  g.textBaseline = 'bottom'
  for (let u = Math.ceil(a.u / step) * step; u <= b.u; u += step) {
    if (Math.abs(u) < step / 2) continue
    g.fillText(formatK(u, step), toScreen(camera, size, u, 0).x, size.height - 3)
  }
  g.textAlign = 'left'
  g.textBaseline = 'middle'
  for (let v = Math.ceil(a.v / step) * step; v <= b.v; v += step) {
    if (Math.abs(v) < step / 2) continue
    g.fillText(formatK(v, step), 4, toScreen(camera, size, 0, v).y)
  }
  const origin = toScreen(camera, size, 0, 0)
  g.strokeStyle = p.line2
  g.beginPath()
  g.moveTo(0, Math.round(origin.y) + 0.5); g.lineTo(size.width, Math.round(origin.y) + 0.5)
  g.moveTo(Math.round(origin.x) + 0.5, 0); g.lineTo(Math.round(origin.x) + 0.5, size.height)
  g.stroke()
  g.font = '11px ui-monospace, monospace'
  g.fillStyle = p.gx
  g.textAlign = 'right'
  g.textBaseline = 'bottom'
  g.fillText('kx (1/m)', size.width - 6, Math.min(size.height - 16, Math.max(14, origin.y - 4)))
  g.fillStyle = p.gy
  g.textAlign = 'left'
  g.textBaseline = 'top'
  g.fillText('ky (1/m)', Math.min(size.width - 70, Math.max(40, origin.x + 6)), 6)
}

function drawAxes3d(g: CanvasRenderingContext2D, input: TrajectoryDrawInput): void {
  const { camera, size, palette: p, trajectory } = input
  const ex = Math.max(trajectory.extent.kx, 1e-9)
  const ey = Math.max(trajectory.extent.ky, 1e-9)
  const ez = Math.max(trajectory.extent.kz, 1e-9)
  const at = (x: number, y: number, z: number) => { const q = project(camera, x, y, z); return toScreen(camera, size, q.u, q.v) }
  // Bounding box of the covered k-space.
  g.lineWidth = 1
  g.strokeStyle = p.line
  g.beginPath()
  const corners = [-1, 1].flatMap(sx => [-1, 1].flatMap(sy => [-1, 1].map(sz => [sx, sy, sz] as const)))
  for (const [sx, sy, sz] of corners) {
    for (const axis of [0, 1, 2] as const) {
      const other: [number, number, number] = [sx, sy, sz]
      if (other[axis] === 1) continue
      other[axis] = 1
      const a = at(sx * ex, sy * ey, sz * ez)
      const b = at(other[0] * ex, other[1] * ey, other[2] * ez)
      g.moveTo(a.x, a.y); g.lineTo(b.x, b.y)
    }
  }
  g.stroke()
  g.font = '11px ui-monospace, monospace'
  g.textBaseline = 'middle'
  g.textAlign = 'center'
  const axes = [[[ex * 1.15, 0, 0], p.gx, `kx ${formatK(ex, 1)}`], [[0, ey * 1.15, 0], p.gy, `ky ${formatK(ey, 1)}`], [[0, 0, ez * 1.15], p.gz, `kz ${formatK(ez, 1)}`]] as const
  const origin = at(0, 0, 0)
  for (const [[x, y, z], color, label] of axes) {
    const end = at(x, y, z)
    const start = at(-x, -y, -z)
    g.strokeStyle = color
    g.globalAlpha = 0.55
    g.beginPath(); g.moveTo(start.x, start.y); g.lineTo(end.x, end.y); g.stroke()
    g.globalAlpha = 1
    g.fillStyle = color
    const dx = end.x - origin.x
    const dy = end.y - origin.y
    const len = Math.hypot(dx, dy) || 1
    g.fillText(label, end.x + (dx / len) * 22, end.y + (dy / len) * 12)
  }
  g.fillStyle = p.faint
  g.textAlign = 'right'
  g.textBaseline = 'bottom'
  g.fillText('1/m', size.width - 6, size.height - 4)
}

function strokeReadout(g: CanvasRenderingContext2D, input: TrajectoryDrawInput, index: number, count: number): void {
  const r = input.trajectory.readouts[index]!
  for (let s = 0; s < count; s++) {
    const q = project(input.camera, r.kx[s]!, r.ky[s]!, r.kz[s]!)
    const pt = toScreen(input.camera, input.size, q.u, q.v)
    if (s === 0) g.moveTo(pt.x, pt.y)
    else g.lineTo(pt.x, pt.y)
  }
}

function dotReadout(g: CanvasRenderingContext2D, input: TrajectoryDrawInput, index: number, count: number, radius: number): void {
  const r = input.trajectory.readouts[index]!
  for (let s = 0; s < count; s++) {
    const q = project(input.camera, r.kx[s]!, r.ky[s]!, r.kz[s]!)
    const pt = toScreen(input.camera, input.size, q.u, q.v)
    g.moveTo(pt.x + radius, pt.y)
    g.arc(pt.x, pt.y, radius, 0, Math.PI * 2)
  }
}

/**
 * Paint the plot: grid or 3D axes, then every readout. With a focus the focused readouts are drawn
 * in the accent colour with their samples and the rest in grey; in play mode only the revealed part
 * of each played readout is drawn, with a marker on the sample being played.
 * @param g - 2D context with the device-pixel transform applied.
 * @param input - what to draw.
 */
export function drawTrajectory(g: CanvasRenderingContext2D, input: TrajectoryDrawInput): void {
  const { size, palette: p, trajectory, focused, play } = input
  g.fillStyle = p.bg
  g.fillRect(0, 0, size.width, size.height)
  if (input.camera.mode === '2d') drawGrid2d(g, input)
  else drawAxes3d(g, input)

  const count = (i: number) => play?.shown.get(i) ?? trajectory.readouts[i]!.kx.length
  const grey = focused.size > 0
  g.lineJoin = 'round'
  g.lineWidth = 1
  g.strokeStyle = grey ? p.faint : p.adc
  g.globalAlpha = grey ? 0.35 : 0.85
  g.beginPath()
  trajectory.readouts.forEach((_, i) => { if (!focused.has(i)) strokeReadout(g, input, i, count(i)) })
  g.stroke()
  g.globalAlpha = 1

  if (input.hover !== null && !focused.has(input.hover)) {
    g.strokeStyle = p.text
    g.lineWidth = 1.5
    g.beginPath()
    strokeReadout(g, input, input.hover, count(input.hover))
    g.stroke()
  }

  if (focused.size > 0) {
    g.strokeStyle = p.accent
    g.lineWidth = 2
    g.beginPath()
    for (const i of focused) strokeReadout(g, input, i, count(i))
    g.stroke()
    let total = 0
    for (const i of focused) total += count(i)
    if (total <= MAX_DOTS) {
      g.fillStyle = p.accent
      g.beginPath()
      for (const i of focused) dotReadout(g, input, i, count(i), 1.8)
      g.fill()
    }
    // Start of each focused readout: a ring at its first sample.
    g.strokeStyle = p.text
    g.lineWidth = 1.5
    g.beginPath()
    for (const i of focused) {
      if (count(i) === 0) continue
      const r = trajectory.readouts[i]!
      const q = project(input.camera, r.kx[0]!, r.ky[0]!, r.kz[0]!)
      const pt = toScreen(input.camera, size, q.u, q.v)
      g.moveTo(pt.x + 4.5, pt.y)
      g.arc(pt.x, pt.y, 4.5, 0, Math.PI * 2)
    }
    g.stroke()
  }

  const current = play?.current ?? null
  if (current !== null) {
    const r = trajectory.readouts[current.readout]!
    const q = project(input.camera, r.kx[current.sample]!, r.ky[current.sample]!, r.kz[current.sample]!)
    const pt = toScreen(input.camera, size, q.u, q.v)
    g.fillStyle = p.accentA
    g.beginPath(); g.arc(pt.x, pt.y, 11, 0, Math.PI * 2); g.fill()
    g.fillStyle = p.accent
    g.strokeStyle = p.bg
    g.lineWidth = 2
    g.beginPath(); g.arc(pt.x, pt.y, 5, 0, Math.PI * 2); g.fill(); g.stroke()
  }
}
