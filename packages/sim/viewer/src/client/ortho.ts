/**
 * Geometry of the three-pane orthogonal viewer (pure, so it is unit-tested): volumes in world millimetres,
 * the plane each pane shows, pixel mapping, and the planning region of a slice prescription.
 *
 * World coordinates are mm along the phantom axes x, y, z (RAS: +x right, +y anterior, +z superior), with 0 at
 * the phantom centre. A pane shows the plane of one orientation: its u axis runs left to right and its v axis
 * bottom to top (see `SLICE_ORIENTATIONS`), so an axial pane has anterior at the top and the patient's right on the right.
 */
import { MAX_SLICES, slabCrop, slabIndex, SLICE_ORIENTATIONS, type PhantomAxis, type SliceOrientation } from '@pulseos/sim-protocol'

export type Point3 = [number, number, number]

/** A scalar volume, `data[(z * ny + y) * nx + x]`, with voxel `i` of an axis centred at `centre + (i + 0.5 - n / 2) * voxel`. */
export interface Volume {
  dims: [number, number, number]
  /** Voxel size in mm per axis. */
  voxel: [number, number, number]
  /** World position of the volume's centre in mm. */
  centre: Point3
  /** Applied slab locations can be uneven after snapping to the phantom grid. */
  planes?: { axis: PhantomAxis; positions: number[] }
  data: Float32Array
}

/** Nearest applied plane, with a midpoint assigned to the higher slice as for voxelIndex. */
export function nearestPlane(positions: number[], mm: number): number {
  return positions.reduce((best, p, i) => Math.abs(p - mm) <= Math.abs(positions[best]! - mm) ? i : best, 0)
}

/** Letters at the low and high end of each world axis. */
export const AXIS_ENDS: Record<PhantomAxis, [string, string]> = { 0: ['L', 'R'], 1: ['P', 'A'], 2: ['I', 'S'] }
export const AXIS_NAMES: Record<PhantomAxis, string> = { 0: 'x', 1: 'y', 2: 'z' }

/**
 * Index of the voxel holding a world position along one axis, clamped to the volume.
 * @param volume - the volume.
 * @param axis - world axis.
 * @param mm - world position.
 * @returns the voxel index.
 */
export function voxelIndex(volume: Volume, axis: PhantomAxis, mm: number): number {
  if (volume.planes?.axis === axis) return nearestPlane(volume.planes.positions, mm)
  const n = volume.dims[axis]
  return Math.min(n - 1, Math.max(0, Math.floor((mm - volume.centre[axis]) / volume.voxel[axis] + n / 2)))
}

/** World position of a voxel centre along one axis. */
export function voxelCentre(volume: Volume, axis: PhantomAxis, index: number): number {
  if (volume.planes?.axis === axis) return volume.planes.positions[index]!
  return volume.centre[axis] + (index + 0.5 - volume.dims[axis] / 2) * volume.voxel[axis]
}

/** World range `[low, high]` the volume covers along one axis. */
export function axisRange(volume: Volume, axis: PhantomAxis): [number, number] {
  if (volume.planes?.axis === axis) {
    const { positions } = volume.planes
    const half = volume.voxel[axis] / 2
    return [positions[0]! - half, positions.at(-1)! + half]
  }
  const half = volume.dims[axis] * volume.voxel[axis] / 2
  return [volume.centre[axis] - half, volume.centre[axis] + half]
}

/** Whether a world position along the axis lies inside the volume. */
export const inside = (volume: Volume, axis: PhantomAxis, mm: number): boolean => {
  const [low, high] = axisRange(volume, axis)
  return mm >= low && mm < high
}

/** The pixels of one pane: `width` columns along u, `height` rows, row 0 the highest v. NaN marks a pixel outside the volume. */
export interface Plane { width: number; height: number; values: Float32Array }

/**
 * The plane of an orientation through a world point.
 * @param volume - the volume.
 * @param orientation - pane orientation.
 * @param point - world point; only its coordinate along the pane normal matters.
 * @returns the plane, all NaN when the point lies outside the volume along the normal.
 */
