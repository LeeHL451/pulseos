/**
 * Template previews: a small, pre-sampled picture of each template's first repetitions, shown by
 * the template picker without building anything. `scripts/template-previews.ts` builds every
 * bundled template once and writes `template-previews.json` with {@link samplePreview}.
 */
import type { Channel, SequenceModel } from '@pulseos/seq-protocol'
import { CHANNELS, eventEnd, SequenceIndex } from './geometry.ts'
import data from './template-previews.json' with { type: 'json' }

/** Samples per track. */
export const PREVIEW_SAMPLES = 200

export interface TemplatePreview {
  /** Bundled recipe name. */
  name: string
  /** Shown window in seconds. */
  window: { t0: number; t1: number }
  /**
   * Idle stretches cut out of the picture: where each sits (0…1 along the tracks) and how long it
   * was in seconds. Sampling skips them, so the active parts fill the width.
   */
  breaks: { at: number; seconds: number }[]
  /** Repetitions inside the window. */
  shownRepetitions: number
  /** Index of the first repetition shown: leading repetitions without a readout (dummy scans) are skipped. */
  firstRepetition: number
  /**
   * Per channel, {@link PREVIEW_SAMPLES} values in −100…100: RF magnitude on its own scale,
   * gradients on one shared scale, ADC 0 or 100. Each sample is the largest-magnitude value in its bin.
   */
  tracks: Record<Channel, number[]>
  stats: {
    duration: number
    repetitions: number
    /** Span of the first repetition. */
    repetitionTime: number
    blocks: number
    rfPulses: number
    adcEvents: number
    peakGradient: number
    peakB1: number
    params: number
    timingErrors: number
  }
  /** Role names in order of first appearance. */
  roles: string[]
}

const SUB = 12

/**
 * Pick the preview window: whole repetitions from the first one with a readout (dummy scans are
 * skipped) until it holds at least two RF pulses and two ADC events (at most four repetitions),
 * with the quiet tail after the last event trimmed.
 * @param index - sequence index.
 * @returns the window, the first repetition shown and how many repetitions it covers.
 */
export function previewWindow(index: SequenceIndex): { t0: number; t1: number; first: number; repetitions: number } {
  const reps = index.repetitions
  if (reps.length === 0) return { t0: 0, t1: index.duration, first: 0, repetitions: 0 }
  const count = (channel: Channel, a: number, b: number) => index.eventsIn(channel, a, b).filter(e => e.t0 >= a && e.t0 < b).length
  const first = Math.max(0, reps.findIndex(r => count('adc', r.start, r.end) > 0))
  const t0 = reps[first]!.start
  let n = 1
  const last = Math.min(4, reps.length - first)
  while (n < last && (count('rf', t0, reps[first + n - 1]!.end) < 2 || count('adc', t0, reps[first + n - 1]!.end) < 2)) n++
  let end = reps[first + n - 1]!.end
  let busy = t0
  for (const channel of CHANNELS) {
    for (const event of index.eventsIn(channel, t0, end)) busy = Math.max(busy, Math.min(end, eventEnd(event)))
  }
  if (busy > t0) end = Math.min(end, busy + (busy - t0) * 0.04)
  return { t0, t1: end, first, repetitions: n }
}

/** Share of the window above which an idle stretch is cut out. */
const GAP_SHARE = 0.2

/**
 * Split a window into shown stretches, cutting idle gaps (no event on any channel) longer than
 * {@link GAP_SHARE} of the window. Each cut keeps a sliver so the break can be drawn.
 * @param index - sequence index.
 * @param window - window in seconds.
 * @returns shown stretches in time order, and the cut gaps.
 */
