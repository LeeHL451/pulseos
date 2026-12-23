/**
 * Fake simulation engine: a real MCP server over stdio implementing `pulseos.sim/1` without a
 * simulator, for tests and CI. It reads the ADC layout from the `.seq` text, draws six analytic
 * vials whose brightness depends on the sequence hash and the parameter-set hash (so revisions and
 * sets differ), and computes k-space by DFT. It reports the T1, T2 and PD it read from each tissue's
 * `water_pool`, and as `ignoredPools` the MT and CEST pools of the entries it was given (it simulates the water pool only). It reports progress once per ADC line and honours cancellation between lines.
 *
 * Phantom `voxel` is a stand-in for a spectral engine: it needs a parameter set (`params`)
 * and returns an analytic Z-spectrum (a water dip and an amide dip whose depth depends on the
 * parameter set) over the sequence's `offsets_ppm`, or over -4 to 4 ppm when it defines none.
 *
 * Phantom `brain-cest` is the 3D stand-in for the bmc engine's head (12 x 12 x 4 voxels, 200 x 200 x 80 mm). Like
 * bmc it takes the slice settings (`slice`, `orientation`, `fov`, `offset`, `slices`, `spacing`; checked by
 * `parseSliceSettings`) and rejects any other setting. A sequence whose `Name` definition contains `3d` (as `gre3d`
 * does) is treated as 3D and gets the whole volume, `maps` as `[T, nz, ny, nx]` and no `slice` in the reply (plus a
 * warning when slice settings were sent). Every other sequence is 2D and gets one slab per slice: the voxel slab
 * holding each position (the stack is centred on `slice`, default 0 mm, the phantom centre) along the normal of
 * `orientation`, cut to the `fov` region around `offset`, `maps` as `[T, S, nv, nu]`, and `slice` in the reply. A
 * position outside the phantom is an input error; a `fov` beyond the phantom is clamped and a region moved inside.
 * The reported spectrum is the gm/wm mean over the voxels that were simulated. Its `phantom_scout` stores the
 * tissue index + 1 of each voxel, scaled to a peak of 1, with every default centre at 0 mm.
 *
 * Run: `node fake-engine.ts --out <dir> [--delay-ms N]`. Test hooks: phantom `broken` fails with
 * an engine error; a `.seq` text without `[ADC]` fails as invalid input.
 * @module @pulseos/sim-service/fake-engine
 */
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import { fovPair, parseSliceSettings, slabCrop, slabIndex, SLICE_ORIENTATIONS, SLICE_SETTING_KEYS, type AppliedSlice } from '@pulseos/sim-protocol'

const { values } = parseArgs({ options: { out: { type: 'string' }, 'delay-ms': { type: 'string', default: '2' } } })
if (values.out === undefined) throw new Error('fake-engine: --out is required')
const OUT = values.out
const DELAY_MS = Number(values['delay-ms'])

const VIALS = [
  { x: -0.25, y: -0.22, t1: 0.4 }, { x: 0, y: -0.22, t1: 0.8 }, { x: 0.25, y: -0.22, t1: 1.6 },
  { x: -0.25, y: 0.22, t1: 1.2 }, { x: 0, y: 0.22, t1: 1 }, { x: 0.25, y: 0.22, t1: 4 },
]
/** Grid of the fake 3D brain: wm inside r < 0.25, gm to 0.4, csf to 0.5 (fractions of the FOV), the same in every slice. */
const BRAIN = { n: 12, nz: 4 }
const BRAIN_DIMS = [BRAIN.n, BRAIN.n, BRAIN.nz] as const
const BRAIN_EXTENT_MM = [200, 200, 80] as const
const VOXEL_MM = BRAIN_EXTENT_MM.map((mm, axis) => mm / BRAIN_DIMS[axis]!)

function brainTissue(x: number, y: number): number {
  const r = Math.hypot((x + 0.5) / BRAIN.n - 0.5, (y + 0.5) / BRAIN.n - 0.5)
  return r < 0.25 ? 2 : r < 0.4 ? 1 : r < 0.5 ? 0 : -1
}

/** The brain voxels a `brain-cest` simulation covers: the tissue index (or -1) of each, in `maps` order `[nk, nv, nu]`. */
interface BrainCut { shape: [number, number, number]; tissue: Int8Array; slice?: AppliedSlice }