export function planeOf(volume: Volume, orientation: SliceOrientation, point: Point3): Plane {
  const { normal, inPlane: [u, v] } = SLICE_ORIENTATIONS[orientation]
  const [nx, ny] = volume.dims
  const width = volume.dims[u]
  const height = volume.dims[v]
  const values = new Float32Array(width * height)
  if (!inside(volume, normal, point[normal])) return { width, height, values: values.fill(Number.NaN) }
  const k = voxelIndex(volume, normal, point[normal])
  const at: Point3 = [0, 0, 0]
  at[normal] = k
  for (let row = 0; row < height; row++) {
    at[v] = height - 1 - row
    for (let col = 0; col < width; col++) {
      at[u] = col
      values[row * width + col] = volume.data[(at[2] * ny + at[1]) * nx + at[0]]!
    }
  }
  return { width, height, values }
}

/**
 * Grey RGBA pixels of values through a window: `low` maps to black, `high` to white, NaN to transparent.
 * @param values - values.
 * @param window - `[low, high]`.
 * @returns `values.length * 4` bytes.
 */
export function windowed(values: Float32Array, [low, high]: [number, number]): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(values.length * 4)
  const span = high > low ? high - low : 1
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!
    if (Number.isNaN(value)) continue
    const g = Math.round((value - low) / span * 255)
    out[4 * i] = g
    out[4 * i + 1] = g
    out[4 * i + 2] = g
    out[4 * i + 3] = 255
  }
  return out
}

/**
 * A window covering the finite values: from the lowest to the 99.5th percentile (a few bright voxels do not wash out the rest).
 * @param data - values.
 * @returns `[low, high]`, `[0, 1]` without finite values.
 */
export function autoWindow(data: Float32Array): [number, number] {
  const finite = data.filter(Number.isFinite).toSorted()
  if (finite.length === 0) return [0, 1]
  const high = finite[Math.min(finite.length - 1, Math.floor(finite.length * 0.995))]!
  const low = finite[0]!
  return high > low ? [low, high] : [low, low + 1]
}

/**
 * Window/level after a drag: horizontal changes the width, vertical the level (dragging up brightens), both in
 * proportion to the volume's range.
 * @param window - window before the drag.
 * @param range - `[low, high]` of the volume, for scale.
 * @param dx - pixels right.
 * @param dy - pixels down.
 * @returns the new window.
 */
export function dragWindow([low, high]: [number, number], range: [number, number], dx: number, dy: number): [number, number] {
  const scale = (range[1] - range[0] || 1) / 300
  const width = Math.max(scale, high - low + dx * scale)
  const level = (low + high) / 2 + dy * scale
  return [level - width / 2, level + width / 2]
}

/** Where a pane draws its plane: the top-left pixel and the scale, mm per pixel the same on both axes. */
export interface PaneLayout { x0: number; y0: number; scale: number; width: number; height: number; orientation: SliceOrientation; uRange: [number, number]; vRange: [number, number] }

/**
 * Fit a pane's plane into a box at its physical aspect ratio, centred.
 * @param volume - the volume whose world extent the pane shows.
 * @param orientation - pane orientation.
 * @param box - pane size in pixels.
 * @param zoom - magnification (1 fits the box).
 * @returns the layout.
 */
export function paneLayout(volume: Volume, orientation: SliceOrientation, box: { width: number; height: number }, zoom = 1): PaneLayout {
  const { inPlane: [u, v] } = SLICE_ORIENTATIONS[orientation]
  const uRange = axisRange(volume, u)
  const vRange = axisRange(volume, v)
  const scale = Math.max(1e-6, Math.min(box.width / (uRange[1] - uRange[0]), box.height / (vRange[1] - vRange[0])) * zoom)
  const width = (uRange[1] - uRange[0]) * scale
  const height = (vRange[1] - vRange[0]) * scale
  return { x0: (box.width - width) / 2, y0: (box.height - height) / 2, scale, width, height, orientation, uRange, vRange }
}

/** Pixel of a world `[u, v]` in a pane. */
export function toPixel(layout: PaneLayout, [u, v]: [number, number]): { x: number; y: number } {
  return { x: layout.x0 + (u - layout.uRange[0]) * layout.scale, y: layout.y0 + (layout.vRange[1] - v) * layout.scale }
}

