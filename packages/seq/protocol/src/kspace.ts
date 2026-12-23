/**
 * k-space trajectory of a sequence model: the position k = γ ∫ G dt (1/m) at every ADC sample,
 * computed from the model's gradient waveforms with pypulseq's `calculate_kspace` rules: k is zero
 * at the centre of each excitation pulse (`use` `excitation` or `undefined`) and is negated at the
 * centre of each refocusing pulse; other RF pulses leave it unchanged. Before the first excitation
 * k integrates from the start of the sequence.
 */

import type { Channel, RfEvent, SequenceEvent, SequenceModel } from './model.ts'

/** Gyromagnetic ratio of 1H (Hz/T), pypulseq's default `system.gamma`. */
export const GAMMA_HZ_PER_T = 42.576e6

/** k-space positions of one ADC event's samples. */
export interface ReadoutTrajectory {
  /** The ADC event's instance ID, e.g. `gre2d:readout.adc@slice=0,line=12`. */
  id: string
  role: string
  name: string
  loop: Record<string, number>
  /** Time of the first sample (s). */
  t0: number
  dwell: number
  /** Per-sample k-space positions (1/m), in sampling order. */
  kx: Float64Array
  ky: Float64Array
  kz: Float64Array
}

/** All readouts of a model, in acquisition order, with the extent of k-space they cover. */
export interface Trajectory {
  readouts: ReadoutTrajectory[]
  /** Largest |k| per axis over all samples (1/m). */
  extent: { kx: number; ky: number; kz: number }
  /** Total number of samples. */
  samples: number
  /** Whether kz varies enough to need a 3D view (more than 1% of the in-plane extent). */
  is3d: boolean
}

/** Running integral of one gradient channel, piecewise linear between waveform points. */
class ChannelIntegral {
  private readonly t: number[] = []
  private readonly v: number[] = []
  /** Integral from the sequence start up to `t[i]` (mT/m·s). */
  private readonly cum: number[] = []
  /** Whether the segment from point i to i + 1 lies inside an event; between events the gradient is zero. */
  private readonly inside: boolean[] = []

  constructor(events: readonly SequenceEvent[], model: SequenceModel) {
    let total = 0
    for (const event of events.toSorted((a, b) => a.t0 - b.t0)) {
      const points = gradientPoints(event, model)
      if (points === null) continue
      for (let i = 0; i < points.t.length; i++) {
        if (i > 0) total += (points.t[i]! - points.t[i - 1]!) * (points.v[i]! + points.v[i - 1]!) / 2
        this.t.push(points.t[i]!)
        this.v.push(points.v[i]!)
        this.cum.push(total)
        this.inside.push(i < points.t.length - 1)
      }
    }
  }

  /**
   * Integral of the gradient from the sequence start to `x`.
   * @param x - time (s).
   * @returns mT/m·s.
   */
  at(x: number): number {
    const { t, v, cum, inside } = this
    let lo = 0
    let hi = t.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (t[mid]! <= x) lo = mid + 1
      else hi = mid
    }
    const i = lo - 1
    if (i < 0) return 0
    if (!inside[i] || i + 1 >= t.length) return cum[i]!
    const dt = x - t[i]!
    const span = t[i + 1]! - t[i]!
    const slope = span > 0 ? (v[i + 1]! - v[i]!) / span : 0
    return cum[i]! + dt * (v[i]! + slope * dt / 2)
  }
}

/**
 * Gradient waveform points of an event in absolute time (mT/m), or null for RF and ADC events.
 * Arbitrary waveforms sampled at raster centres are extended to the event edges by linear
 * extrapolation, as pypulseq does when `first`/`last` are not given.
 * @param event - the event.
 * @param model - model holding the shapes.
 * @returns ascending times and values.
 */
export function gradientPoints(event: SequenceEvent, model: SequenceModel): { t: number[]; v: number[] } | null {
  if (event.kind === 'trap') {
    const a = event.t0
    return { t: [a, a + event.rise, a + event.rise + event.flat, a + event.rise + event.flat + event.fall], v: [0, event.amplitude, event.amplitude, 0] }
  }
  if (event.kind !== 'grad') return null
  const shape = model.shapes[event.shape]
  if (shape === undefined || shape.t.length === 0) return null
  const t = shape.t.map(x => event.t0 + x)
  const v = [...shape.value]
  const end = event.t0 + event.duration
  if (t[0]! > event.t0) {
    const first = v.length > 1 ? v[0]! - (v[1]! - v[0]!) * (t[0]! - event.t0) / (t[1]! - t[0]!) : v[0]!
    t.unshift(event.t0)
    v.unshift(first)
  }
  if (t.at(-1)! < end) {
    const n = v.length
    const last = n > 1 ? v[n - 1]! + (v[n - 1]! - v[n - 2]!) * (end - t[n - 1]!) / (t[n - 1]! - t[n - 2]!) : v[n - 1]!
    t.push(end)
    v.push(last)
  }
  return { t, v }
}