const round3 = (value: number) => Math.round(value * 1e3) / 1e3
const SLICE_KEYS: readonly string[] = SLICE_SETTING_KEYS

/** Whether the sequence is a 3D one: its `Name` definition contains `3d`. */
const is3d = (seqText: string) => /^Name\s+\S*3d/im.test(seqText)

function cutBrain(seqText: string, settings: Record<string, unknown>): BrainCut & { warnings: string[] } {
  const given = parseSliceSettings(settings)
  if (is3d(seqText)) {
    const tissue = new Int8Array(BRAIN.nz * BRAIN.n * BRAIN.n)
    for (let k = 0; k < BRAIN.nz; k++) for (let y = 0; y < BRAIN.n; y++) for (let x = 0; x < BRAIN.n; x++) tissue[(k * BRAIN.n + y) * BRAIN.n + x] = brainTissue(x, y)
    return { shape: [BRAIN.nz, BRAIN.n, BRAIN.n], tissue, warnings: Object.keys(given).length === 0 ? [] : ['the sequence is 3D: slice, orientation and fov were ignored and the whole volume was simulated'] }
  }
  const orientation = given.orientation ?? 'axial'
  const { normal, inPlane: [au, av] } = SLICE_ORIENTATIONS[orientation]
  const centre = given.slice ?? 0
  const count = given.slices ?? 1
  const spacing = given.spacing ?? VOXEL_MM[normal]!
  const wanted = Array.from({ length: count }, (_, i) => centre + (i - (count - 1) / 2) * spacing)
  const half = BRAIN_EXTENT_MM[normal] / 2
  const outside = wanted.find(p => Math.abs(p) > half)
  if (outside !== undefined) throw new Error(`slice ${outside} mm is outside the phantom (+/- ${half} mm along the ${orientation} normal)`)
  const planes = wanted.map(p => slabIndex(BRAIN_DIMS[normal], VOXEL_MM[normal]!, p))
  if (new Set(planes).size !== count) throw new Error('multiple slices sample the same voxel plane; increase the spacing or move the stack')
  const [fu, fv] = given.fov === undefined ? [Infinity, Infinity] : fovPair(given.fov)
  const [ou, ov] = given.offset ?? [0, 0]
  const { count: nu, start: u0 } = slabCrop(BRAIN_DIMS[au], VOXEL_MM[au]!, fu, ou)
  const { count: nv, start: v0 } = slabCrop(BRAIN_DIMS[av], VOXEL_MM[av]!, fv, ov)
  const tissue = new Int8Array(count * nu * nv)
  planes.forEach((k, s) => {
    for (let j = 0; j < nv; j++) {
      for (let i = 0; i < nu; i++) {
        const at = [0, 0, 0]
        at[normal] = k
        at[au] = u0 + i
        at[av] = v0 + j
        tissue[(s * nv + j) * nu + i] = brainTissue(at[0]!, at[1]!)
      }
    }
  })
  const centres = planes.map(k => round3((k + 0.5) * VOXEL_MM[normal]! - half))
  const offset = [round3((u0 + nu / 2 - BRAIN_DIMS[au] / 2) * VOXEL_MM[au]!), round3((v0 + nv / 2 - BRAIN_DIMS[av] / 2) * VOXEL_MM[av]!)] as [number, number]
  const slice: AppliedSlice = {
    orientation, position: round3((centres[0]! + centres.at(-1)!) / 2), thickness: round3(VOXEL_MM[normal]!), fov: [round3(nu * VOXEL_MM[au]!), round3(nv * VOXEL_MM[av]!)],
    ...(offset[0] !== 0 || offset[1] !== 0 ? { offset } : {}),
    ...(count > 1 ? { slices: count, spacing: round3(spacing), positions: centres } : {}),
  }
  return { shape: [count, nv, nu], tissue, slice, warnings: [] }
}

