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
const NO_ADC = '[BLOCKS]\n 1 10 1 0 0 1 0 0\n'

let scratch: string
let sim: PulseSimService
let ctx: Context
const session = Session.create(brandString<SessionId>('run-spec'))

const revision = (rev: number, seq: string): RevisionRecord => ({ rev, seq, modelHash: `sha256:${String(rev).repeat(64)}` }) as unknown as RevisionRecord
const revisions = [revision(1, 'gre2d'), revision(2, 'tse-multi-echo'), revision(3, 'no-adc')]

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'pulseos-sim-run-'))
  const seqDir = join(scratch, 'seq')
  await mkdir(seqDir)
  const files = new Map<RevisionRecord, string>()
  for (const [rev, text] of [[revisions[0]!, SEQ], [revisions[1]!, SEQ.replace(' 8 100', ' 16 100')], [revisions[2]!, NO_ADC]] as const) {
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
    engines: { fake: { launcher: 'fake', fakeDelayMs: 0 } as EngineConfig }, idleShutdownMs: 0 })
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
  it('takes the <engine>/<phantom> default over the phantom default and stores Z per tissue with the tissue maps', async () => {
    const brain = await succeeded({ phantom: 'brain-cest' })
    expect(brain.params?.set).toBe('brainweb-3t')
    if (brain.kind !== 'spectrum') throw new Error('expected a spectrum run')
    expect(brain.spectrum).toMatchObject({ tissues: ['csf', 'gm', 'wm'], meanOf: ['gm', 'wm'] })
    const { parts } = await sim.result(brain.resultKey)
    expect(parts.tissues?.shape).toEqual([3, 17])
    expect(parts.maps?.shape).toEqual([3, 4, 12, 12])
    const maps = await sim.part(brain.resultKey, 'maps')
    expect(maps.bytes.byteLength).toBe(3 * 4 * 12 * 12 * 4)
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