/**
 * Time of an RF pulse's centre: the middle of the samples within 0.001% of its peak magnitude,
 * which is pypulseq's `calc_rf_center` for pulses without an explicit centre.
 * @param event - RF event.
 * @param model - model holding the shapes.
 * @returns absolute time (s).
 */
export function rfCenter(event: RfEvent, model: SequenceModel): number {
  const shape = model.shapes[event.shape]
  if (shape === undefined || shape.t.length === 0) return event.t0 + event.duration / 2
  const peak = Math.max(...shape.value.map(Math.abs))
  let first = -1
  let last = -1
  shape.value.forEach((value, i) => {
    if (Math.abs(value) >= peak * 0.99999) {
      if (first < 0) first = i
      last = i
    }
  })
  return event.t0 + (shape.t[first]! + shape.t[last]!) / 2
}

const AXES: readonly ['gx', 'gy', 'gz'] = ['gx', 'gy', 'gz']

/**
 * k-space position at every ADC sample of a model. Sample i of an ADC is taken at
 * `t0 + (i + 0.5) · dwell`, pypulseq's sampling convention.
 * @param model - sequence model.
 * @returns readouts in acquisition order, the covered extent and whether the trajectory is 3D.
 */
export function computeTrajectory(model: SequenceModel): Trajectory {
  const byChannel: Record<Channel, SequenceEvent[]> = { rf: [], gx: [], gy: [], gz: [], adc: [] }
  for (const event of model.events) byChannel[event.channel].push(event)
  const integrals = AXES.map(axis => new ChannelIntegral(byChannel[axis], model))
  const scale = 1e-3 * GAMMA_HZ_PER_T
  const resets = byChannel.rf
    .filter((e): e is RfEvent => e.kind === 'rf' && (e.use === 'excitation' || e.use === 'undefined' || e.use === 'refocusing'))
    .map(e => ({ t: rfCenter(e, model), refocus: e.use === 'refocusing' }))
    .toSorted((a, b) => a.t - b.t)

  // k(t) = K(t) - ref, with K the running integral; an excitation sets ref = K(tc), a refocusing ref = 2·K(tc) - ref.
  const ref = [0, 0, 0]
  let next = 0
  const advance = (t: number) => {
    while (next < resets.length && resets[next]!.t <= t) {
      const reset = resets[next++]!
      for (let a = 0; a < 3; a++) {
        const k = integrals[a]!.at(reset.t)
        ref[a] = reset.refocus ? 2 * k - ref[a]! : k
      }
    }
  }

  const readouts: ReadoutTrajectory[] = []
  const extent = { kx: 0, ky: 0, kz: 0 }
  let samples = 0
  for (const event of byChannel.adc.toSorted((a, b) => a.t0 - b.t0)) {
    if (event.kind !== 'adc') continue
    const n = event.numSamples
    const k = [new Float64Array(n), new Float64Array(n), new Float64Array(n)] as const
    for (let i = 0; i < n; i++) {
      const t = event.t0 + (i + 0.5) * event.dwell
      advance(t)
      for (let a = 0; a < 3; a++) k[a]![i] = (integrals[a]!.at(t) - ref[a]!) * scale
    }
    for (let i = 0; i < n; i++) {
      extent.kx = Math.max(extent.kx, Math.abs(k[0][i]!))
      extent.ky = Math.max(extent.ky, Math.abs(k[1][i]!))
      extent.kz = Math.max(extent.kz, Math.abs(k[2][i]!))
    }
    samples += n
    readouts.push({ id: event.id, role: event.role, name: event.name, loop: event.loop, t0: event.t0 + event.dwell / 2, dwell: event.dwell, kx: k[0], ky: k[1], kz: k[2] })
  }
  const inPlane = Math.max(extent.kx, extent.ky)
  return { readouts, extent, samples, is3d: extent.kz > 0.01 * inPlane && extent.kz > 1e-6 }
}