const PHANTOMS = [
  { id: 'tubes', title: 'Fake vials', description: 'Six analytic vials (fake engine).', dims: [64, 64, 1], fov: [0.2, 0.2, 0.003], tissues: ['fat-like', 'wm-like', 'gm-like', 'long-T2', 'short-T2', 'csf-like'], hash: 'sha256:fake-tubes-1' },
  { id: 'brainweb-axial', title: 'Fake brain', description: 'Stand-in for the BrainWeb slice (fake engine).', dims: [64, 64, 1], fov: [0.2, 0.2, 0.003], tissues: ['gm', 'wm', 'csf', 'vessels', 'fat'], hash: 'sha256:fake-brain-1' },
  { id: 'broken', title: 'Broken', description: 'Always fails (test hook).', dims: [1, 1, 1], fov: [0.2, 0.2, 0.003], tissues: [], hash: 'sha256:fake-broken-1' },
  { id: 'voxel', title: 'Fake voxel', description: 'One voxel with an analytic Z-spectrum (fake engine).', dims: [1, 1, 1], fov: [0, 0, 0], tissues: [], hash: 'sha256:fake-voxel-1' },
  { id: 'brain-cest', title: 'Fake 3D brain', description: 'Nested shells of wm, gm and csf with one analytic Z-spectrum per tissue (fake engine).', dims: [BRAIN.n, BRAIN.n, BRAIN.nz], fov: [0.2, 0.2, 0.08], tissues: ['csf', 'gm', 'wm'], hash: 'sha256:fake-brain-cest-1' },
]

const lorentzian = (ppm: number, centre: number, width: number) => 1 / (1 + ((ppm - centre) / (width / 2)) ** 2)

/** Offsets of the fake Z-spectrum: the sequence's `offsets_ppm` definition, else -4 to 4 ppm in 0.5 ppm steps. */
function spectrumOffsets(seqText: string): number[] {
  const match = /^offsets_ppm\s+(.+)$/m.exec(seqText)
  return match === null ? Array.from({ length: 17 }, (_, i) => -4 + i / 2) : match[1]!.trim().split(/\s+/).map(Number)
}

/** ADC count and samples per ADC from the Pulseq text. */
function adcLayout(seqText: string): { count: number; samples: number } | undefined {
  const section = (name: string) => {
    const match = new RegExp(`\\[${name}\\]\\n([\\s\\S]*?)(?:\\n\\[|$)`).exec(seqText)
    return match === null ? [] : match[1]!.split('\n').map(l => l.trim()).filter(l => l !== '' && !l.startsWith('#')).map(l => l.split(/\s+/).map(Number))
  }
  const adcs = section('ADC')
  if (adcs.length === 0) return undefined
  const count = section('BLOCKS').filter(cols => (cols[6] ?? 0) !== 0).length
  return { count, samples: adcs[0]![1]! }
}

/** T1, T2 and PD of an entry, from the numbers in its `water_pool` block. */
function waterPool(yaml: string): { t1: number; t2: number; pd: number } {
  const block = /water_pool:\s*\{([^}]*)\}/.exec(yaml)?.[1] ?? ''
  const field = (name: string) => Number(new RegExp(`\\b${name}:\\s*([-+0-9.eE]+)`).exec(block)?.[1] ?? Number.NaN)
  return { t1: field('t1'), t2: field('t2'), pd: field('f') }
}

/** MT and CEST pools of an entry: each names its exchange rate `k`, which the water pool has not. A stand-in for the real engines' YAML parsing. */
function exchangePools(yaml: string): number {
  return (yaml.replace(/#.*/g, '').match(/\bk\s*:/g) ?? []).length
}

function hashUnit(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  return ((h >>> 0) % 1000) / 1000
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms)
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('cancelled')) }, { once: true })
})

const text = (value: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text: value }], ...(isError ? { isError } : {}) })

