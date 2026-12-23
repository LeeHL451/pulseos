/** Plain-text renderings of simulation runs for tool results and reference context. */
import type { Library } from '@pulseos/sim-library'
import { describeSlice, formatSimReference, type AppliedParams, type ImageRunRecord, type SimReferenceToken, type SimRunRecord, type SpectrumRunRecord } from '@pulseos/sim-protocol'

function round(value: number, digits = 3): string {
  return Number(value.toPrecision(digits)).toString()
}

function ms(value: number | undefined): string {
  if (value === undefined) return '?'
  return value >= 1000 ? `${round(value / 1000)} s` : `${Math.round(value)} ms`
}

/** Parameters worth quoting next to a contrast, when the revision has them. */
const CONTRAST_PARAMS: [string, (v: number) => string][] = [
  ['TE', v => `${round(v * 1e3)} ms`], ['TR', v => `${round(v * 1e3)} ms`], ['TI', v => `${round(v * 1e3)} ms`],
  ['flip_angle', v => `${round(v)} deg`], ['Ny', v => String(v)], ['Nx', v => String(v)],
]

/**
 * The reference token of a run (engine omitted for the default engine).
 * @param run - the run.
 * @param defaultEngine - the configured default engine.
 * @returns `[[sim:r<rev>/<phantom>]]`.
 */
export function runReference(run: SimRunRecord, defaultEngine: string): string {
  return formatSimReference(run.rev, run.phantom, run.engine === defaultEngine ? null : run.engine)
}

interface SummaryOptions { defaultEngine: string; params?: Record<string, number>; applied?: AppliedParams; origin?: string; previous?: SimRunRecord }

/**
 * Where a run's parameters come from: `pulseos`, or the upstream repository and commit, then the first reference.
 * @param library - the loaded library.
 * @param entryIds - the library entries the run used.
 * @returns a short phrase, or undefined when no entry is known.
 */
export function describeOrigin(library: Library, entryIds: readonly string[]): string | undefined {
  const metas = entryIds.flatMap(id => library.entries.get(id)?.meta ?? [])
  if (metas.length === 0) return undefined
  const upstream = metas.find(meta => meta.source.kind === 'upstream')?.source
  const origin = upstream?.kind === 'upstream' ? `${upstream.repo}@${upstream.commit.slice(0, 7)}` : 'pulseos'
  const citation = metas.flatMap(meta => meta.references)[0]?.citation
  return citation === undefined ? origin : `${origin}, ${citation.length > 70 ? `${citation.slice(0, 69)}…` : citation}`
}

function parametersLine(run: SimRunRecord, applied: AppliedParams | undefined, origin: string | undefined): string {
  if (run.params === undefined) return 'Parameters: not recorded (this run predates parameter sets).'
  const byEntry = new Map<string, string[]>()
  for (const [tissue, entry] of Object.entries(run.params.entries)) byEntry.set(entry, [...byEntry.get(entry) ?? [], tissue])
  const tissues = [...byEntry].map(([entry, names]) => {
    const values = applied?.tissues[names[0]!]
    return `${names.join('/')} ${entry}${values === undefined ? '' : ` (T1 ${round(values.t1)} s, T2 ${round(values.t2)} s, PD ${round(values.pd)})`}`
  })
  if (run.params.inline) return `Parameters: inline YAML "${run.params.set}" for every tissue${tissues.length > 0 && applied !== undefined ? `; ${tissues.join('; ')}` : ''}.`
  return `Parameters: set ${run.params.set}; ${tissues.join('; ')}${origin === undefined ? '' : `. From ${origin}`}.`
}

function ignoredPoolsLine(run: SimRunRecord): string[] {
  const count = run.params?.ignoredPools ?? 0
  return count > 0 ? [`${count} MT/CEST pool${count === 1 ? '' : 's'} ignored: the ${run.engine} engine simulates the water pool only. Engine bmc simulates exchange.`] : []
}

/**
 * Compact summary of one run, without arrays. An imaging run: identity, grid, signal, per-tissue
 * image means and contrast ratios. A spectral run: the Z-spectrum's minimum and its APT, NOE and
 * MT points. Both: the change from a previous run of the same kind on the same phantom.
 * @param run - the run.
 * @param options - default engine, the revision's parameters, what the engine applied, where the parameters come from, and an earlier run to compare with.
 * @returns lines of text.
 */
export function summarize(run: SimRunRecord, options: SummaryOptions): string {
  const total = run.timing.totalMs ?? Object.values(run.timing).reduce((a, b) => a + b, 0)
  const head = `Simulation ${runReference(run, options.defaultEngine)}: r${run.rev} (${run.seq}) on phantom ${run.phantom} with ${run.engine} ${run.engineVersion}, ${run.device}, ${run.cached ? 'from cache' : ms(total)}.`
  const lines = [head, parametersLine(run, options.applied, options.origin), ...ignoredPoolsLine(run), ...(run.slice === undefined ? [] : [`Slice: ${describeSlice(run.slice)}, ${round(run.slice.thickness)} mm thick (position from the phantom centre along the slice normal).`]), ...(run.kind === 'spectrum' ? spectrumLines(run, options) : imageLines(run, options))]
  if (run.warnings.length > 0) lines.push(`Warnings: ${run.warnings.join('; ')}.`)
  return lines.join('\n')
}

