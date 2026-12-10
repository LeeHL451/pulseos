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
export function pixels(array: PartArray, mode: PixelMode): Uint8ClampedArray {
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
    const g = Math.round(v * 255)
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
