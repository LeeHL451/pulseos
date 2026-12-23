/** Pixel and trace computations for the Simulation page (pure, so they are unit-tested). */
import type { PartArray } from './store.ts'

/** Colors the canvases draw with. */
export interface Palette { bg: string; line: string; text: string; muted: string; trace: string; accent: string; centre: string }

export const DARK: Palette = { bg: '#0d1015', line: '#242b36', text: '#e4e8ef', muted: '#8a94a6', trace: '#cbd5e1', accent: '#ff5cc8', centre: '#f2c14e' }
export const LIGHT: Palette = { bg: '#fbfcfd', line: '#e1e5ec', text: '#18202b', muted: '#5b6474', trace: '#475569', accent: '#d0219c', centre: '#b7791f' }

export type PixelMode = 'magnitude' | 'phase' | 'log'

/**
 * RGBA pixels of a complex array: magnitude (linear, scaled to the maximum), log magnitude
 * (k-space), or phase (grey from -pi to pi, masked to black below 5% of the peak magnitude).
 * @param array - decoded complex array.
 * @param mode - mapping.
 * @returns `rows * cols * 4` bytes.
 */
export function pixels(array: PartArray, mode: PixelMode, [low, high]: [number, number] = [0, 1]): Uint8ClampedArray {
  const n = array.rows * array.cols
  const out = new Uint8ClampedArray(n * 4)
  const mag = new Float32Array(n)
  let peak = 0
  for (let i = 0; i < n; i++) {
    const m = Math.hypot(array.data[2 * i]!, array.data[2 * i + 1]!)
    mag[i] = m
    if (m > peak) peak = m
  }
  const logScale = Math.log1p(1e4)
  for (let i = 0; i < n; i++) {
    let v: number
    if (peak === 0) v = 0
    else if (mode === 'magnitude') v = mag[i]! / peak
    else if (mode === 'log') v = Math.log1p(1e4 * mag[i]! / peak) / logScale
    else v = mag[i]! < 0.05 * peak ? 0 : (Math.atan2(array.data[2 * i + 1]!, array.data[2 * i]!) + Math.PI) / (2 * Math.PI)
    const masked = peak === 0 || (mode === 'phase' && mag[i]! < 0.05 * peak)
    const g = masked ? 0 : Math.round((v - low) / (high - low) * 255)
    out[4 * i] = g
    out[4 * i + 1] = g
    out[4 * i + 2] = g
    out[4 * i + 3] = 255
  }
  return out
}

/**
 * Per-line magnitude envelope of the ADC signal, decimated to at most `width` columns.
 * @param signal - `[adc, samples]` complex array.
 * @param width - columns available.
 * @returns per column the max magnitude, and the overall peak.
 */
export function signalEnvelope(signal: PartArray, width: number): { columns: Float32Array; peak: number } {
  const total = signal.rows * signal.cols
  const count = Math.max(1, Math.min(width, total))
  const columns = new Float32Array(count)
  let peak = 0
  for (let i = 0; i < total; i++) {
    const m = Math.hypot(signal.data[2 * i]!, signal.data[2 * i + 1]!)
    const c = Math.min(count - 1, Math.floor(i * count / total))
    if (m > columns[c]!) columns[c] = m
    if (m > peak) peak = m
  }
  return { columns, peak }
}

/**
 * Peak magnitude of one ADC line.
 * @param signal - `[adc, samples]` complex array.
 * @param line - ADC index.
 * @returns the peak.
 */
export function linePeak(signal: PartArray, line: number): number {
  let peak = 0
  for (let s = 0; s < signal.cols; s++) {
    const i = line * signal.cols + s
    peak = Math.max(peak, Math.hypot(signal.data[2 * i]!, signal.data[2 * i + 1]!))
  }
  return peak
}

/** A Z-spectrum in acquisition order; `asym` is NaN where MTRasym is not defined. */
export interface Spectrum { offsets: Float32Array; z: Float32Array; asym: Float32Array }

