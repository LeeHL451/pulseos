/**
 * `ctx.pulseSim.run` against the fake engine over real MCP stdio: which parameter set a run uses,
 * what it records, what the result cache keys on, and how failures read. The sequence service is a
 * stand-in that serves revisions whose `.seq` text the test writes.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Session, type SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { RevisionRecord } from '@pulseos/seq-protocol'
import { syncedYamlPath } from '@pulseos/sim-library'
import PulseSimService, { SimRequestError, type EngineConfig, type SimOutcome, type SimRequest } from '../src/index.ts'

const SEQ = `[BLOCKS]\n 1 10 1 0 0 1 0 0\n 2 10 0 1 0 0 1 0\n 3 10 0 1 0 0 1 0\n\n[ADC]\n1 8 100 0 0 0\n`
const SEQ_3D = `[DEFINITIONS]\nName gre3d\n\n${SEQ}`
const NO_ADC = '[BLOCKS]\n 1 10 1 0 0 1 0 0\n'

let scratch: string
let sim: PulseSimService
let ctx: Context
const session = Session.create(brandString<SessionId>('run-spec'))

const revision = (rev: number, seq: string): RevisionRecord => ({ rev, seq, modelHash: `sha256:${String(rev).repeat(64)}` }) as unknown as RevisionRecord
const revisions = [revision(1, 'gre2d'), revision(2, 'tse-multi-echo'), revision(3, 'no-adc'), revision(4, 'gre3d')]

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'pulseos-sim-run-'))
  const seqDir = join(scratch, 'seq')
  await mkdir(seqDir)
  const files = new Map<RevisionRecord, string>()
  for (const [rev, text] of [[revisions[0]!, SEQ], [revisions[1]!, SEQ.replace(' 8 100', ' 16 100')], [revisions[2]!, NO_ADC], [revisions[3]!, SEQ_3D]] as const) {
    const file = join(seqDir, `r${rev.rev}.seq`)
    await writeFile(file, text)
    files.set(rev, file)
  }
  const dataDir = join(scratch, 'data')
  await mkdir(join(dataDir, 'sim-library'), { recursive: true })
  await writeFile(syncedYamlPath(dataDir, 'Wang_3T--GM_3T_001_bmsim'), 'not the pinned file\n')
  ctx = new Context()
  ctx.provide('pulseSeq', {
    current: () => revisions.at(-1),
    revision: (_: Session, rev: number) => revisions.find(r => r.rev === rev),
    seqPath: (r: RevisionRecord) => files.get(r)!,
  })
  ctx.provide('sessionProjections', { register: () => Promise.resolve({ stateOf: () => ({ runs: [], lastFailure: null }) }) })
  await ctx.plugin(PulseSimService, {
    dataDir, defaultEngine: 'fake',
    defaultParams: { 'brainweb-axial': 'brainweb-3t', tubes: 'tubes-3t', 'brain-cest': 'brainweb-3t-csf', 'fake/brain-cest': 'brainweb-3t' },
    engines: { fake: { launcher: 'fake', fakeDelayMs: 0 } as EngineConfig }, idleShutdownMs: 0,
    // Nothing here may reach the real network: an upstream entry that is not synced is fetched from a closed port.
    libraryBaseUrl: 'http://127.0.0.1:1' })
  sim = ctx.pulseSim
}, 30_000)

afterAll(async () => {
  await ctx?.fiber.dispose()
  await rm(scratch, { recursive: true, force: true })
})

async function run(request: Partial<SimRequest> = {}): Promise<SimOutcome> {
  const job = await sim.run(session, { rev: 1, author: 'user', cause: 'test', ...request })
  return job.done
}

async function succeeded(request: Partial<SimRequest> = {}) {
  const outcome = await run(request)
  if (!outcome.ok) throw new Error(outcome.failure.error.message)
  return outcome.run
}

async function failure(request: Partial<SimRequest> = {}) {
  const outcome = await run(request)
  if (outcome.ok) throw new Error('expected a failure')
  return outcome.failure
}

describe('parameter set of a run', () => {
  it('uses the default set of the phantom and records it', async () => {
    const tubes = await succeeded({ phantom: 'tubes' })
    expect(tubes.params).toMatchObject({ set: 'tubes-3t', hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) })
    expect(tubes.params!.entries).toEqual({
      'fat-like': 'tubes-3t-fat-like', 'wm-like': 'tubes-3t-wm-like', 'gm-like': 'tubes-3t-gm-like',
      'long-T2': 'tubes-3t-long-T2', 'short-T2': 'tubes-3t-short-T2', 'csf-like': 'tubes-3t-csf-like',
    })
    const brain = await succeeded({ phantom: 'brainweb-axial' })
    expect(brain.params?.set).toBe('brainweb-3t')
    expect(Object.keys(brain.params!.entries)).toEqual(['gm', 'wm', 'csf', 'vessels', 'fat'])
  })

  it('keys results on what the set contains: another set changes the key and the stats, the same set hits the cache', async () => {
    const first = await succeeded({ phantom: 'brainweb-axial' })
    const second = await succeeded({ phantom: 'brainweb-axial' })
    expect(second.cached).toBe(true)
    expect(second.resultKey).toBe(first.resultKey)
    const other = await succeeded({ phantom: 'brainweb-axial', params: 'brainweb-3t-gm' })
    expect(other.params?.set).toBe('brainweb-3t-gm')
    expect(other.resultKey).not.toBe(first.resultKey)
    expect(other.cached).toBe(false)
    if (other.kind === 'spectrum' || first.kind === 'spectrum') throw new Error('expected image runs')
    expect(other.stats.tissueMeans).not.toEqual(first.stats.tissueMeans)
    expect(Object.values(other.params!.entries)).toEqual(Array(5).fill('brainweb-3t-gm'))
  })

  it('stores what the engine reported it applied next to the result', async () => {
    const stored = await succeeded({ phantom: 'tubes' })
    const { meta } = await sim.result(stored.resultKey)
    expect(meta.params).toMatchObject({ set: 'tubes-3t', hash: stored.params!.hash, tissues: { 'fat-like': { entry: 'tubes-3t-fat-like', t1: 0.37, t2: 0.125, pd: 1 } } })
  })

  it('needs a set: a phantom without a default and a request without a set fails with the choices', async () => {
    await expect(sim.run(session, { rev: 1, phantom: 'broken', author: 'user', cause: 't' })).rejects.toThrow(SimRequestError)
    await expect(sim.run(session, { rev: 1, phantom: 'broken', author: 'user', cause: 't' })).rejects.toThrow(/phantom "broken" has no default parameter set.*Sets for it:.*brainweb-3t/)
  })
})

describe('MT and CEST pools of the entries in use', () => {
  const yaml = 'water_pool: {f: 1, t1: 1, t2: 0.1}\nmt_pool: {f: 0.1, t1: 1, t2: 1e-5, k: 20, dw: 0}\ncest_pool:\n  amide: {f: 0.001, t1: 1, t2: 0.1, k: 30, dw: 3.5}\nb0: 3\n'

  it('a water-only engine reports how many it ignored; the run record keeps it, also from the cache, and nothing else says so', async () => {
    const fresh = await succeeded({ phantom: 'tubes', inlineParams: { name: 'pools', yaml } })
    expect(fresh.params).toMatchObject({ set: 'pools', inline: true, ignoredPools: 2 })
    expect(fresh.warnings).toEqual([])
    const again = await succeeded({ phantom: 'tubes', inlineParams: { name: 'pools', yaml } })
    expect(again).toMatchObject({ cached: true, params: { ignoredPools: 2 } })
  })

  it('a set without such pools leaves ignoredPools out, and the engine is reported as not simulating exchange', async () => {
    const plain = await succeeded({ phantom: 'tubes' })
    expect(plain.params).not.toHaveProperty('ignoredPools')
    expect(sim.engines().find(e => e.id === 'fake')?.exchange).toBe(false)
  })
})

describe('failures name their cause', () => {
  it('an unknown set lists the sets', async () => {
    const failed = await failure({ phantom: 'tubes', params: 'nope' })
    expect(failed.error.kind).toBe('input')
    expect(failed.error.message).toMatch(/Unknown parameter set "nope".*brainweb-3t/)
    expect(failed.params).toBe('nope')
  })

  it('an upstream entry that is not synced says to sync, and so does a stale one', async () => {
    const missing = await failure({ phantom: 'tubes', params: 'Wang_3T--WM_3T_001_bmsim' })
    expect(missing.error.message).toMatch(/has not been downloaded.*pnpm run sim-library:sync/)
    const stale = await failure({ phantom: 'tubes', params: 'Wang_3T--GM_3T_001_bmsim' })
    expect(stale.error.message).toMatch(/is stale.*pnpm run sim-library:sync/)
  })

  it('a set that does not cover a tissue of the phantom names the tissue', async () => {
    const failed = await failure({ phantom: 'tubes', params: 'brainweb-3t' })
    expect(failed.error.kind).toBe('input')
    expect(failed.error.message).toMatch(/"brainweb-3t" has no parameters for tissue "fat-like"; it covers: gm, wm/)
  })

  it('a sequence other than gre2d reaches the engine under its own name', async () => {
    const tse = await succeeded({ rev: 2, phantom: 'tubes' })
    expect(tse).toMatchObject({ rev: 2, seq: 'tse-multi-echo' })
    expect(tse.kind === 'spectrum' ? undefined : tse.grid.nx).toBe(16)
  })

  it('an engine that rejects the sequence is reported with the revision, the sequence name, the engine and its reason', async () => {
    const failed = await failure({ rev: 3, phantom: 'tubes' })
    expect(failed.error).toEqual({ kind: 'input', message: 'the fake engine rejected r3 (no-adc): the sequence has no [ADC] section' })
    expect(failed.rev).toBe(3)
  })

  it('an engine failure says which engine failed on which revision', async () => {
    const failed = await failure({ phantom: 'broken', params: 'brainweb-3t-gm' })
    expect(failed.error.message).toBe('the fake engine failed on r1 (gre2d): engine error: the fake engine failed on purpose')
  })
})

describe('a spectral run on a 3D phantom', () => {
  it('takes the <engine>/<phantom> default over the phantom default and, for a 2D sequence, stores one axial slice with its tissue maps', async () => {
    const brain = await succeeded({ phantom: 'brain-cest' })
    expect(brain.params?.set).toBe('brainweb-3t')
    if (brain.kind !== 'spectrum') throw new Error('expected a spectrum run')
    expect(brain.spectrum).toMatchObject({ tissues: ['csf', 'gm', 'wm'], meanOf: ['gm', 'wm'] })
    expect(brain.slice).toEqual({ orientation: 'axial', position: 10, thickness: 20, fov: [200, 200] })
    expect(brain.warnings).toEqual([])
    const { parts } = await sim.result(brain.resultKey)
    expect(parts.tissues?.shape).toEqual([3, 17])
    expect(parts.maps?.shape).toEqual([3, 1, 12, 12])
    const maps = await sim.part(brain.resultKey, 'maps')
    expect(maps.bytes.byteLength).toBe(3 * 12 * 12 * 4)
  })

  it('cuts the slice the settings ask for, records it, and returns it from the cache', async () => {
    const settings = { orientation: 'coronal', slice: -30, fov: 100 } as const
    const coronal = await succeeded({ phantom: 'brain-cest', settings })
    expect(coronal.settings).toEqual(settings)
    expect(coronal.slice).toEqual({ orientation: 'coronal', position: -25, thickness: 16.667, fov: [100, 80] })
    expect((await sim.result(coronal.resultKey)).parts.maps?.shape).toEqual([3, 1, 4, 6])
    const again = await succeeded({ phantom: 'brain-cest', settings })
    expect(again.cached).toBe(true)
    expect(again.slice).toEqual(coronal.slice)
  })

  it('keeps the whole volume for a 3D sequence, with a warning when slice settings were sent', async () => {
    const whole = await succeeded({ rev: 4, phantom: 'brain-cest', settings: { orientation: 'sagittal' } })
    expect(whole.slice).toBeUndefined()
    expect(whole.warnings).toEqual(['the sequence is 3D: slice, orientation and fov were ignored and the whole volume was simulated'])
    expect((await sim.result(whole.resultKey)).parts.maps?.shape).toEqual([3, 4, 12, 12])
    expect((await succeeded({ rev: 4, phantom: 'brain-cest' })).warnings).toEqual([])
  })

  it('simulates a stack of slices in a region moved off centre, one map plane per slice', async () => {
    const settings: SimRequest['settings'] = { slice: 0, slices: 3, spacing: 20, fov: [100, 50], offset: [50, -25] }
    const stack = await succeeded({ phantom: 'brain-cest', settings })
    expect(stack.settings).toEqual(settings)
    // Wanted at -20, 0 and +20 mm; each slab is the 20 mm voxel holding its position.
    expect(stack.slice).toEqual({ orientation: 'axial', position: 10, thickness: 20, fov: [100, 66.667], offset: [50, -33.333], slices: 3, spacing: 20, positions: [-10, 10, 30] })
    expect((await sim.result(stack.resultKey)).parts.maps?.shape).toEqual([3, 3, 4, 6])
  })

  it('stores the scout of a 3D phantom once and serves it from the store after', async () => {
    const scout = await sim.scout('fake', 'brain-cest')
    expect(scout).toMatchObject({ engine: 'fake', shape: [4, 12, 12], centres: { axial: 0, coronal: 0, sagittal: 0 } })
    expect(scout.phantom.id).toBe('brain-cest')
    const part = await sim.part(scout.resultKey, 'scout')
    expect(part.bytes.byteLength).toBe(4 * 12 * 12 * 4)
    expect(await sim.scout('fake', 'brain-cest')).toEqual(scout)
    await expect(sim.scout('fake', 'tubes')).rejects.toThrow('is one slice')
    await expect(sim.scout('fake', 'nowhere')).rejects.toThrow('has no phantom "nowhere"')
  })

  it('rejects a slice outside the phantom, and settings the single-voxel phantom does not take', async () => {
    expect((await failure({ phantom: 'brain-cest', settings: { slice: 95 } })).error).toMatchObject({ kind: 'input', message: expect.stringContaining('outside the phantom') })
    expect((await failure({ phantom: 'brain-cest', settings: { fov: -1 } })).error.message).toContain('fov must be greater than 0')
    expect((await failure({ phantom: 'voxel', params: 'brainweb-3t-wm', settings: { slice: 0 } })).error.message).toContain('does not take the setting slice')
  })
})

describe('queue', () => {
  it('lets a newer request supersede a queued one only for the same phantom and parameter set', async () => {
    const jobs = await Promise.all([
      sim.run(session, { rev: 1, phantom: 'tubes', params: 'tubes-3t-wm-like', author: 'user', cause: 'blocker' }),
      sim.run(session, { rev: 1, phantom: 'brainweb-axial', params: 'brainweb-3t-gm', author: 'user', cause: 'a' }),
      sim.run(session, { rev: 2, phantom: 'brainweb-axial', params: 'brainweb-3t-wm', author: 'user', cause: 'b' }),
      sim.run(session, { rev: 2, phantom: 'brainweb-axial', params: 'brainweb-3t-gm', author: 'user', cause: 'c' }),
    ])
    const outcomes = await Promise.all(jobs.map(job => job.done))
    expect(outcomes.map(o => (o.ok ? 'ok' : o.failure.error.kind))).toEqual(['ok', 'superseded', 'ok', 'ok'])
  })
})

describe('parameter sets for pickers', () => {
  it('lists sets for a phantom first, then the single-entry sets, and marks unsynced ones unavailable', async () => {
    const sets = await sim.paramSets('brainweb-axial')
    expect(sets[0]).toMatchObject({ id: 'brainweb-3t', implicit: false, available: true })
    expect(sets.find(s => s.id === 'Wang_3T--WM_3T_001_bmsim')).toMatchObject({ implicit: true, available: false })
    expect(sets.some(s => s.id === 'tubes-3t')).toBe(false)
  })
})
