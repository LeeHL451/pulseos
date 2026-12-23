/**
 * First-run setup through `PulseSimService`: a managed local engine on a fake uv project is
 * provisioned on the first simulation, reports its progress, fails and retries cleanly, and stops
 * on Cancel. Real child processes end to end (fake uv, fake console script, the fake MCP engine).
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { EngineState } from '@pulseos/sim-protocol'
import { makeFakeProject, type FakeProject } from './fake-uv.ts'
import { startSim, type Harness } from './harness.ts'

let fake: FakeProject
let harness: Harness | undefined

beforeEach(async () => {
  fake = await makeFakeProject(await mkdtemp(join(tmpdir(), 'pulseos-setup-')))
})
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
  await rm(fake.root, { recursive: true, force: true })
})

async function start(): Promise<Harness> {
  const { project, script, phantomDir, uv } = fake
  harness = await startSim({
    defaultEngine: 'fake', uv, connectTimeoutMs: 20_000,
    engines: { fake: { launcher: 'local', project, script, env: { FAKE_PHANTOMS: phantomDir }, defaultPhantom: 'tubes' } },
  })
  return harness
}

const kinds = async (): Promise<string[]> => (await fake.calls()).map(c => c.split(' ')[0]!)
const engine = (h: Harness): EngineState => h.sim.engines()[0]!

describe('first simulation on a managed engine', () => {
  it('sets the engine up, shows the setup on the way, and then simulates', async () => {
    await fake.mark('uv-delay', '0.4')
    const h = await start()
    expect(engine(h)).toMatchObject({ status: 'stopped', setup: null })
    const seen: { status: string; step: string | undefined; lines: string[] | undefined }[] = []
    h.sim.onChange(() => { const e = engine(h); seen.push({ status: e.status, step: e.setup?.step, lines: e.setup?.log }) })
    const outcome = await h.run()
    if (!outcome.ok) throw new Error(outcome.failure.error.message)
    expect(outcome.run.engine).toBe('fake')
    expect(await kinds()).toEqual(['uv', 'prepare', 'serve'])
    expect(engine(h)).toMatchObject({ status: 'ready', setup: null, launcher: 'local' })
    const statuses = seen.map(s => s.status).filter((s, i, all) => s !== all[i - 1])
    expect(statuses).toEqual(['stopped', 'starting', 'setup', 'starting', 'ready'])
    const torch = seen.find(s => s.status === 'setup' && s.lines?.includes('downloading torch (fake)'))
    expect(torch?.step).toBe('Installing the Python environment')
    expect(seen.some(s => s.step === 'Preparing the phantoms' && s.lines?.includes('downloading BrainWeb (fake)'))).toBe(true)
    expect(await readFile(join(h.dataDir, 'logs', 'sim-setup-fake.log'), 'utf8')).toContain('downloading torch (fake)')
  })

  it('does not set up again: a second service on the same project and a second start run nothing', async () => {
    const first = await start()
    expect((await first.run()).ok).toBe(true)
    await first.dispose()
    harness = undefined
    const second = await start()
    expect((await second.run()).ok).toBe(true)
    expect(await kinds()).toEqual(['uv', 'prepare', 'serve', 'serve'])
  })

  it('shares one setup between two callers that connect at once', async () => {
    await fake.mark('uv-delay', '0.3')
    const h = await start()
    await Promise.all([h.sim.connect('fake'), h.sim.connect('fake')])
    expect(await kinds()).toEqual(['uv', 'prepare', 'serve'])
  })

  it('makes the engine unavailable with the failure and the log tail, and succeeds on the next try', async () => {
    await fake.mark('uv-fail', '1')
    const h = await start()
    const outcome = await h.run()
    if (outcome.ok) throw new Error('expected a failure')
    expect(outcome.failure.error.kind).toBe('unavailable')
    expect(outcome.failure.error.message).toContain('Installing the Python environment failed (exit code 3)')
    expect(outcome.failure.error.message).toContain('error: no matching distribution found')
    expect(outcome.failure.error.message).toContain(join(h.dataDir, 'logs', 'sim-setup-fake.log'))
    expect(engine(h)).toMatchObject({ status: 'unavailable', setup: null })
    expect(engine(h).error).toContain('no matching distribution found')
    await fake.mark('uv-fail', undefined)
    expect((await h.run()).ok).toBe(true)
    expect(engine(h).status).toBe('ready')
  })

  it('tells the user how to install uv when it is missing', async () => {
    const { project, script, phantomDir } = fake
    harness = await startSim({
      defaultEngine: 'fake', uv: join(fake.root, 'no-such-uv'), connectTimeoutMs: 20_000,
      engines: { fake: { launcher: 'local', project, script, env: { FAKE_PHANTOMS: phantomDir } } },
    })
    const outcome = await harness.run()
    if (outcome.ok) throw new Error('expected a failure')
    expect(outcome.failure.error).toMatchObject({ kind: 'unavailable' })
    expect(outcome.failure.error.message).toMatch(/^uv is not installed .*Install it with "curl -LsSf https:\/\/astral\.sh\/uv\/install\.sh \| sh" \(or "brew install uv"\), then press Simulate again\.$/)
  })

  it('does not run setup for an engine with an explicit command', async () => {
    harness = await startSim({
      defaultEngine: 'fake', uv: fake.uv, connectTimeoutMs: 5_000,
      engines: { fake: { launcher: 'local', command: [join(fake.root, 'no-such-engine')] } },
    })
    const outcome = await harness.run()
    expect(outcome.ok).toBe(false)
    expect(await kinds()).toEqual([])
  })
})

describe('cancelling during setup', () => {
  it('stops the download, records the job as cancelled and leaves the engine stopped, not unavailable', async () => {
    await fake.mark('uv-delay', '30')
    const h = await start()
    const job = await h.start()
    await expect.poll(() => engine(h).setup?.log.includes('downloading torch (fake)'), { timeout: 10_000 }).toBe(true)
    expect(engine(h).status).toBe('setup')
    const pid = await fake.uvPid()
    expect(h.sim.cancel(h.session, job.id)).toBe(1)
    const outcome = await job.done
    if (outcome.ok) throw new Error('expected a cancellation')
    expect(outcome.failure.error.kind).toBe('cancelled')
    expect(engine(h)).toMatchObject({ status: 'stopped', error: null, setup: null })
    await expect.poll(() => { try { process.kill(pid, 0); return true } catch { return false } }, { timeout: 5_000 }).toBe(false)
    await fake.mark('uv-delay', undefined)
    expect((await h.run()).ok).toBe(true)
  })

  it('stops the setup when the service is disposed', async () => {
    await fake.mark('uv-delay', '30')
    const h = await start()
    const job = await h.start()
    await expect.poll(() => engine(h).setup?.log.includes('downloading torch (fake)'), { timeout: 10_000 }).toBe(true)
    const pid = await fake.uvPid()
    await h.dispose()
    harness = undefined
    await job.done
    await expect.poll(() => { try { process.kill(pid, 0); return true } catch { return false } }, { timeout: 5_000 }).toBe(false)
  })
})