/**
 * The rows of a stored `spectrum` part.
 * @param array - `[3, n]` float32 array: offset (ppm), Z, MTRasym.
 * @returns the three rows.
 */
export function spectrumOf(array: PartArray): Spectrum {
  if (array.rows !== 3) throw new Error(`a spectrum part has 3 rows, got ${array.rows}`)
  const n = array.cols
  return { offsets: array.data.subarray(0, n), z: array.data.subarray(n, 2 * n), asym: array.data.subarray(2 * n, 3 * n) }
}

export type SpectrumCurve = 'z' | 'asym'

/**
 * MTRasym of a spectrum: Z(-ppm) - Z(+ppm) at each offset >= 0 whose mirror was measured, else NaN.
 * @param offsets - offsets in ppm.
 * @param z - Z at each offset.
 * @returns MTRasym per offset.
 */
export function mtrAsym(offsets: Float32Array, z: Float32Array): Float32Array {
  const asym = new Float32Array(offsets.length).fill(Number.NaN)
  offsets.forEach((ppm, i) => {
    if (ppm < 0) return
    const mirror = offsets.findIndex(other => Math.abs(other + ppm) < 1e-6)
    if (mirror >= 0) asym[i] = z[mirror]! - z[i]!
  })
  return asym
}

/** The per-tissue parts of a spectral run on a phantom with tissue maps. */
export interface TissueSpectra {
  /** Z per tissue, `[T, n]`, offsets as in the run's spectrum. */
  tissues: PartArray
  /** Proton-density-weighted tissue fractions, `[T, nz, ny, nx]`. */
  maps: PartArray
}

/**
 * Grid size of the maps: `[nx, ny, nz]` from the `[T, nz, ny, nx]` shape. Not tied to an
 * orientation: a one-slice result is `[T, 1, nv, nu]`, so nx is u, ny is v and nz is 1.
 */
export function mapDims(parts: TissueSpectra): [number, number, number] {
  const shape = parts.maps.shape ?? []
  if (shape.length !== 4) throw new Error(`a maps part has 4 axes, got ${shape.length}`)
  return [shape[3]!, shape[2]!, shape[1]!]
}

/**
 * The tissue weights of one voxel.
 * @param parts - tissue parts.
 * @param voxel - `[x, y, z]` indices.
 * @returns the weight per tissue (proton density times fraction).
 */
export function voxelWeights(parts: TissueSpectra, [x, y, z]: [number, number, number]): number[] {
  const [nx, ny, nz] = mapDims(parts)
  const count = parts.tissues.rows
  return Array.from({ length: count }, (_, t) => parts.maps.data[((t * nz + z) * ny + y) * nx + x]!)
}

/**
 * The Z-spectrum of one voxel: its tissues' spectra mixed by their weights in the voxel.
 * @param spectrum - the run's reported spectrum (for the offsets).
 * @param parts - tissue parts.
 * @param voxel - `[x, y, z]` indices.
 * @returns the voxel's spectrum, or undefined for a voxel without proton density.
 */
export function voxelSpectrum(spectrum: Spectrum, parts: TissueSpectra, voxel: [number, number, number]): Spectrum | undefined {
  const weights = voxelWeights(parts, voxel)
  const total = weights.reduce((a, b) => a + b, 0)
  if (!(total > 1e-6)) return undefined
  const n = spectrum.offsets.length
  const z = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let sum = 0
    weights.forEach((w, t) => { sum += w * parts.tissues.data[t * n + i]! })
    z[i] = sum / total
  }
  return { offsets: spectrum.offsets, z, asym: mtrAsym(spectrum.offsets, z) }
}

/** One slice (the z index of the maps) of a CEST map: Z (or MTRasym) per voxel at one offset, NaN outside the object. */
export interface CestMap { nx: number; ny: number; values: Float32Array; range: [number, number] }