/** World `[u, v]` of a pixel in a pane. */
export function fromPixel(layout: PaneLayout, { x, y }: { x: number; y: number }): [number, number] {
  return [layout.uRange[0] + (x - layout.x0) / layout.scale, layout.vRange[1] - (y - layout.y0) / layout.scale]
}

/**
 * The world point under a pixel of a pane: the pane's in-plane coordinates, and the cursor's along its normal.
 * @param layout - pane layout.
 * @param pixel - pixel in the pane.
 * @param cursor - the current cursor.
 * @returns the point.
 */
export function pointAt(layout: PaneLayout, pixel: { x: number; y: number }, cursor: Point3): Point3 {
  const { inPlane: [u, v] } = SLICE_ORIENTATIONS[layout.orientation]
  const [pu, pv] = fromPixel(layout, pixel)
  const point: Point3 = [...cursor]
  point[u] = pu
  point[v] = pv
  return point
}

/**
 * Move a point one voxel along a pane's normal (a wheel step), staying inside the volume.
 * @param volume - the volume.
 * @param orientation - pane orientation.
 * @param point - current point.
 * @param steps - voxels; positive towards the high end.
 * @returns the point at the centre of the voxel reached.
 */
export function stepNormal(volume: Volume, orientation: SliceOrientation, point: Point3, steps: number): Point3 {
  const { normal } = SLICE_ORIENTATIONS[orientation]
  const next: Point3 = [...point]
  next[normal] = voxelCentre(volume, normal, Math.min(volume.dims[normal] - 1, Math.max(0, voxelIndex(volume, normal, point[normal]) + steps)))
  return next
}

/** A slice prescription with every default filled in, in mm. */
export interface Prescription {
  orientation: SliceOrientation
  /** Centre of the stack along the normal. */
  position: number
  fov: [number, number]
  offset: [number, number]
  slices: number
  spacing: number
  /** Thickness of one slab (the phantom's voxel size along the normal). */
  thickness: number
}

/** An axis-aligned box in world mm. */
export interface Region { min: Point3; max: Point3 }

/**
 * The centre of each slab of a prescription along its normal.
 * @param p - the prescription.
 * @returns positions in increasing order.
 */
export function slicePositions(p: Pick<Prescription, 'position' | 'slices' | 'spacing'>): number[] {
  return Array.from({ length: p.slices }, (_, i) => p.position + (i - (p.slices - 1) / 2) * p.spacing)
}

/**
 * The box a prescription simulates: the in-plane region and, along the normal, from the first slab's low face to the last one's high face.
 * @param p - the prescription.
 * @returns the box.
 */
export function regionOf(p: Prescription): Region {
  const { normal, inPlane: [u, v] } = SLICE_ORIENTATIONS[p.orientation]
  const min: Point3 = [0, 0, 0]
  const max: Point3 = [0, 0, 0]
  const depth = (p.slices - 1) * p.spacing + p.thickness
  min[u] = p.offset[0] - p.fov[0] / 2
  max[u] = p.offset[0] + p.fov[0] / 2
  min[v] = p.offset[1] - p.fov[1] / 2
  max[v] = p.offset[1] + p.fov[1] / 2
  min[normal] = p.position - depth / 2
  max[normal] = p.position + depth / 2
  return { min, max }
}

/** The region the engines will actually cut, including voxel rounding and clamping at the phantom edge. */
export function previewSlabs(p: Prescription, volume: Volume) {
  const { normal, inPlane: [u, v] } = SLICE_ORIENTATIONS[p.orientation]
  const x = slabCrop(volume.dims[u], volume.voxel[u], p.fov[0], p.offset[0])
  const y = slabCrop(volume.dims[v], volume.voxel[v], p.fov[1], p.offset[1])
  const n = volume.dims[normal]
  const wanted = slicePositions(p)
  const outside = wanted.some(mm => Math.abs(mm) > n * p.thickness / 2)
  const positions = outside ? wanted : wanted.map(mm => (slabIndex(n, p.thickness, mm) + 0.5 - n / 2) * p.thickness)
  const region = regionOf(p)
  region.min[u] = x.offset - x.size / 2
  region.max[u] = x.offset + x.size / 2
  region.min[v] = y.offset - y.size / 2
  region.max[v] = y.offset + y.size / 2
  region.min[normal] = positions[0]! - p.thickness / 2
  region.max[normal] = positions.at(-1)! + p.thickness / 2
  const warning = outside ? 'Slice outside the phantom. Move the stack or reduce the slice count.'
    : p.spacing <= 0 || p.fov.some(side => side <= 0) ? 'FOV and spacing must be positive.'
      : new Set(positions).size < positions.length ? 'Some slices sample the same voxel plane. Increase the spacing.' : null
  return { region, positions, warning }
}