const percent = (value: number) => `${round(value * 100)}%`

function spectrumLines(run: SpectrumRunRecord, options: SummaryOptions): string[] {
  const lines: string[] = []
  const s = run.spectrum
  const where = s.meanOf === undefined ? 'one voxel' : `mean over ${s.meanOf.join(' and ')}; the panel shows each voxel's own spectrum on hover`
  lines.push(`Z-spectrum (${where}): ${s.points} offsets from ${round(s.offsetRange[0])} to ${round(s.offsetRange[1])} ppm at ${round(s.b0)} T, `
    + `${s.m0 === null ? 'no M0 scan (Z relative to the equilibrium water magnetisation)' : `normalised to the M0 scan (Mz ${round(s.m0)})`}; pools: ${s.pools.join(', ')}.`)
  lines.push(`Minimum: Z = ${round(s.min.z)} at ${round(s.min.ppm)} ppm.`)
  const before = options.previous?.kind === 'spectrum' ? options.previous.spectrum.markers : []
  for (const marker of s.markers) {
    const was = before.find(m => m.name === marker.name && m.ppm === marker.ppm)
    lines.push(`${marker.name} point (${round(marker.ppm)} ppm): Z = ${round(marker.z)}${marker.mtrAsym === null ? '' : `, MTRasym = ${percent(marker.mtrAsym)}`}`
      + `${was === undefined ? '' : ` (Z was ${round(was.z)} at r${options.previous!.rev})`}.`)
  }
  if (s.mtrAsymPeak !== null) lines.push(`Largest |MTRasym|: ${percent(s.mtrAsymPeak.mtrAsym)} at ${round(s.mtrAsymPeak.ppm)} ppm. MTRasym(ppm) = Z(-ppm) - Z(+ppm).`)
  return lines
}

function imageLines(run: ImageRunRecord, options: SummaryOptions): string[] {
  const lines: string[] = []
  const { grid, stats } = run
  lines.push(`Acquisition: ${grid.nx} x ${grid.ny} samples, FOV ${round(grid.fov[0] * 1e3)} x ${round(grid.fov[1] * 1e3)} mm${grid.cartesian ? '' : ' (not exactly Cartesian)'}; ${stats.repetitions} repetitions simulated on a ${stats.simResolution}^2 grid, starting from full magnetisation (only the sequence's own dummy scans approach steady state).`)
  if (options.params !== undefined) {
    const quoted = CONTRAST_PARAMS.filter(([name]) => options.params![name] !== undefined).map(([name, f]) => `${name} ${f(options.params![name]!)}`)
    if (quoted.length > 0) lines.push(`Sequence at r${run.rev}: ${quoted.join(', ')}.`)
  }
  lines.push(`Signal: peak ${round(stats.signalPeak)}; k-space centre line is ADC ${stats.centreLine} (acquisition order), its peak ${round(stats.echoPeak)}.`)
  lines.push(`Image magnitude: max ${round(stats.imageMax)}, mean ${round(stats.imageMean)}${stats.noiseStd > 0 ? `, noise std ${round(stats.noiseStd)} in k-space` : ', no noise added'}.`)
  const tissues = Object.entries(stats.tissueMeans).toSorted(([, a], [, b]) => b - a)
  if (tissues.length > 0) {
    const top = tissues[0]![1]
    lines.push(`Mean signal per tissue (brightest first, relative to the brightest): ${tissues.map(([name, value]) => `${name} ${round(value)} (${round(value / top, 2)})`).join(', ')}.`)
    if (tissues.length >= 2) {
      const [bright, dark] = [tissues[0]!, tissues.at(-1)!]
      lines.push(`Largest contrast: ${bright[0]}/${dark[0]} = ${round(bright[1] / Math.max(dark[1], 1e-12))}.`)
    }
  }
  if (options.previous !== undefined && options.previous.kind !== 'spectrum') {
    const before = options.previous.stats.tissueMeans
    const changes = tissues.filter(([name]) => before[name] !== undefined && before[name] > 0)
      .map(([name, value]) => `${name} ${round(before[name]!)} -> ${round(value)} (${value >= before[name]! ? '+' : ''}${round((value / before[name]! - 1) * 100, 2)}%)`)
    if (changes.length > 0) lines.push(`Compared with r${options.previous.rev} on the same phantom: ${changes.join(', ')}.`)
  }
  return lines
}

/**
 * The run a reference token names: the latest run of that revision and phantom (and engine, when given).
 * @param runs - the session's runs in order.
 * @param token - the parsed token.
 * @returns the run, or undefined.
 */
export function findRun(runs: readonly SimRunRecord[], token: Pick<SimReferenceToken, 'rev' | 'phantom' | 'engine'>): SimRunRecord | undefined {
  return runs.findLast(r => r.rev === token.rev && r.phantom === token.phantom && (token.engine === null || r.engine === token.engine))
}

/**
 * The previous run on the same phantom and engine at another revision, for comparisons.
 * @param runs - the session's runs.
 * @param run - the run.
 * @returns the earlier run, or undefined.
 */
export function previousRun(runs: readonly SimRunRecord[], run: SimRunRecord): SimRunRecord | undefined {
  const index = runs.indexOf(run)
  return runs.slice(0, index < 0 ? runs.length : index).findLast(r => r.phantom === run.phantom && r.engine === run.engine && r.rev !== run.rev)
}
