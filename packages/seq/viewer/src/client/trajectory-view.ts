/**
 * Pure geometry of the k-space trajectory plot: the camera (pan, zoom and, in 3D, rotation), the
 * projection of k-space points to canvas pixels, hit testing and the play-mode reveal.
 */
import type { ReadoutTrajectory, Trajectory } from '@pulseos/seq-protocol'
import { matchesSelection } from './store.ts'

/** `2d` plots kx against ky; `3d` rotates (kx, ky, kz) in an orthographic view. */
export type TrajectoryMode = '2d' | '3d'

/**
 * View state. The projected plane coordinate (u, v) at the canvas centre is (cx, cy); `scale` is
 * pixels per 1/m. In 3D, k is turned by `yaw` about kz and then by `pitch` about the screen's
 * horizontal axis; yaw = pitch = 0 looks down kz like the 2D view.
 */
export interface Camera {
  mode: TrajectoryMode
  cx: number
  cy: number
  scale: number
  yaw: number
  pitch: number
}

/** Canvas size in CSS pixels. */
export interface Size { width: number; height: number }

const DEFAULT_YAW = -0.6
const DEFAULT_PITCH = 0.9
const MIN_SCALE = 1e-4
const MAX_SCALE = 1e5

/**
 * A camera showing the whole trajectory with a 10% margin.
 * @param trajectory - computed trajectory.
 * @param size - canvas size.
 * @param mode - 2D or 3D.
 * @returns the fitted camera; 3D starts tilted so kz is visible.
 */
export function fitCamera(trajectory: Pick<Trajectory, 'extent'>, size: Size, mode: TrajectoryMode): Camera {
  const { kx, ky, kz } = trajectory.extent
  // In 3D the bounding sphere stays inside the canvas under any rotation.
  const radius = mode === '3d' ? Math.hypot(kx, ky, kz) : Math.max(kx, ky)
  const half = Math.max(1, Math.min(size.width, size.height) / 2)
  const scale = radius > 0 ? (0.9 * half) / radius : 1
  return { mode, cx: 0, cy: 0, scale, yaw: mode === '3d' ? DEFAULT_YAW : 0, pitch: mode === '3d' ? DEFAULT_PITCH : 0 }
}

/**
 * Project a k-space point onto the camera's plane.
 * @param camera - view state.
 * @param kx - 1/m.
 * @param ky - 1/m.
 * @param kz - 1/m.
 * @returns plane coordinates (u right, v up) and depth (towards the viewer), in 1/m.
 */
export function project(camera: Camera, kx: number, ky: number, kz: number): { u: number; v: number; depth: number } {
  if (camera.mode === '2d') return { u: kx, v: ky, depth: 0 }
  const cy = Math.cos(camera.yaw)
  const sy = Math.sin(camera.yaw)
  const x = cy * kx - sy * ky
  const y = sy * kx + cy * ky
  const cp = Math.cos(camera.pitch)
  const sp = Math.sin(camera.pitch)
  return { u: x, v: cp * y - sp * kz, depth: sp * y + cp * kz }
}

/**
 * Canvas pixel of a plane coordinate.
 * @param camera - view state.
 * @param size - canvas size.
 * @param u - plane u (1/m).
 * @param v - plane v (1/m).
 * @returns x right and y down, in CSS pixels.
 */
export function toScreen(camera: Camera, size: Size, u: number, v: number): { x: number; y: number } {
  return { x: size.width / 2 + (u - camera.cx) * camera.scale, y: size.height / 2 - (v - camera.cy) * camera.scale }
}

/**
 * Plane coordinate under a canvas pixel.
 * @param camera - view state.
 * @param size - canvas size.
 * @param x - CSS pixels from the left.
 * @param y - CSS pixels from the top.
 * @returns plane coordinates (1/m).
 */
export function fromScreen(camera: Camera, size: Size, x: number, y: number): { u: number; v: number } {
  return { u: camera.cx + (x - size.width / 2) / camera.scale, v: camera.cy - (y - size.height / 2) / camera.scale }
}

/**
 * Zoom by `factor` keeping the point under (x, y) fixed.
 * @param camera - view state.
 * @param size - canvas size.
 * @param factor - > 1 zooms in.
 * @param x - anchor, CSS pixels.
 * @param y - anchor, CSS pixels.
 * @returns the new camera.
 */
export function zoomAt(camera: Camera, size: Size, factor: number, x: number, y: number): Camera {
  const anchor = fromScreen(camera, size, x, y)
  const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, camera.scale * factor))
  return { ...camera, scale, cx: anchor.u - (x - size.width / 2) / scale, cy: anchor.v + (y - size.height / 2) / scale }
}

/**
 * Move the view with the pointer: content follows a drag of (dx, dy) pixels.
 * @param camera - view state.
 * @param dx - pixels right.
 * @param dy - pixels down.
 * @returns the new camera.
 */
export function pan(camera: Camera, dx: number, dy: number): Camera {
  return { ...camera, cx: camera.cx - dx / camera.scale, cy: camera.cy + dy / camera.scale }
}