/** Which part of a region's outline a drag holds: the inside (move), or edges named by their pane side. */
export type Handle = 'move' | { left?: true; right?: true; top?: true; bottom?: true }

/**
 * What a pixel grabs of a region drawn in a pane: an edge or corner within `tolerance` pixels, else the inside, else nothing.
 * @param layout - pane layout.
 * @param region - the region.
 * @param pixel - pointer position in the pane.
 * @param tolerance - grab distance in pixels.
 * @returns the handle, or undefined outside.
 */
export function hitRegion(layout: PaneLayout, region: Region, pixel: { x: number; y: number }, tolerance = 5): Handle | undefined {
  const { inPlane: [u, v] } = SLICE_ORIENTATIONS[layout.orientation]
  const a = toPixel(layout, [region.min[u], region.max[v]])
  const b = toPixel(layout, [region.max[u], region.min[v]])
  if (pixel.x < a.x - tolerance || pixel.x > b.x + tolerance || pixel.y < a.y - tolerance || pixel.y > b.y + tolerance) return undefined
  const edges: { left?: true; right?: true; top?: true; bottom?: true } = {}
  if (Math.abs(pixel.x - a.x) <= tolerance) edges.left = true
  else if (Math.abs(pixel.x - b.x) <= tolerance) edges.right = true
  if (Math.abs(pixel.y - a.y) <= tolerance) edges.top = true
  else if (Math.abs(pixel.y - b.y) <= tolerance) edges.bottom = true
  return Object.keys(edges).length > 0 ? edges : 'move'
}

/**
 * The prescription after dragging a handle of its region in a pane by a world distance. Moving shifts the region;
 * an in-plane edge of the prescription resizes the fov (keeping the opposite edge); an edge along its normal adds or
 * removes slices at the prescription's spacing. The result stays inside `bounds` and keeps at least one voxel.
 * @param p - prescription when the drag started.
 * @param pane - orientation of the pane dragged in.
 * @param handle - what was grabbed.
 * @param delta - world `[du, dv]` of the drag in the pane's axes.
 * @param bounds - the phantom's box.
 * @returns the new prescription.
 */
export function dragPrescription(p: Prescription, pane: SliceOrientation, handle: Handle, delta: [number, number], bounds: Region): Prescription {
  const { normal, inPlane } = SLICE_ORIENTATIONS[p.orientation]
  const { inPlane: [pu, pv] } = SLICE_ORIENTATIONS[pane]
  const region = regionOf(p)
  const min: Point3 = [...region.min]
  const max: Point3 = [...region.max]
  const shift = (axis: PhantomAxis, d: number) => {
    const moved = Math.min(Math.max(d, bounds.min[axis] - min[axis]), bounds.max[axis] - max[axis])
    min[axis] += moved
    max[axis] += moved
  }
  if (handle === 'move') {
    shift(pu, delta[0])
    shift(pv, delta[1])
  } else {
    const floor = (axis: PhantomAxis) => (axis === normal ? p.thickness : 1)
    if (handle.left) min[pu] = Math.min(Math.max(min[pu] + delta[0], bounds.min[pu]), max[pu] - floor(pu))
    if (handle.right) max[pu] = Math.max(Math.min(max[pu] + delta[0], bounds.max[pu]), min[pu] + floor(pu))
    if (handle.bottom) min[pv] = Math.min(Math.max(min[pv] + delta[1], bounds.min[pv]), max[pv] - floor(pv))
    if (handle.top) max[pv] = Math.max(Math.min(max[pv] + delta[1], bounds.max[pv]), min[pv] + floor(pv))
  }
  const centre = (axis: PhantomAxis) => (min[axis] + max[axis]) / 2
  const size = (axis: PhantomAxis) => max[axis] - min[axis]
  let slices = p.slices
  if (handle !== 'move' && p.spacing > 0) {
    const low = (pu === normal && handle.left) || (pv === normal && handle.bottom)
    const high = (pu === normal && handle.right) || (pv === normal && handle.top)
    if (low || high) {
      // Quantize the moving edge only. Rounding the centre too would shift the fixed slice.
      const room = low ? max[normal] - bounds.min[normal] : bounds.max[normal] - min[normal]
      const limit = 1 + Math.floor((room - p.thickness) / p.spacing + 1e-6)
      slices = Math.max(1, Math.min(MAX_SLICES, limit, 1 + Math.round((size(normal) - p.thickness) / p.spacing)))
      const depth = p.thickness + (slices - 1) * p.spacing
      if (low) min[normal] = max[normal] - depth
      else max[normal] = min[normal] + depth
    }
  }
  return {
    ...p,
    position: centre(normal),
    fov: [size(inPlane[0]), size(inPlane[1])],
    offset: [centre(inPlane[0]), centre(inPlane[1])],
    slices,
  }
}