/**
 * Z at one offset (or MTRasym at it) for every voxel of one slice of the maps.
 * @param spectrum - the run's reported spectrum.
 * @param parts - tissue parts.
 * @param slice - z index.
 * @param offset - index of the offset in acquisition order.
 * @param curve - `z`, or `asym` (Z(-ppm) - Z(+ppm), NaN when the mirror was not measured).
 * @returns the map and its finite value range.
 */
export function cestMap(spectrum: Spectrum, parts: TissueSpectra, slice: number, offset: number, curve: SpectrumCurve): CestMap {
  const [nx, ny, nz] = mapDims(parts)
  const n = spectrum.offsets.length
  const count = parts.tissues.rows
  const ppm = spectrum.offsets[offset]!
  const mirror = curve === 'asym' ? spectrum.offsets.findIndex(other => Math.abs(other + ppm) < 1e-6) : -1
  // Per tissue, the value this map shows; a voxel mixes them like its spectrum.
  const perTissue = Array.from({ length: count }, (_, t) => {
    const at = parts.tissues.data[t * n + offset]!
    return curve === 'z' ? at : mirror >= 0 && ppm >= 0 ? parts.tissues.data[t * n + mirror]! - at : Number.NaN
  })
  const values = new Float32Array(nx * ny).fill(Number.NaN)
  let low = Infinity
  let high = -Infinity
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      let total = 0
      let sum = 0
      for (let t = 0; t < count; t++) {
        const w = parts.maps.data[((t * nz + slice) * ny + y) * nx + x]!
        total += w
        sum += w * perTissue[t]!
      }
      if (total > 0.05 && Number.isFinite(sum)) {
        const value = sum / total
        values[y * nx + x] = value
        low = Math.min(low, value)
        high = Math.max(high, value)
      }
    }
  }
  return { nx, ny, values, range: low <= high ? [low, high] : [0, 1] }
}

/**
 * The slice (z index of the maps) with the most weight in the given tissues: a default slice through the brain of a whole-volume result.
 * @param parts - tissue parts.
 * @param tissues - indices of the tissues to weigh; all when empty.
 * @returns the z index.
 */
export function busiestSlice(parts: TissueSpectra, tissues: number[]): number {
  const [nx, ny, nz] = mapDims(parts)
  const chosen = tissues.length > 0 ? tissues : Array.from({ length: parts.tissues.rows }, (_, t) => t)
  let best = 0
  let bestWeight = -1
  for (let z = 0; z < nz; z++) {
    let weight = 0
    for (const t of chosen) {
      const start = (t * nz + z) * ny * nx
      for (let i = start; i < start + nx * ny; i++) weight += parts.maps.data[i]!
    }
    if (weight > bestWeight) {
      best = z
      bestWeight = weight
    }
  }
  return best
}

/**
 * The largest box of a given aspect ratio that fits in an available box.
 * @param avail - available width and height in pixels.
 * @param aspect - width over height of the picture.
 * @returns whole-pixel width and height.
 */
export function fitAspect(avail: { width: number; height: number }, aspect: number): { width: number; height: number } {
  const width = Math.floor(Math.max(0, Math.min(avail.width, avail.height * aspect)))
  return { width, height: Math.floor(width / aspect) }
}

/**
 * The voxel of a map under a point of its canvas; row 0 of the map is drawn at the bottom.
 * @param map - the map's grid size.
 * @param point - pixel position inside the canvas.
 * @param canvas - canvas size in pixels.
 * @returns the `[x, y]` voxel, or undefined outside the canvas.
 */
export function voxelAtPoint(map: { nx: number; ny: number }, point: { x: number; y: number }, canvas: { width: number; height: number }): [number, number] | undefined {
  const x = Math.floor(point.x / canvas.width * map.nx)
  const y = map.ny - 1 - Math.floor(point.y / canvas.height * map.ny)
  return x < 0 || y < 0 || x >= map.nx || y >= map.ny ? undefined : [x, y]
}