export function previewSegments(index: SequenceIndex, window: { t0: number; t1: number }): { segments: [number, number][]; cuts: [number, number][] } {
  const busy: [number, number][] = CHANNELS.flatMap(c => index.eventsIn(c, window.t0, window.t1).map(e => [Math.max(window.t0, e.t0), Math.min(window.t1, eventEnd(e))] as [number, number]))
    .toSorted((a, b) => a[0] - b[0])
  const merged: [number, number][] = []
  for (const [a, b] of busy) {
    const last = merged.at(-1)
    if (last !== undefined && a <= last[1]) last[1] = Math.max(last[1], b)
    else merged.push([a, b])
  }
  const span = window.t1 - window.t0
  const cuts: [number, number][] = []
  for (let i = 1; i < merged.length; i++) {
    const a = merged[i - 1]![1]
    const b = merged[i]![0]
    if (b - a > GAP_SHARE * span) cuts.push([a, b])
  }
  if (cuts.length === 0) return { segments: [[window.t0, window.t1]], cuts }
  const shownSpan = span - cuts.reduce((sum, [a, b]) => sum + (b - a), 0)
  const sliver = shownSpan * 0.015
  const segments: [number, number][] = []
  let start = window.t0
  for (const [a, b] of cuts) {
    segments.push([start, a + sliver])
    start = b - sliver
  }
  segments.push([start, window.t1])
  return { segments, cuts }
}

/**
 * Sample a built template into a preview.
 * @param name - bundled recipe name.
 * @param model - the built model.
 * @returns the preview.
 */
export function samplePreview(name: string, model: SequenceModel): TemplatePreview {
  const index = new SequenceIndex(model)
  const window = previewWindow(index)
  const { segments, cuts } = previewSegments(index, window)
  const shown = segments.reduce((sum, [a, b]) => sum + (b - a), 0)
  // Shown time u (0…shown) to sequence time.
  const at = (u: number) => {
    for (const [a, b] of segments) {
      if (u <= b - a) return a + u
      u -= b - a
    }
    return window.t1
  }
  const breaks: { at: number; seconds: number }[] = []
  let offset = 0
  segments.slice(0, -1).forEach(([a, b], i) => {
    offset += b - a
    breaks.push({ at: offset / shown, seconds: cuts[i]![1] - cuts[i]![0] })
  })
  const raw: Record<Channel, number[]> = { rf: [], gz: [], gy: [], gx: [], adc: [] }
  for (const channel of CHANNELS) {
    for (let i = 0; i < PREVIEW_SAMPLES; i++) {
      const a = at((i / PREVIEW_SAMPLES) * shown)
      const b = at(((i + 1) / PREVIEW_SAMPLES) * shown)
      let best = 0
      if (channel === 'adc') {
        best = index.eventsIn('adc', a, b).length > 0 ? 1 : 0
      } else {
        for (let k = 0; k <= SUB; k++) {
          const v = index.valueAt(channel, a + ((b - a) * k) / SUB)
          if (Math.abs(v) > Math.abs(best)) best = v
        }
      }
      raw[channel].push(best)
    }
  }
  const gradScale = Math.max(1e-12, ...(['gz', 'gy', 'gx'] as const).flatMap(c => raw[c].map(Math.abs)))
  const rfScale = Math.max(1e-12, ...raw.rf.map(Math.abs))
  const scale = (c: Channel, v: number) => Math.round(100 * (c === 'adc' ? v : v / (c === 'rf' ? rfScale : gradScale)))
  const tracks = Object.fromEntries(CHANNELS.map(c => [c, raw[c].map(v => scale(c, v))])) as Record<Channel, number[]>
  const firstRep = index.repetitions[0]
  const roles: string[] = []
  for (const block of index.blocks) if (!roles.includes(block.role)) roles.push(block.role)
  return {
    name,
    window: { t0: window.t0, t1: window.t1 },
    breaks,
    shownRepetitions: window.repetitions,
    firstRepetition: window.first,
    tracks,
    stats: {
      duration: model.duration,
      repetitions: index.repetitions.length,
      repetitionTime: firstRep === undefined ? model.duration : firstRep.end - firstRep.start,
      blocks: model.blocks.length,
      rfPulses: index.byChannel.rf.length,
      adcEvents: index.byChannel.adc.length,
      peakGradient: index.gradMax,
      peakB1: index.rfMax,
      params: Object.keys(model.params).length,
      timingErrors: model.timing.errors.length,
    },
    roles,
  }
}

const PREVIEWS = new Map((data as TemplatePreview[]).map(p => [p.name, p]))

/**
 * The bundled preview of a template.
 * @param name - bundled recipe name.
 * @returns the preview, or undefined for a template added without regenerating previews.
 */
export function templatePreview(name: string): TemplatePreview | undefined {
  return PREVIEWS.get(name)
}