/** The geometry of a multi-slice result: the slices the engine applied and the image grid. */
export interface StackGeometry {
  slice: { orientation: SliceOrientation; position: number; thickness: number; offset?: [number, number]; spacing?: number; positions?: number[] }
  /** Image size in voxels and its field of view in metres, along u and v. */
  grid: { nx: number; ny: number; fov: [number, number] }
}

/** Preserve valid cursor coordinates when moving between the plan and result tabs. */
export function stackCursor({ slice, grid }: StackGeometry, cursor: Point3 | null): Point3 {
  const { normal, inPlane } = SLICE_ORIENTATIONS[slice.orientation]
  const at: Point3 = [0, 0, 0]
  inPlane.forEach((axis, i) => {
    const centre = slice.offset?.[i] ?? 0
    const half = grid.fov[i]! * 500
    const mm = cursor?.[axis] ?? centre
    at[axis] = mm >= centre - half && mm < centre + half ? mm : centre
  })
  const positions = slice.positions ?? [slice.position]
  const half = (slice.spacing ?? slice.thickness) / 2
  const mm = cursor?.[normal] ?? slice.position
  at[normal] = mm >= positions[0]! - half && mm < positions.at(-1)! + half ? mm : slice.position
  return at
}

/**
 * A stack of slice images as a volume in world coordinates, so the three panes show it like the phantom: the image
 * columns run along the slices' u axis, rows along v (row 0 is +v), and the slices along the normal, centred where
 * the engine cut them.
 * @param stack - `[S, ny, nx]` values, row-major.
 * @param count - S.
 * @param geometry - applied slices and image grid.
 * @returns the volume.
 */
export function stackVolume(stack: Float32Array, count: number, { slice, grid }: StackGeometry): Volume {
  const { normal, inPlane: [u, v] } = SLICE_ORIENTATIONS[slice.orientation]
  const dims: Point3 = [0, 0, 0]
  const voxel: Point3 = [0, 0, 0]
  const centre: Point3 = [0, 0, 0]
  dims[u] = grid.nx
  dims[v] = grid.ny
  dims[normal] = count
  voxel[u] = grid.fov[0] * 1e3 / grid.nx
  voxel[v] = grid.fov[1] * 1e3 / grid.ny
  voxel[normal] = slice.spacing ?? slice.thickness
  centre[u] = slice.offset?.[0] ?? 0
  centre[v] = slice.offset?.[1] ?? 0
  centre[normal] = slice.position
  const data = new Float32Array(grid.nx * grid.ny * count)
  const at: Point3 = [0, 0, 0]
  for (let s = 0; s < count; s++) {
    at[normal] = s
    for (let row = 0; row < grid.ny; row++) {
      at[v] = grid.ny - 1 - row
      for (let col = 0; col < grid.nx; col++) {
        at[u] = col
        data[(at[2] * dims[1] + at[1]) * dims[0] + at[0]] = stack[(s * grid.ny + row) * grid.nx + col]!
      }
    }
  }
  const volume: Volume = { dims, voxel, centre, data }
  if (slice.positions?.length === count) volume.planes = { axis: normal, positions: slice.positions }
  return volume
}
