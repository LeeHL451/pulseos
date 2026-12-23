/**
 * The `pulseos.sim/1` MCP tool contract. Every simulation engine is an MCP server with these three
 * tools; `ctx.pulseSim` is its only client. Large arrays never travel in MCP messages: `simulate`
 * writes them to `<result directory>/<resultKey>/` (shared with the host) and returns metadata.
 *
 * A result is one of two kinds. An `image` result (the default; e.g. MRzero) holds the ADC signal,
 * k-space and image of a phantom. A `spectrum` result (e.g. the Bloch-McConnell engine) holds the
 * Z-spectrum of one voxel over the sequence's saturation offsets.
 */

export const SIM_PROTOCOL = 'pulseos.sim/1'

/**
 * Error results: the text of an error result is shown to the user. Text starting with this prefix
 * reports a failure inside the engine; any other error result means the input (sequence, phantom,
 * settings) cannot be simulated.
 */
export const ENGINE_ERROR_PREFIX = 'engine error:'

/**
 * Tool names of the contract. `phantom_scout` is optional: an engine without it offers no picture to plan slices on,
 * and the page falls back to typed slice settings.
 */
export const SIM_TOOLS = { info: 'engine_info', phantoms: 'list_phantoms', simulate: 'simulate', scout: 'phantom_scout' } as const

/** `engine_info` result. */
export interface EngineInfo {
  protocol: string
  /** Engine ID, e.g. `mrzero`. */
  engine: string
  title: string
  /** Version of the MCP server. */
  version: string
  /** Version of the simulator library; part of the result cache key. */
  engineVersion: string
  /** `cuda:N` or `cpu`. */
  device: string
  gpu: string | null
  license: string
  source?: string
}

/** One phantom from `list_phantoms`. */
export interface PhantomInfo {
  id: string
  title: string
  description: string
  /** Voxels in x, y, z. */
  dims: [number, number, number]
  /** Extent in metres. */
  fov: [number, number, number]
  tissues: string[]
  /** Content hash of the maps; part of the result cache key. */
  hash: string
}

/** Simulation settings; every field is optional and engines document their defaults. */
export interface SimSettings {
  /** Simulation grid (voxels per side); default the sequence matrix. */
  resolution?: number
  /** PDG state budget. */
  maxStates?: number
  minStateMag?: number
  minEmitted?: number
  minLatent?: number
  /** Complex Gaussian noise, as a fraction of the peak signal. */
  noise?: number
  /** Use the phantom's B0 / B1 maps. */
  b0?: boolean
  b1?: boolean
  /**
   * 2D sequence on a 3D phantom (both engines): position in mm from the phantom's centre along the
   * slice normal of `orientation`, the centre of the slice stack. Default (engine-side): the middle of the brain.
   */
  slice?: number
  /** Slice orientation; default axial. See {@link SLICE_ORIENTATIONS} for the axes. */
  orientation?: SliceOrientation
  /**
   * In-plane region of the phantom that is simulated, in mm: one number for a square, or `[u, v]`; > 0. Default
   * the whole phantom; engines clamp it to the phantom extent.
   */
  fov?: number | [number, number]
  /** Centre of that region, `[u, v]` mm from the phantom centre; default `[0, 0]`. Engines move a region that would leave the phantom back inside. */
  offset?: [number, number]
  /** Number of slices, 1 to {@link MAX_SLICES}; default 1. Each slice is simulated on its own (a 2D sequence acquires one slice). */
  slices?: number
  /** Distance in mm between slice centres; default the phantom's voxel size along the normal (contiguous slices). */
  spacing?: number
}

/** Most slices one simulation takes. */
export const MAX_SLICES = 64

/** Slice orientations, in the order a picker lists them. */
export const SLICE_ORIENTATION_IDS = ['axial', 'coronal', 'sagittal'] as const
export type SliceOrientation = typeof SLICE_ORIENTATION_IDS[number]

/** A phantom axis index: phantom arrays are `[x, y, z]`. */
export type PhantomAxis = 0 | 1 | 2

/**
 * The one place that knows which phantom axes a slice orientation uses: `normal` is the axis the
 * slice position runs along, `inPlane` the axes `[u, v]` of the slice (u is the column axis, v the row axis).
 */