function createServer(): McpServer {
  const server = new McpServer({ name: 'pulseos-fake-engine', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.registerTool('engine_info', { description: 'Engine info.', inputSchema: z.object({}) }, async () => {
    const info = { protocol: 'pulseos.sim/1', engine: 'fake', title: 'Fake engine (tests)', version: '1.0.0', engineVersion: '1', device: 'cpu', gpu: null, license: 'MIT' }
    return { ...text(JSON.stringify(info)), structuredContent: info }
  })
  server.registerTool('list_phantoms', { description: 'Phantoms.', inputSchema: z.object({}) }, async () => {
    const body = { phantoms: PHANTOMS }
    return { ...text(JSON.stringify(body)), structuredContent: body }
  })
  server.registerTool('phantom_scout', {
    description: 'Fake scout.',
    inputSchema: z.object({ phantom: z.string(), resultKey: z.string() }),
  }, async (args): Promise<CallToolResult> => {
    if (!/^[0-9a-f]{64}$/.test(args.resultKey)) return text('resultKey must be 64 lowercase hex digits', true)
    if (args.phantom !== 'brain-cest') return text(`phantom "${args.phantom}" is one slice; there is no volume to plan on`, true)
    const scout = new Float32Array(BRAIN.nz * BRAIN.n * BRAIN.n)
    for (let k = 0; k < BRAIN.nz; k++) for (let y = 0; y < BRAIN.n; y++) for (let x = 0; x < BRAIN.n; x++) scout[(k * BRAIN.n + y) * BRAIN.n + x] = (brainTissue(x, y) + 1) / 3
    const reply = { resultKey: args.resultKey, parts: { scout: { file: 'scout.f32', shape: [BRAIN.nz, BRAIN.n, BRAIN.n], dtype: 'float32' } }, phantomHash: 'sha256:fake-brain-cest-1', centres: { axial: 0, coronal: 0, sagittal: 0 } }
    const target = join(OUT, args.resultKey)
    const staging = `${target}.${process.pid}.tmp`
    await mkdir(staging, { recursive: true })
    await writeFile(join(staging, 'scout.f32'), scout)
    await writeFile(join(staging, 'meta.json'), JSON.stringify({ protocol: 'pulseos.sim/1', ...reply }))
    await rename(staging, target).catch(() => undefined)
    return { ...text(JSON.stringify({ resultKey: args.resultKey })), structuredContent: reply }
  })
  server.registerTool('simulate', {
    description: 'Fake simulation.',
    inputSchema: z.object({
      seqText: z.string(), seqHash: z.string(), phantom: z.string(), resultKey: z.string(),
      settings: z.record(z.string(), z.unknown()).optional(),
      params: z.object({ set: z.string(), hash: z.string(), tissues: z.record(z.string(), z.object({ id: z.string(), yaml: z.string() })) }).optional(),
    }),
  }, async (args, ctx): Promise<CallToolResult> => {
    if (!/^[0-9a-f]{64}$/.test(args.resultKey)) return text('resultKey must be 64 lowercase hex digits', true)
    if (args.phantom === 'broken') return text('engine error: the fake engine failed on purpose', true)
    if (!PHANTOMS.some(p => p.id === args.phantom)) return text(`unknown phantom "${args.phantom}"`, true)
    const layout = adcLayout(args.seqText)
    if (layout === undefined) return text('the sequence has no [ADC] section', true)
    if (args.phantom === 'voxel' || args.phantom === 'brain-cest') {
      if (args.params === undefined) return text(`the fake engine needs a parameter set for the ${args.phantom} phantom`, true)
      const offsets = spectrumOffsets(args.seqText)
      const brain = args.phantom === 'brain-cest'
      const settings = args.settings ?? {}
      const unknown = Object.keys(settings).filter(key => !brain || !SLICE_KEYS.includes(key))
      if (unknown.length > 0) return text(`the ${args.phantom} phantom does not take the setting${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}`, true)
      let cut: ReturnType<typeof cutBrain> | undefined
      try {
        cut = brain ? cutBrain(args.seqText, settings) : undefined
      } catch (error) {
        return text((error as Error).message, true)
      }
      const names = ['csf', 'gm', 'wm']
      // Per tissue: the amide depth follows its entry's YAML; csf has none. The voxel uses the set's hash.
      const amideOf = (tissue: string) => {
        const entry = args.params!.tissues[tissue] ?? args.params!.tissues['*']
        return tissue === 'csf' ? 0 : 0.02 + 0.08 * hashUnit(entry === undefined ? args.params!.hash : entry.yaml + tissue)
      }
      const tissueZ = (amide: number) => (ppm: number) => 1 - 0.95 * lorentzian(ppm, 0, 2.4) - amide * lorentzian(ppm, 3.5, 1)
      // The reported spectrum of the brain is the gm/wm mean by voxel count over the cut; the voxel is its one tissue.
      const counts = [0, 0, 0]
      for (const t of cut?.tissue ?? []) if (t >= 0) counts[t]!++
      if (brain && (counts[1]! + counts[2]!) === 0) return text('the slice contains no brain tissue', true)
      const zOf = brain
        ? (ppm: number) => (counts[1]! * tissueZ(amideOf('gm'))(ppm) + counts[2]! * tissueZ(amideOf('wm'))(ppm)) / (counts[1]! + counts[2]!)
        : tissueZ(0.02 + 0.08 * hashUnit(args.params.hash))
      const n = offsets.length
      const spectrum = new Float32Array(3 * n)
      for (const [i, ppm] of offsets.entries()) {
        if (ctx.mcpReq.signal.aborted) return text('cancelled', true)
        spectrum[i] = ppm
        spectrum[n + i] = zOf(ppm)
        spectrum[2 * n + i] = ppm >= 0 && offsets.includes(-ppm) ? zOf(-ppm) - zOf(ppm) : Number.NaN
        // oxlint-disable-next-line no-underscore-dangle -- `_meta` is the MCP wire name.
        const progressToken = ctx.mcpReq._meta?.progressToken
        if (progressToken !== undefined) await ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken, progress: i + 1, total: n, message: `offset ${i + 1}/${n}` } })
        if (DELAY_MS > 0) {
          try {
            await sleep(DELAY_MS, ctx.mcpReq.signal)
          } catch {
            return text('cancelled', true)
          }
        }
      }
      const point = (ppm: number) => ({ ppm, z: zOf(ppm), mtrAsym: ppm >= 0 && offsets.includes(-ppm) ? zOf(-ppm) - zOf(ppm) : null })
      const lowest = offsets.reduce((best, ppm) => (zOf(ppm) < zOf(best) ? ppm : best))
      const reply = {
        resultKey: args.resultKey, kind: 'spectrum', parts: {
          spectrum: { file: 'spectrum.f32', shape: [3, n], dtype: 'float32' },
          ...(brain ? { tissues: { file: 'tissues.f32', shape: [3, n], dtype: 'float32' }, maps: { file: 'maps.f32', shape: [3, ...cut!.shape], dtype: 'float32' } } : {}),
        },
        spectrum: {
          points: n, offsetRange: [Math.min(...offsets), Math.max(...offsets)], m0: null, m0Scans: 0, min: { ppm: lowest, z: zOf(lowest) },
          markers: [{ name: 'APT', target: 3.5 }, { name: 'NOE', target: -3.5 }].filter(m => offsets.includes(m.target)).map(m => ({ name: m.name, ...point(m.target) })),
          mtrAsymPeak: offsets.includes(3.5) && offsets.includes(-3.5) ? { ppm: 3.5, mtrAsym: zOf(-3.5) - zOf(3.5) } : null,
          pools: ['water', 'amide'], b0: 3,
          ...(brain ? { tissues: names, meanOf: ['gm', 'wm'] } : {}),
        },
        timing: { simulateMs: n * DELAY_MS }, warnings: cut?.warnings ?? [], device: 'cpu', phantomHash: brain ? 'sha256:fake-brain-cest-1' : 'sha256:fake-voxel-1',
        ...(cut?.slice === undefined ? {} : { slice: cut.slice }),
      }
      const target = join(OUT, args.resultKey)
      const staging = `${target}.${process.pid}.tmp`
      await mkdir(staging, { recursive: true })
      await writeFile(join(staging, 'spectrum.f32'), spectrum)
      if (brain) {
        const tissues = new Float32Array(names.length * n)
        names.forEach((tissue, t) => offsets.forEach((ppm, i) => { tissues[t * n + i] = tissueZ(amideOf(tissue))(ppm) }))
        const cells = cut!.tissue.length
        const maps = new Float32Array(names.length * cells)
        cut!.tissue.forEach((t, cell) => { if (t >= 0) maps[t * cells + cell] = 1 })
        await writeFile(join(staging, 'tissues.f32'), tissues)
        await writeFile(join(staging, 'maps.f32'), maps)
      }
      await writeFile(join(staging, 'meta.json'), JSON.stringify({ protocol: 'pulseos.sim/1', ...reply }))
      await rename(staging, target).catch(() => undefined)
      return { ...text(JSON.stringify({ resultKey: args.resultKey })), structuredContent: reply }
    }
    const ny = layout.count
    const nx = layout.samples
    // oxlint-disable-next-line no-underscore-dangle -- `_meta` is the MCP wire name.
    const token = ctx.mcpReq._meta?.progressToken
    const contrast = hashUnit(args.seqHash + (args.params?.hash ?? ''))
    const phantom = PHANTOMS.find(p => p.id === args.phantom)!
    // Image: vials at fractions of the FOV; brightness falls with T1, scaled by the sequence hash.
    const image = new Float32Array(nx * ny * 2)
    const means: Record<string, number> = {}
    for (const [index, vial] of VIALS.entries()) {
      const tissue = phantom.tissues[index]
      if (tissue === undefined) continue
      const value = (1 - Math.exp(-0.5 / vial.t1)) * (0.5 + contrast)
      means[tissue] = value
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          const dx = (x + 0.5) / nx - 0.5 - vial.x / 1.25
          const dy = (y + 0.5) / ny - 0.5 - vial.y / 1.25
          if (dx * dx + dy * dy < 0.012) image[(y * nx + x) * 2] = value
        }
      }
    }
    const kspace = new Float32Array(nx * ny * 2)
    for (let ky = 0; ky < ny; ky++) {
      if (ctx.mcpReq.signal.aborted) return text('cancelled', true)
      for (let kx = 0; kx < nx; kx++) {
        let re = 0
        let im = 0
        for (let y = 0; y < ny; y++) {
          for (let x = 0; x < nx; x++) {
            const v = image[(y * nx + x) * 2]!
            if (v === 0) continue
            const phase = -2 * Math.PI * ((kx - nx / 2) * x / nx + (ky - ny / 2) * y / ny)
            re += v * Math.cos(phase)
            im += v * Math.sin(phase)
          }
        }
        kspace[(ky * nx + kx) * 2] = re
        kspace[(ky * nx + kx) * 2 + 1] = im
      }
      if (token !== undefined) await ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: token, progress: ky + 1, total: ny, message: `line ${ky + 1}/${ny}` } })
      if (DELAY_MS > 0) {
        try {
          await sleep(DELAY_MS, ctx.mcpReq.signal)
        } catch {
          return text('cancelled', true)
        }
      }
    }
    let peak = 0
    for (let i = 0; i < kspace.length; i += 2) peak = Math.max(peak, Math.hypot(kspace[i]!, kspace[i + 1]!))
    const target = join(OUT, args.resultKey)
    const staging = `${target}.${process.pid}.tmp`
    await mkdir(staging, { recursive: true })
    const parts = {
      image: { file: 'image.c64', shape: [ny, nx], dtype: 'complex64' },
      kspace: { file: 'kspace.c64', shape: [ny, nx], dtype: 'complex64' },
      signal: { file: 'signal.c64', shape: [ny, nx], dtype: 'complex64' },
    }
    await writeFile(join(staging, 'image.c64'), image)
    await writeFile(join(staging, 'kspace.c64'), kspace)
    await writeFile(join(staging, 'signal.c64'), kspace)
    const ignoredPools = args.params === undefined ? 0 : [...new Map(Object.values(args.params.tissues).map(entry => [entry.id, entry.yaml]))].reduce((sum, [, yaml]) => sum + exchangePools(yaml), 0)
    const applied = args.params === undefined ? undefined : {
      set: args.params.set, hash: args.params.hash,
      tissues: Object.fromEntries(Object.entries(args.params.tissues).map(([tissue, entry]) => [tissue, { entry: entry.id, ...waterPool(entry.yaml) }])),
      ...(ignoredPools > 0 ? { ignoredPools } : {}),
    }
    const reply = {
      resultKey: args.resultKey, parts,
      stats: { signalPeak: peak, echoPeak: peak, centreLine: Math.floor(ny / 2), imageMax: 0.5 + contrast, imageMean: 0.1, noiseStd: 0, tissueMeans: means, simResolution: nx, repetitions: ny },
      timing: { simulateMs: ny * DELAY_MS }, grid: { nx, ny, fov: [0.2, 0.2], cartesian: true, samplesPerAdc: nx, adcCount: ny },
      warnings: [], device: 'cpu', phantomHash: phantom.hash,
      ...(applied === undefined ? {} : { params: applied }),
    }
    await writeFile(join(staging, 'meta.json'), JSON.stringify({ protocol: 'pulseos.sim/1', ...reply }))
    await rename(staging, target).catch(() => undefined)
    return { ...text(JSON.stringify({ resultKey: args.resultKey })), structuredContent: reply }
  })
  return server
}

serveStdio(createServer)
