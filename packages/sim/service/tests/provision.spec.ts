/**
 * First-run setup of a managed engine against a fake `uv` and a fake console script (real child
 * processes, real locks): what runs once, what a second call skips, what a change re-runs, how a
 * failure reads and retries, and how cancelling stops the child.
 */
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { engineSetupSteps, runSetup, SetupError, type SetupProgress } from '../src/provision.ts'
import { resolveEngine } from '../src/launch.ts'
import { makeFakeProject, type FakeProject } from './fake-uv.ts'

let fake: FakeProject
let logFile: string

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), 'pulseos-provision-'))
  fake = await makeFakeProject(root)
  logFile = join(root, 'logs', 'sim-setup-test.log')
})
afterEach(async () => {
  await rm(fake.root, { recursive: true, force: true })
})

const setup = (options: { signal?: AbortSignal; onProgress?: (p: SetupProgress) => void; uv?: string } = {}) =>
  runSetup(engineSetupSteps(fake.engine, { uv: options.uv ?? fake.uv }), { signal: options.signal ?? new AbortController().signal, onProgress: options.onProgress ?? (() => undefined), logFile })

/** The error a promise rejects with. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error) {
    return error as Error
  }
  throw new Error('expected a rejection')
}

describe('engine setup steps', () => {
  it('syncs the project, then prepares the phantoms, and reports each step with its output', async () => {
    const progress: SetupProgress[] = []
    await setup({ onProgress: p => progress.push(p) })
    expect(await fake.calls()).toEqual([`uv sync --project ${fake.project} --locked`, `prepare --phantoms ${fake.phantomDir}`])
    expect([...new Set(progress.map(p => p.step))]).toEqual(['Installing the Python environment', 'Preparing the phantoms'])
    expect(progress.find(p => p.step === 'Installing the Python environment' && p.log.includes('Resolved 12 packages'))).toBeDefined()
    expect(progress.at(-1)).toMatchObject({ step: 'Preparing the phantoms', log: ['downloading BrainWeb (fake)'] })
    const log = await readFile(logFile, 'utf8')
    expect(log).toContain('Installing the Python environment')
    expect(log).toContain('downloading BrainWeb (fake)')
  })

  it('keeps only the last eight lines for the progress callback', async () => {
    const lines: string[] = []
    await runSetup([{
      id: 'noisy', title: 'Noisy', lock: join(fake.root, 'noisy.lock'), needed: () => Promise.resolve(true),
      run: (io) => { for (let i = 1; i <= 20; i++) io.log(`line ${i}`); return Promise.resolve() },
    }], { signal: new AbortController().signal, logFile, onProgress: p => lines.splice(0, lines.length, ...p.log) })
    expect(lines).toEqual(Array.from({ length: 8 }, (_, i) => `line ${i + 13}`))
    expect((await readFile(logFile, 'utf8')).split('\n').filter(l => l.startsWith('line '))).toHaveLength(20)
  })

  it('runs nothing the second time', async () => {
    await setup()
    const first = await fake.calls()
    const progress: SetupProgress[] = []
    await setup({ onProgress: p => progress.push(p) })
    expect(await fake.calls()).toEqual(first)
    expect(progress).toEqual([])
  })

  it('syncs again when uv.lock changes and prepares again when the phantom definitions change, each alone', async () => {
    await setup()
    await fake.touch('lock')
    await setup()
    expect((await fake.calls()).map(c => c.split(' ')[0])).toEqual(['uv', 'prepare', 'uv'])
    await fake.touch('phantoms')
    await setup()
    expect((await fake.calls()).map(c => c.split(' ')[0])).toEqual(['uv', 'prepare', 'uv', 'prepare'])
  })

  it('syncs again when the console script has gone', async () => {
    await setup()
    await rm(join(fake.project, '.venv', 'bin'), { recursive: true })
    await setup()
    expect((await fake.calls()).filter(c => c.startsWith('uv'))).toHaveLength(2)
  })

  it('has no steps for an engine with an explicit command or another launcher', () => {
    expect(engineSetupSteps(resolveEngine('mrzero', { command: ['x'] }), { uv: 'uv' })).toEqual([])
    expect(engineSetupSteps(resolveEngine('mrzero', { project: null }), { uv: 'uv' })).toEqual([])
  })
})

describe('concurrent setups', () => {
  it('run each step once when two start together', async () => {
    await fake.mark('uv-delay', '0.5')
    await fake.mark('phantoms-delay', '0.3')
    const waits: string[] = []
    const onProgress = (p: SetupProgress) => { if (p.log.some(l => l.startsWith('waiting'))) waits.push(p.step) }
    await Promise.all([setup({ onProgress }), setup({ onProgress })])
    expect((await fake.calls()).map(c => c.split(' ')[0])).toEqual(['uv', 'prepare'])
    expect(waits.length).toBeGreaterThan(0)
  })

  it('wait for a lock held by a live process and then find the step done by someone else', async () => {
    const holder = spawn('/bin/sleep', ['60'], { stdio: 'ignore' })
    const lock = join(fake.project, '.pulseos-setup.lock')
    try {
      await mkdir(lock, { recursive: true })
      await writeFile(join(lock, 'pid'), String(holder.pid))
      let finished = false
      const running = setup().then(() => { finished = true })
      await new Promise(resolve => setTimeout(resolve, 600))
      expect(finished).toBe(false)
      expect(await fake.calls()).toEqual([])
      await rm(lock, { recursive: true })
      await running
      expect((await fake.calls()).map(c => c.split(' ')[0])).toEqual(['uv', 'prepare'])
    } finally {
      holder.kill()
    }
  })

  it('steal a lock whose process is dead', async () => {
    const gone = spawn('/usr/bin/true', { stdio: 'ignore' })
    await new Promise(resolve => gone.once('close', resolve))
    const lock = join(fake.project, '.pulseos-setup.lock')
    await mkdir(lock, { recursive: true })
    await writeFile(join(lock, 'pid'), String(gone.pid))
    await setup()
    expect((await fake.calls()).map(c => c.split(' ')[0])).toEqual(['uv', 'prepare'])
    await expect(readFile(join(lock, 'pid'))).rejects.toThrow()
  })
})

describe('failures', () => {
  it('names the step, the exit code, the last output and the log file, stamps nothing, and a retry succeeds', async () => {
    await fake.mark('uv-fail', '1')
    const error = await rejection(setup())
    expect(error).toBeInstanceOf(SetupError)
    expect(error.message).toContain('Installing the Python environment failed (exit code 3)')
    expect(error.message).toContain('error: no matching distribution found')
    expect(error.message).toContain(logFile)
    await expect(readFile(join(fake.project, '.venv', '.pulseos-setup'))).rejects.toThrow()
    await fake.mark('uv-fail', undefined)
    await setup()
    expect((await fake.calls()).map(c => c.split(' ')[0])).toEqual(['uv', 'uv', 'prepare'])
  })

  it('retries only the step that failed', async () => {
    await fake.mark('phantoms-fail', '1')
    await expect(setup()).rejects.toThrow(/Preparing the phantoms failed \(exit code 4\)[\s\S]*BrainWeb is unreachable/)
    await fake.mark('phantoms-fail', undefined)
    await setup()
    expect((await fake.calls()).map(c => c.split(' ')[0])).toEqual(['uv', 'prepare', 'prepare'])
  })

  it('releases the lock after a failure', async () => {
    await fake.mark('uv-fail', '1')
    await expect(setup()).rejects.toThrow(SetupError)
    await expect(readFile(join(fake.project, '.pulseos-setup.lock', 'pid'))).rejects.toThrow()
  })

  it('gives one instruction when uv is not installed', async () => {
    const saved = process.env.PATH
    process.env.PATH = join(fake.root, 'empty')
    try {
      const error = await rejection(setup({ uv: 'uv' }))
      expect(error).toBeInstanceOf(SetupError)
      expect(error.message).toBe('uv is not installed. Install it with "curl -LsSf https://astral.sh/uv/install.sh | sh" (or "brew install uv"), then press Simulate again.')
    } finally {
      process.env.PATH = saved
    }
    const named = await rejection(setup({ uv: join(fake.root, 'no-such-uv') }))
    expect(named.message).toMatch(/^uv is not installed \("[^"]*no-such-uv" was not found\)\. Install it with/)
  })
})

describe('cancelling', () => {
  it('kills the running child, rejects with the abort reason, stamps nothing and leaves the retry free', async () => {
    await fake.mark('uv-delay', '30')
    const controller = new AbortController()
    const torch = Promise.withResolvers<void>()
    const running = setup({ signal: controller.signal, onProgress: (p) => { if (p.log.includes('downloading torch (fake)')) torch.resolve() } })
    await torch.promise
    const pid = await fake.uvPid()
    controller.abort(new Error('cancelled'))
    await expect(running).rejects.toThrow('cancelled')
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(() => process.kill(pid, 0)).toThrow()
    await expect(readFile(join(fake.project, '.venv', '.pulseos-setup'))).rejects.toThrow()
    await fake.mark('uv-delay', undefined)
    await setup()
    expect((await fake.calls()).map(c => c.split(' ')[0])).toEqual(['uv', 'uv', 'prepare'])
  })

  it('stops while waiting for a lock', async () => {
    const holder = spawn('/bin/sleep', ['60'], { stdio: 'ignore' })
    const lock = join(fake.project, '.pulseos-setup.lock')
    try {
      await mkdir(lock, { recursive: true })
      await writeFile(join(lock, 'pid'), String(holder.pid))
      const controller = new AbortController()
      const running = setup({ signal: controller.signal })
      setTimeout(() => { controller.abort(new Error('cancelled')) }, 300)
      await expect(running).rejects.toThrow('cancelled')
    } finally {
      holder.kill()
    }
  })
})