export const SLICE_ORIENTATIONS: Record<SliceOrientation, { normal: PhantomAxis; inPlane: readonly [PhantomAxis, PhantomAxis] }> = {
  axial: { normal: 2, inPlane: [0, 1] },
  coronal: { normal: 1, inPlane: [0, 2] },
  sagittal: { normal: 0, inPlane: [1, 2] },
}

/** Raw slice settings as they arrive from a query string (pairs as `u,v`), a tool call or an engine request. */
export interface RawSliceSettings {
  slice?: unknown
  orientation?: unknown
  fov?: unknown
  offset?: unknown
  slices?: unknown
  spacing?: unknown
}

/** The settings that place the simulated slices in a 3D phantom. */
export type SliceSettings = Pick<SimSettings, 'slice' | 'orientation' | 'fov' | 'offset' | 'slices' | 'spacing'>

/** Keys of {@link SliceSettings}. */
export const SLICE_SETTING_KEYS = ['slice', 'orientation', 'fov', 'offset', 'slices', 'spacing'] as const

const blank = (value: unknown): boolean => value === undefined || value === null || value === ''

function finiteNumber(name: string, value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number in mm, got ${JSON.stringify(value)}`)
  return n
}

/** A pair `[u, v]` given as an array or as `u,v` text; with `scalar`, one number `n` is `[n, n]`. */
function numberPair(name: string, value: unknown, scalar: boolean): [number, number] {
  const items = Array.isArray(value) ? value : typeof value === 'string' && value.includes(',') ? value.split(',') : scalar ? [value, value] : undefined
  if (items === undefined || items.length !== 2) throw new Error(`${name} must be ${scalar ? 'a number or ' : ''}a pair u,v of numbers in mm, got ${JSON.stringify(value)}`)
  return [finiteNumber(name, items[0]), finiteNumber(name, items[1])]
}

/**
 * The only validator of the slice settings. Blank values (undefined, null, empty string) mean
 * "engine default" and are left out of the result, as are values equal to the default (`offset` 0,0 and
 * `slices` 1, with `spacing`, which only applies to several slices), so equal requests hash equally. A square
 * `fov` is one number.
 * @param raw - the raw values; numbers or numeric strings, and pairs as arrays or `u,v` strings.
 * @returns the settings that were given.
 * @throws Error naming the first bad value.
 */
export function parseSliceSettings(raw: RawSliceSettings): SliceSettings {
  const out: SliceSettings = {}
  if (!blank(raw.slice)) out.slice = finiteNumber('slice', raw.slice)
  if (!blank(raw.orientation)) {
    const orientation = SLICE_ORIENTATION_IDS.find(id => id === raw.orientation)
    if (orientation === undefined) throw new Error(`orientation must be one of ${SLICE_ORIENTATION_IDS.join(', ')}, got ${JSON.stringify(raw.orientation)}`)
    out.orientation = orientation
  }
  if (!blank(raw.fov)) {
    const [u, v] = numberPair('fov', raw.fov, true)
    if (!(u > 0 && v > 0)) throw new Error(`fov must be greater than 0 mm, got ${u === v ? u : `${u},${v}`}`)
    out.fov = u === v ? u : [u, v]
  }
  if (!blank(raw.offset)) {
    const offset = numberPair('offset', raw.offset, false)
    if (offset[0] !== 0 || offset[1] !== 0) out.offset = offset
  }
  if (!blank(raw.slices)) {
    const slices = typeof raw.slices === 'string' ? Number(raw.slices) : raw.slices
    if (typeof slices !== 'number' || !Number.isInteger(slices) || slices < 1 || slices > MAX_SLICES) throw new Error(`slices must be a whole number from 1 to ${MAX_SLICES}, got ${JSON.stringify(raw.slices)}`)
    if (slices > 1) out.slices = slices
  }
  if (!blank(raw.spacing)) {
    const spacing = finiteNumber('spacing', raw.spacing)
    if (!(spacing > 0)) throw new Error(`spacing must be greater than 0 mm, got ${spacing}`)
    if (out.slices !== undefined) out.spacing = spacing
  }
  return out
}

/**
 * The in-plane size of a `fov` setting.
 * @param fov - one number (a square) or `[u, v]`.
 * @returns `[u, v]` in mm.
 */
export const fovPair = (fov: number | [number, number]): [number, number] => (typeof fov === 'number' ? [fov, fov] : fov)

/** The slices an engine cut out of a 3D phantom. */
export interface AppliedSlice {
  orientation: SliceOrientation
  /** mm from the phantom centre along the slice normal: the centre of the slab cut (of the stack, for several). */
  position: number
  /** Thickness of each slab in mm. */
  thickness: number
  /** In-plane size in mm along u and v (see {@link SLICE_ORIENTATIONS}). */
  fov: [number, number]
  /** Centre of the in-plane region, `[u, v]` mm from the phantom centre; absent when it is the centre. */
  offset?: [number, number]
  /** Several slices: their number, their centre-to-centre distance in mm, and each slab's centre in increasing order. */
  slices?: number
  spacing?: number
  positions?: number[]
}

/** One library entry as sent to an engine: the pulseq-cest YAML text, unchanged. */
export interface ParamEntry {
  id: string
  yaml: string
}

/** A resolved parameter set: the tissue parameters an engine simulates with. */
export interface SimParams {
  /** Parameter-set ID. */
  set: string
  /** `sha256:<hex>` over the sorted [tissue, sha256(yaml)] pairs; not over IDs or titles. Part of the result cache key. */
  hash: string
  /** Tissue name, or `*` for every tissue not named. */
  tissues: Record<string, ParamEntry>
}

/** `simulate` arguments. */
export interface SimulateArgs {
  seqText: string
  seqHash: string
  phantom: string
  /** 64 lowercase hex digits: the result directory name. */
  resultKey: string
  settings?: SimSettings
  /** Tissue parameters as pulseq-cest YAML text per tissue; engines that take none ignore it. */
  params?: SimParams
}

/**
 * Names of the stored arrays of an image result: `signal` `[adc, samples]`, `kspace` and `image` `[ny, nx]` (row 0 is +y).
 * A result of several slices (`grid.slices`) has a leading slice axis on each, in order of increasing position.
 */
export type ImagePart = 'signal' | 'kspace' | 'image'
export const IMAGE_PARTS: readonly ImagePart[] = ['image', 'kspace', 'signal']
/**
 * Stored arrays of a spectrum result, all float32. `spectrum` is `[3, n]` with rows offset (ppm),
 * Z = Mz / M0 and MTRasym (NaN where the mirrored offset was not measured), in acquisition order.
 * A phantom with tissue maps adds `tissues`, Z per tissue `[T, n]` (same offsets), and `maps`, the
 * proton-density-weighted tissue fractions `[T, nz, ny, nx]`, or `[T, 1, nv, nu]` for a result
 * with an applied `slice` (v rows, u columns); tissues in `SpectrumStats.tissues` order. A voxel's Z is sum_t(maps[t] * tissues[t]) / sum_t(maps[t]).
 */
export type SpectrumPart = 'spectrum' | 'tissues' | 'maps'
/** The stored array of a `phantom_scout` result: float32 `[nz, ny, nx]`, peak 1. */
export type ScoutPart = 'scout'
export type SimPart = ImagePart | SpectrumPart | ScoutPart
export const SIM_PARTS: readonly SimPart[] = [...IMAGE_PARTS, 'spectrum', 'tissues', 'maps', 'scout']
/** Parts stored as float32; the others are complex64. */
export const FLOAT_PARTS: ReadonlySet<SimPart> = new Set(['spectrum', 'tissues', 'maps', 'scout'])

/** `phantom_scout` arguments: the phantom, and the result directory name to store the scout under. */
export interface ScoutArgs { phantom: string; resultKey: string }

/** `phantom_scout` result. */
export interface ScoutReply {
  resultKey: string
  parts: { scout: PartInfo }
  phantomHash: string
  /** The slice position an engine uses when a request names none (the middle of the brain), per orientation, mm from the phantom centre. */
  centres: Record<SliceOrientation, number>
}

/**
 * Check a `phantom_scout` reply.
 * @param value - `structuredContent`.
 * @returns the reply.
 * @throws Error naming the first problem.
 */
export function parseScoutReply(value: unknown): ScoutReply {
  if (!isObject(value) || typeof value.resultKey !== 'string' || !isResultKey(value.resultKey)) throw new Error('phantom_scout returned no valid resultKey')
  if (!isObject(value.parts) || !isPartInfo(value.parts.scout) || value.parts.scout.dtype !== 'float32' || value.parts.scout.shape.length !== 3) throw new Error('phantom_scout returned no float32 [nz, ny, nx] scout part')
  const centres = value.centres
  if (!isObject(centres) || !SLICE_ORIENTATION_IDS.every(id => typeof centres[id] === 'number' && Number.isFinite(centres[id]))) throw new Error('phantom_scout returned no centre per orientation')
  return { resultKey: value.resultKey, parts: { scout: value.parts.scout }, phantomHash: typeof value.phantomHash === 'string' ? value.phantomHash : '', centres: centres as Record<SliceOrientation, number> }
}

/** Bytes per element of each stored element type. */
export const DTYPE_BYTES = { complex64: 8, float32: 4 } as const
export type PartDtype = keyof typeof DTYPE_BYTES

/** One stored array, little-endian and row-major: interleaved complex64 (`.c64`) or float32 (`.f32`). */
export interface PartInfo { file: string; shape: number[]; dtype: PartDtype }

/** Acquisition grid the engine inferred from the ADC trajectory. */
export interface SimGrid {
  /** Several slices: their number, the leading axis of every image part. */
  slices?: number
  nx: number
  ny: number
  /** Field of view in metres (x, y), from the k-space step. */
  fov: [number, number]
  cartesian: boolean
  samplesPerAdc: number
  adcCount: number
}

/** Summary numbers of one result. */
export interface SimStats {
  signalPeak: number
  /** Peak magnitude of the k-space centre line. */
  echoPeak: number
  /** ADC index (acquisition order) of the k-space centre line. */
  centreLine: number
  imageMax: number
  imageMean: number
  noiseStd: number
  /** Mean image magnitude inside each tissue of the phantom. */
  tissueMeans: Record<string, number>
  simResolution: number
  repetitions: number
}

/** What an engine reports it applied: the parameters it used per tissue, read from the YAML it was sent. */
export interface AppliedParams {
  set: string
  hash: string
  tissues: Record<string, { entry: string; t1: number; t2: number; pd: number }>
  /** MT and CEST pools of the entries in use that the engine did not simulate; absent when none. */
  ignoredPools?: number
}

/** One point of a Z-spectrum. `mtrAsym` is Z(-ppm) - Z(+ppm), or null where it is not defined. */
export interface SpectrumPoint { ppm: number; z: number; mtrAsym: number | null }

/** Summary numbers of one Z-spectrum. */
export interface SpectrumStats {
  /** Measured offsets, M0 scans excluded. */
  points: number
  /** Lowest and highest offset in ppm. */
  offsetRange: [number, number]
  /** Mz of the M0 scan; null when the sequence has none (Z is then relative to the equilibrium water magnetisation). */
  m0: number | null
  m0Scans: number
  /** The lowest point of the spectrum. */
  min: { ppm: number; z: number }
  /** Named points, where measured: `APT` (+3.5 ppm), `NOE` (-3.5 ppm) and `MT` (the offset farthest from water, when it is at least 10 ppm away). */
  markers: (SpectrumPoint & { name: string })[]
  /** The largest |MTRasym| at a positive offset. */
  mtrAsymPeak: { ppm: number; mtrAsym: number } | null
  /** Pool names of the parameter set, water first. */
  pools: string[]
  /** Field strength of the parameter set in tesla. */
  b0: number
  /** Phantoms with tissue maps: the tissue order of the `tissues` and `maps` parts. */
  tissues?: string[]
  /** Phantoms with tissue maps: the tissues whose voxels make up the reported spectrum. */
  meanOf?: string[]
}

interface ReplyCommon {
  resultKey: string
  timing: Record<string, number>
  warnings: string[]
  device: string
  phantomHash: string
  /** Present when the engine was sent `params`. */
  params?: AppliedParams
  /** Present when the engine cut one slice out of a 3D phantom; a whole-volume result has none. */
  slice?: AppliedSlice
}

/** `simulate` result of an imaging engine. */
export interface ImageReply extends ReplyCommon {
  kind?: 'image'
  parts: Record<ImagePart, PartInfo>
  stats: SimStats
  grid: SimGrid
}

/** `simulate` result of a spectral engine. */
export interface SpectrumReply extends ReplyCommon {
  kind: 'spectrum'
  parts: { spectrum: PartInfo; tissues?: PartInfo; maps?: PartInfo }
  spectrum: SpectrumStats
}

/** `simulate` structured result. */
export type SimulateReply = ImageReply | SpectrumReply

const mm = (value: number): string => String(Number(value.toPrecision(3)))

const signed = (value: number) => (value > 0 ? `+${mm(value)}` : mm(value))

/**
 * The applied slices in one line, e.g. `axial · +3 mm · FOV 216 × 216 mm`, or
 * `axial · 5 slices × 4 mm at −8 … +8 mm · FOV 120 × 100 mm at +10, −5 mm`.
 * @param slice - what the engine reports.
 * @returns the orientation, the position(s) from the phantom centre and the in-plane size (and its centre, when not centred).
 */
export function describeSlice(slice: AppliedSlice): string {
  let positions = `${signed(slice.position)} mm`
  const planes = slice.positions
  if (planes && planes.length > 1) {
    const spacing = slice.spacing ?? slice.thickness
    const regular = planes.every((p, i) => i === 0 || Math.abs(p - planes[i - 1]! - spacing) < 0.002)
    const span = `${signed(planes[0]!)} … ${signed(planes.at(-1)!)} mm`
    positions = regular ? `${planes.length} slices × ${mm(spacing)} mm at ${span}`
      : `${planes.length} slices at ${planes.length <= 8 ? planes.map(signed).join(', ') + ' mm' : span + ' (voxel-rounded)'}`
  }
  const offset = slice.offset === undefined || slice.offset.every(v => v === 0) ? '' : ` at ${signed(slice.offset[0])}, ${signed(slice.offset[1])} mm`
  return `${slice.orientation} · ${positions} · FOV ${mm(slice.fov[0])} × ${mm(slice.fov[1])} mm${offset}`
}

const HEX64 = /^[0-9a-f]{64}$/
const PARAMS_HASH = /^sha256:[0-9a-f]{64}$/

/**
 * Whether a string is a result key (64 lowercase hex digits).
 * @param key - candidate.
 * @returns true for a well-formed key.
 */
export function isResultKey(key: string): boolean {
  return HEX64.test(key)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Check a `simulate` reply from an engine. Engines run out of process, so their replies are input.
 * @param value - `structuredContent` of the tool result.
 * @returns the reply.
 * @throws Error naming the first problem.
 */
export function parseSimulateReply(value: unknown): SimulateReply {
  if (!isObject(value)) throw new Error('simulate returned no structured content')
  const { resultKey, parts, stats, grid, kind, spectrum } = value
  if (typeof resultKey !== 'string' || !isResultKey(resultKey)) throw new Error('simulate returned no valid resultKey')
  if (!isObject(parts)) throw new Error('simulate returned no parts')
  if (kind !== undefined && kind !== 'image' && kind !== 'spectrum') throw new Error(`simulate returned an unknown result kind "${String(kind)}"`)
  for (const name of kind === 'spectrum' ? ['spectrum'] : IMAGE_PARTS) {
    if (!isPartInfo(parts[name])) throw new Error(`simulate returned no valid "${name}" part`)
  }
  if (kind === 'spectrum') {
    if (!isObject(spectrum) || typeof spectrum.points !== 'number' || !isObject(spectrum.min) || !Array.isArray(spectrum.markers)) throw new Error('simulate returned no valid spectrum summary')
    const shape = (parts.spectrum as PartInfo).shape
    if (shape.length !== 2 || shape[0] !== 3 || shape[1] !== spectrum.points) throw new Error('simulate returned a spectrum part that does not match its summary')
    if (parts.tissues !== undefined || parts.maps !== undefined) {
      const names = spectrum.tissues
      if (!Array.isArray(names) || !isPartInfo(parts.tissues) || !isPartInfo(parts.maps)) throw new Error('simulate returned tissue parts without both parts and their tissue names')
      const [rows, points] = parts.tissues.shape
      if (parts.tissues.shape.length !== 2 || rows !== names.length || points !== spectrum.points) throw new Error('simulate returned a tissues part that does not match its summary')
      if (parts.maps.shape.length !== 4 || parts.maps.shape[0] !== names.length) throw new Error('simulate returned a maps part that does not match its tissues')
    }
  } else {
    if (!isObject(stats) || typeof stats.signalPeak !== 'number' || !isObject(stats.tissueMeans)) throw new Error('simulate returned no valid stats')
    if (!isObject(grid) || typeof grid.nx !== 'number' || typeof grid.ny !== 'number') throw new Error('simulate returned no valid grid')
  }
  if (value.params !== undefined) parseAppliedParams(value.params)
  if (value.slice !== undefined) parseAppliedSlice(value.slice)
  const count = (value.slice as AppliedSlice | undefined)?.slices ?? 1
  if (kind === 'spectrum') {
    if (count > 1 && (!isPartInfo(parts.maps) || parts.maps.shape[1] !== count)) throw new Error('simulate returned a map stack with the wrong slice count')
  } else if (isObject(grid) && (count > 1 || grid.slices !== undefined)) {
    if (count < 2 || grid.slices !== count) throw new Error('simulate returned an image grid with the wrong slice count')
    for (const name of IMAGE_PARTS) {
      const { shape, dtype } = parts[name] as PartInfo
      if (dtype !== 'complex64' || shape.length !== 3 || shape[0] !== count ||
          (name !== 'signal' && (shape[1] !== grid.ny || shape[2] !== grid.nx))) {
        throw new Error(`simulate returned a ${name} stack that does not match its grid`)
      }
    }
  }
  return {
    warnings: [], timing: {}, device: 'unknown', phantomHash: '',
    ...value,
  } as unknown as SimulateReply
}

function parseAppliedSlice(value: unknown): void {
  if (!isObject(value) || !SLICE_ORIENTATION_IDS.some(id => id === value.orientation)) throw new Error(`simulate returned a slice without an orientation (${SLICE_ORIENTATION_IDS.join(', ')})`)
  const { position, thickness, fov } = value
  if (typeof position !== 'number' || !Number.isFinite(position)) throw new Error('simulate returned a slice without a numeric position')
  if (typeof thickness !== 'number' || !(thickness > 0) || !Number.isFinite(thickness)) throw new Error('simulate returned a slice without a positive thickness')
  if (!Array.isArray(fov) || fov.length !== 2 || !fov.every(n => typeof n === 'number' && n > 0 && Number.isFinite(n))) throw new Error('simulate returned a slice without a positive in-plane fov [u, v]')
  const { offset, positions, slices, spacing } = value
  if (slices !== undefined || spacing !== undefined || positions !== undefined) {
    if (typeof slices !== 'number' || !Number.isInteger(slices) || slices < 2 || slices > MAX_SLICES ||
        typeof spacing !== 'number' || !Number.isFinite(spacing) || spacing <= 0 || !Array.isArray(positions)) {
      throw new Error('simulate returned incomplete or invalid slice stack geometry')
    }
  }
  if (offset !== undefined && (!Array.isArray(offset) || offset.length !== 2 || !offset.every(n => typeof n === 'number' && Number.isFinite(n)))) throw new Error('simulate returned a slice with an offset that is not [u, v] in mm')
  if (positions !== undefined && (!Array.isArray(positions) || positions.length !== value.slices || !positions.every(n => typeof n === 'number' && Number.isFinite(n)))) throw new Error('simulate returned slice positions that do not match their count')
}

function parseAppliedParams(value: unknown): void {
  if (!isObject(value) || typeof value.set !== 'string' || typeof value.hash !== 'string' || !isObject(value.tissues)) throw new Error('simulate returned invalid params')
  if (value.ignoredPools !== undefined && (!Number.isInteger(value.ignoredPools) || (value.ignoredPools as number) < 0)) throw new Error('simulate returned invalid params: ignoredPools must be a non-negative integer')
  for (const [tissue, applied] of Object.entries(value.tissues)) {
    if (!isObject(applied) || typeof applied.entry !== 'string' || typeof applied.t1 !== 'number' || typeof applied.t2 !== 'number' || typeof applied.pd !== 'number') {
      throw new Error(`simulate returned invalid params for tissue "${tissue}"`)
    }
  }
}

/**
 * Check `simulate` parameters. Engines receive them over MCP, so they are input there.
 * @param value - candidate `params` argument.
 * @returns the parameters.
 * @throws Error naming the first problem.
 */
export function parseSimParams(value: unknown): SimParams {
  if (!isObject(value)) throw new Error('params must be an object')
  const { set, hash, tissues } = value
  if (typeof set !== 'string' || set === '') throw new Error('params.set must be a non-empty string')
  if (typeof hash !== 'string' || !PARAMS_HASH.test(hash)) throw new Error('params.hash must be sha256:<64 hex digits>')
  if (!isObject(tissues)) throw new Error('params.tissues must be an object')
  for (const [tissue, entry] of Object.entries(tissues)) {
    if (!isObject(entry) || typeof entry.id !== 'string' || typeof entry.yaml !== 'string') {
      throw new Error(`params.tissues["${tissue}"] must have a string id and yaml`)
    }
  }
  return value as unknown as SimParams
}

/**
 * Whether a value describes a stored part: a plain file name whose extension matches its element type.
 * @param value - candidate, from an engine reply or a stored `meta.json`.
 * @returns true for a well-formed part.
 */
export function isPartInfo(value: unknown): value is PartInfo {
  if (!isObject(value) || typeof value.file !== 'string' || !Array.isArray(value.shape) || !value.shape.every(n => Number.isInteger(n) && n >= 0)) return false
  return (value.dtype === 'complex64' && /^[a-z]+\.c64$/.test(value.file)) || (value.dtype === 'float32' && /^[a-z]+\.f32$/.test(value.file))
}

/**
 * Size of a stored part.
 * @param part - its shape and element type.
 * @returns the byte length of its file.
 */
export function partByteLength(part: Pick<PartInfo, 'shape' | 'dtype'>): number {
  return part.shape.reduce((a, b) => a * b, 1) * DTYPE_BYTES[part.dtype]
}

/**
 * Check an `engine_info` reply.
 * @param value - `structuredContent`.
 * @returns the engine info.
 */
export function parseEngineInfo(value: unknown): EngineInfo {
  if (!isObject(value) || typeof value.engine !== 'string' || typeof value.engineVersion !== 'string') throw new Error('engine_info returned no engine and engineVersion')
  if (value.protocol !== SIM_PROTOCOL) throw new Error(`the engine speaks ${String(value.protocol)}, expected ${SIM_PROTOCOL}`)
  return value as unknown as EngineInfo
}

/**
 * Check a `list_phantoms` reply.
 * @param value - `structuredContent`.
 * @returns the phantoms.
 */
export function parsePhantoms(value: unknown): PhantomInfo[] {
  if (!isObject(value) || !Array.isArray(value.phantoms)) throw new Error('list_phantoms returned no phantoms')
  for (const p of value.phantoms) if (!isObject(p) || typeof p.id !== 'string' || typeof p.hash !== 'string') throw new Error('list_phantoms returned a phantom without id or hash')
  return value.phantoms as PhantomInfo[]
}

/**
 * Decode a stored part into floats: re/im interleaved for complex64, plain values for float32.
 * @param bytes - file content.
 * @param part - its shape and element type.
 * @returns the values.
 */
export function decodePart(bytes: ArrayBuffer, part: Pick<PartInfo, 'shape' | 'dtype'>): Float32Array {
  const expected = partByteLength(part)
  if (bytes.byteLength !== expected) throw new Error(`part has ${bytes.byteLength} bytes, expected ${expected}`)
  return new Float32Array(bytes)
}

const nearest = (x: number) => x - Math.floor(x) === 0.5 ? 2 * Math.round(x / 2) : Math.round(x)

/** Match slab.py's centred crop (same parity as the phantom) and Python's ties-to-even rounding. */
export function slabCrop(n: number, voxel: number, size: number, offset: number) {
  const count = Math.min(n, Math.max(n % 2 ? 1 : 2, n - 2 * nearest((n - size / voxel) / 2)))
  const start = Math.min(n - count, Math.max(0, (n - count) / 2 + nearest(offset / voxel)))
  return { start, count, offset: (start + count / 2 - n / 2) * voxel, size: count * voxel }
}

/** Plane containing a requested position. Resolve boundary roundoff as in both engines' cut_slab. */
export function slabIndex(n: number, voxel: number, position: number): number {
  return Math.min(n - 1, Math.floor(Math.round((position / voxel + n / 2) * 1e6) / 1e6))
}