/**
 * Turn the 3D view by a drag of (dx, dy) pixels; pitch stays within ±90°. A 2D camera is unchanged.
 * @param camera - view state.
 * @param dx - pixels right (yaw).
 * @param dy - pixels down (pitch).
 * @returns the new camera.
 */
export function rotate(camera: Camera, dx: number, dy: number): Camera {
  if (camera.mode === '2d') return camera
  const pitch = Math.min(Math.PI / 2, Math.max(-Math.PI / 2, camera.pitch + dy * 0.01))
  return { ...camera, yaw: camera.yaw + dx * 0.01, pitch }
}

/**
 * Indices of the readouts a focus ID selects (an ADC instance, its role-level ID, or its block).
 * @param trajectory - computed trajectory.
 * @param focus - element ID, or null for none.
 * @returns readout indices in acquisition order.
 */
export function focusedReadouts(trajectory: Pick<Trajectory, 'readouts'>, focus: string | null): number[] {
  if (focus === null) return []
  const out: number[] = []
  trajectory.readouts.forEach((readout, i) => { if (matchesSelection(focus, readout.id)) out.push(i) })
  return out
}

/**
 * Nearest readout to a canvas pixel.
 * @param trajectory - computed trajectory.
 * @param camera - view state.
 * @param size - canvas size.
 * @param x - CSS pixels.
 * @param y - CSS pixels.
 * @param radius - largest accepted distance in pixels.
 * @returns the readout index and sample, or null when no sample is within `radius`.
 */
export function hitReadout(trajectory: Pick<Trajectory, 'readouts'>, camera: Camera, size: Size, x: number, y: number, radius = 6): { readout: number; sample: number } | null {
  let best: { readout: number; sample: number } | null = null
  let bestD = radius * radius
  trajectory.readouts.forEach((r, i) => {
    for (let s = 0; s < r.kx.length; s++) {
      const p = project(camera, r.kx[s]!, r.ky[s]!, r.kz[s]!)
      const q = toScreen(camera, size, p.u, p.v)
      const d = (q.x - x) ** 2 + (q.y - y) ** 2
      if (d <= bestD) { bestD = d; best = { readout: i, sample: s } }
    }
  })
  return best
}

/**
 * The readout to step to from the focused one. From a focus on several readouts (or none) the
 * first step lands on the first of them going forward, or the last going back.
 * @param trajectory - computed trajectory.
 * @param focus - current focus ID.
 * @param delta - +1 next, -1 previous.
 * @returns the readout's instance ID, or null when there are no readouts.
 */
export function stepReadout(trajectory: Pick<Trajectory, 'readouts'>, focus: string | null, delta: number): string | null {
  const n = trajectory.readouts.length
  if (n === 0) return null
  const current = focusedReadouts(trajectory, focus)
  // Without a single focused readout, step into the focused group (or all readouts) from its near end.
  if (current.length !== 1) {
    const group = current.length === 0 ? [0, n - 1] : [current[0]!, current.at(-1)!]
    return trajectory.readouts[delta > 0 ? group[0]! : group[1]!]!.id
  }
  return trajectory.readouts[Math.min(n - 1, Math.max(0, current[0]! + delta))]!.id
}

/** Which readouts play mode animates. */
export type PlayScope = 'focused' | 'all'

/**
 * Readouts in the play scope: the focused ones, or every readout when there is no focus.
 * @param trajectory - computed trajectory.
 * @param focus - focus ID.
 * @param scope - focused or all.
 * @returns readout indices in acquisition order.
 */
export function playReadouts(trajectory: Pick<Trajectory, 'readouts'>, focus: string | null, scope: PlayScope): number[] {
  const focused = focusedReadouts(trajectory, focus)
  return scope === 'all' || focused.length === 0 ? trajectory.readouts.map((_, i) => i) : focused
}

/**
 * How many samples of each played readout are revealed at a play position. Readouts play one after
 * another in acquisition order, without the dead time between them.
 * @param readouts - all readouts.
 * @param played - indices in the play scope.
 * @param position - samples played so far, from 0 to the scope's total.
 * @returns revealed sample counts by readout index, and the last revealed sample (null before the first).
 */
export function reveal(readouts: readonly Pick<ReadoutTrajectory, 'kx'>[], played: readonly number[], position: number): { shown: Map<number, number>; current: { readout: number; sample: number } | null } {
  const shown = new Map<number, number>()
  let left = Math.max(0, Math.floor(position))
  let current: { readout: number; sample: number } | null = null
  for (const i of played) {
    const take = Math.min(readouts[i]!.kx.length, left)
    shown.set(i, take)
    if (take > 0) current = { readout: i, sample: take - 1 }
    left -= take
  }
  return { shown, current }
}

/**
 * Tick step for an axis spanning `span` 1/m with about `target` ticks (1-2-5 steps).
 * @param span - visible range.
 * @param target - wanted tick count.
 * @returns the step.
 */
export function tickStep(span: number, target: number): number {
  const raw = Math.max(span, 1e-12) / Math.max(1, target)
  const power = 10 ** Math.floor(Math.log10(raw))
  return [1, 2, 5, 10].map(m => m * power).find(s => s >= raw) ?? 10 * power
}