/** One plotted point: its pixel position, its values, and its index in acquisition order. */
export interface TracePoint { x: number; y: number; ppm: number; value: number; index: number }

/** A curve laid out in a plot box, with the axis ranges it was scaled to. */
export interface SpectrumTrace { points: TracePoint[]; ppm: [number, number]; value: [number, number] }

/**
 * Lay out one curve of a spectrum: points ordered from the highest offset to the lowest, with the
 * highest on the left (the CEST convention). Z is scaled from 0 to at least 1; MTRasym to its own
 * range around 0. Undefined (NaN) values are left out.
 * @param spectrum - the spectrum.
 * @param curve - `z` or `asym`.
 * @param box - plot width and height in pixels.
 * @returns points and axis ranges.
 */
export function spectrumTrace(spectrum: Spectrum, curve: SpectrumCurve, box: { width: number; height: number }): SpectrumTrace {
  const values = curve === 'z' ? spectrum.z : spectrum.asym
  const kept = [...spectrum.offsets.keys()].filter(i => !Number.isNaN(values[i]!)).toSorted((a, b) => spectrum.offsets[b]! - spectrum.offsets[a]!)
  if (kept.length === 0) return { points: [], ppm: [0, 0], value: [0, 0] }
  const ppm: [number, number] = [spectrum.offsets[kept.at(-1)!]!, spectrum.offsets[kept[0]!]!]
  let low = 0
  let high = curve === 'z' ? 1 : 0
  for (const i of kept) {
    low = Math.min(low, values[i]!)
    high = Math.max(high, values[i]!)
  }
  if (curve === 'asym') {
    const pad = Math.max((high - low) * 0.1, 0.001)
    low -= pad
    high += pad
  }
  const span = ppm[1] - ppm[0]
  const points = kept.map(i => ({
    x: span === 0 ? box.width / 2 : (ppm[1] - spectrum.offsets[i]!) / span * box.width,
    y: box.height - (values[i]! - low) / (high - low) * box.height,
    ppm: spectrum.offsets[i]!, value: values[i]!, index: i,
  }))
  return { points, ppm, value: [low, high] }
}

/**
 * Format a number for labels with 3 significant digits.
 * @param value - number.
 * @returns text.
 */
export function num(value: number): string {
  if (value === 0) return '0'
  return Math.abs(value) >= 1e4 || Math.abs(value) < 1e-2 ? value.toExponential(2) : Number(value.toPrecision(3)).toString()
}

/**
 * One slice of a stacked complex part (`[S, rows, cols]`, a result of several slices) as a 2D part; a 2D part is returned as it is.
 * @param array - decoded part.
 * @param index - slice index.
 * @returns the slice.
 */
export function sliceOf(array: PartArray, index: number): PartArray {
  const shape = array.shape ?? [array.rows, array.cols]
  if (shape.length < 3) return array
  const [count, rows, cols] = shape as [number, number, number]
  const s = Math.min(count - 1, Math.max(0, index))
  return { rows, cols, shape: [rows, cols], data: array.data.subarray(2 * s * rows * cols, 2 * (s + 1) * rows * cols) }
}

/**
 * Magnitude, or phase masked to NaN below 5% of the peak magnitude, of a complex array.
 * @param array - interleaved re/im values.
 * @param phase - phase instead of magnitude.
 * @returns one value per element.
 */
export function complexValues(array: Float32Array, phase: boolean): Float32Array {
  const n = array.length / 2
  const out = new Float32Array(n)
  let peak = 0
  for (let i = 0; i < n; i++) {
    out[i] = Math.hypot(array[2 * i]!, array[2 * i + 1]!)
    if (out[i]! > peak) peak = out[i]!
  }
  if (!phase) return out
  for (let i = 0; i < n; i++) out[i] = out[i]! < 0.05 * peak ? Number.NaN : Math.atan2(array[2 * i + 1]!, array[2 * i]!)
  return out
}
