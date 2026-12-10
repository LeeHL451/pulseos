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

/** Tool names of the contract. */
export const SIM_TOOLS = { info: 'engine_info', phantoms: 'list_phantoms', simulate: 'simulate' } as const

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
  /** Axial slice of a 3D phantom for a 2D sequence, in mm from the phantom's centre (MRzero). */
  slice?: number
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

/** Names of the stored arrays of an image result. */
export type ImagePart = 'signal' | 'kspace' | 'image'
export const IMAGE_PARTS: readonly ImagePart[] = ['image', 'kspace', 'signal']
/**
 * Stored arrays of a spectrum result, all float32. `spectrum` is `[3, n]` with rows offset (ppm),
 * Z = Mz / M0 and MTRasym (NaN where the mirrored offset was not measured), in acquisition order.
 * A phantom with tissue maps adds `tissues`, Z per tissue `[T, n]` (same offsets), and `maps`, the
 * proton-density-weighted tissue fractions `[T, nz, ny, nx]`; tissues in `SpectrumStats.tissues`
 * order. A voxel's Z is sum_t(maps[t] * tissues[t]) / sum_t(maps[t]).
 */
export type SpectrumPart = 'spectrum' | 'tissues' | 'maps'
export type SimPart = ImagePart | SpectrumPart
export const SIM_PARTS: readonly SimPart[] = [...IMAGE_PARTS, 'spectrum', 'tissues', 'maps']

/** Bytes per element of each stored element type. */
export const DTYPE_BYTES = { complex64: 8, float32: 4 } as const
export type PartDtype = keyof typeof DTYPE_BYTES

/** One stored array, little-endian and row-major: interleaved complex64 (`.c64`) or float32 (`.f32`). */
export interface PartInfo { file: string; shape: number[]; dtype: PartDtype }

/** Acquisition grid the engine inferred from the ADC trajectory. */
export interface SimGrid {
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
  return {
    warnings: [], timing: {}, device: 'unknown', phantomHash: '',
    ...value,
  } as unknown as SimulateReply
}

function parseAppliedParams(value: unknown): void {
  if (!isObject(value) || typeof value.set !== 'string' || typeof value.hash !== 'string' || !isObject(value.tissues)) throw new Error('simulate returned invalid params')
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
