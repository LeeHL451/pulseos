/** Launch commands, launcher selection, settings canonicalisation and the session-record fold. */
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { SimSettings } from '@pulseos/sim-protocol'
import { applySimRecord, canonicalSettings, resolveEngine, type SimulationState } from '../src/index.ts'
import { launchSpec, managedLayout, probeHost, selectLauncher, type ConcreteEngine, type EngineConfig, type HostFacts } from '../src/launch.ts'

const engine: ConcreteEngine = {
  launcher: 'docker', image: 'pulseos/mrzero-mcp:dev', gpu: 2, command: ['mrzero-mcp', 'serve'], project: null, script: null,
  device: 'cuda:1', env: { MRZERO_PHANTOMS: '/p' }, memory: '8g', fakeDelayMs: 0, defaultPhantom: null, exchange: false,
}

describe('launchSpec', () => {
  it('runs Docker hardened: no network, read-only root, non-root, no capabilities, one writable mount', () => {
    const spec = launchSpec(engine, '/data/sim', { uid: 1234, gid: 99 })
    expect(spec.command).toBe('docker')
    const args = spec.args.join(' ')
    for (const flag of ['run -i --rm', '--network none', '--read-only', '--cap-drop ALL', '--security-opt no-new-privileges', '--user 1234:99', '--volume /data/sim:/data:rw', '--gpus device=2', '--memory 8g']) {
      expect(args).toContain(flag)
    }
    expect(spec.args.filter(a => a === '--volume')).toHaveLength(1)
    expect(spec.args.at(-1)).toBe('pulseos/mrzero-mcp:dev')
  })

  it('never runs the container as root and runs on the CPU without a GPU', () => {
    const spec = launchSpec({ ...engine, gpu: null }, '/d', { uid: 0, gid: 0 })
    expect(spec.args.join(' ')).toContain('--user 10001:10001')
    expect(spec.args).not.toContain('--gpus')
    expect(spec.args).toContain('MRZERO_DEVICE=cpu')
  })

  it('runs the local launcher with the result directory and device', () => {
    const spec = launchSpec({ ...engine, launcher: 'local' }, '/d', { uid: 1, gid: 1 })
    expect([spec.command, ...spec.args]).toEqual(['mrzero-mcp', 'serve', '--out', '/d', '--device', 'cuda:1'])
    expect(spec.env.MRZERO_PHANTOMS).toBe('/p')
  })

  it('runs a managed engine through the console script of its project, with the phantom directory', () => {
    const managed: ConcreteEngine = { ...engine, launcher: 'local', command: null, project: '/repo/sims/mrzero-mcp', script: 'mrzero-mcp', env: {} }
    const spec = launchSpec(managed, '/d', { uid: 1, gid: 1 })
    expect([spec.command, ...spec.args]).toEqual(['/repo/sims/mrzero-mcp/.venv/bin/mrzero-mcp', 'serve', '--phantoms', join(homedir(), '.cache/mrzero-mcp/phantoms'), '--out', '/d', '--device', 'cuda:1'])
    expect(launchSpec({ ...managed, env: { MRZERO_PHANTOMS: '/elsewhere' } }, '/d', { uid: 1, gid: 1 }).args.slice(1, 3)).toEqual(['--phantoms', '/elsewhere'])
    expect(() => launchSpec({ ...managed, project: null }, '/d', { uid: 1, gid: 1 })).toThrow('needs a command or a uv project')
  })
})

describe('resolveEngine', () => {
  it('gives an unknown engine the MRzero defaults and the bmc engine its own image, CPU, phantom and project', () => {
    expect(resolveEngine('mrzero', {})).toMatchObject({ launcher: 'auto', image: 'pulseos/mrzero-mcp:dev', gpu: 'auto', command: null, script: 'mrzero-mcp', defaultPhantom: null })
    expect(resolveEngine('bmc', {})).toMatchObject({ launcher: 'auto', image: 'pulseos/bmc-mcp:dev', gpu: null, command: null, script: 'bmc-mcp', memory: '2g', defaultPhantom: 'brainweb-3d' })
    expect(resolveEngine('mrzero', {}).exchange).toBe(false)
    expect(resolveEngine('bmc', {}).exchange).toBe(true)
    expect(resolveEngine('bmc', { exchange: false }).exchange).toBe(false)
    expect(resolveEngine('mrzero', {}).project).toMatch(/\/sims\/mrzero-mcp$/)
    expect(resolveEngine('bmc', {}).project).toMatch(/\/sims\/bmc-mcp$/)
  })

  it('lets configured fields win, including an explicit null, and ignores unset ones', () => {
    expect(resolveEngine('bmc', { launcher: 'local', memory: '4g', image: undefined } as unknown as Partial<EngineConfig>)).toMatchObject({ launcher: 'local', memory: '4g', image: 'pulseos/bmc-mcp:dev' })
    expect(resolveEngine('mrzero', { gpu: null }).gpu).toBeNull()
    expect(resolveEngine('mrzero', { command: ['x'] }).command).toEqual(['x'])
  })

  it('lays a managed engine out in its project, and an explicit command is not managed', () => {
    const layout = managedLayout(resolveEngine('bmc', {}))!
    expect(layout).toMatchObject({ script: 'bmc-mcp', phantomDir: join(homedir(), '.cache/bmc-mcp/phantoms') })
    expect(layout.bin).toMatch(/sims\/bmc-mcp\/\.venv\/bin\/bmc-mcp$/)
    expect(layout.phantomSource).toMatch(/sims\/bmc-mcp\/src\/bmc_mcp\/phantoms\.py$/)
    expect(managedLayout(resolveEngine('bmc', { env: { BMC_PHANTOMS: '/x' } }))!.phantomDir).toBe('/x')
    expect(managedLayout(resolveEngine('bmc', { command: ['bmc-mcp', 'serve'] }))).toBeNull()
  })
})

const facts = (dockerImage: boolean, nvidia: boolean): HostFacts => ({ dockerImage, nvidia })
const pick = (config: EngineConfig, f: HostFacts) => { const c = selectLauncher(config, f); return [c.launcher, c.gpu] }

describe('selectLauncher', () => {
  const mrzero = resolveEngine('mrzero', {})
  const bmc = resolveEngine('bmc', {})

  it('picks Docker with the GPU on a box with the image and an NVIDIA GPU, as before', () => {
    expect(pick(mrzero, facts(true, true))).toEqual(['docker', 0])
  })

  it('picks Docker on the CPU when there is the image and no NVIDIA GPU', () => {
    expect(pick(mrzero, facts(true, false))).toEqual(['docker', null])
  })

  it('picks the local launcher when Docker or the image is missing, whatever the GPU', () => {
    expect(pick(mrzero, facts(false, false))).toEqual(['local', null])
    expect(pick(mrzero, facts(false, true))).toEqual(['local', null])
  })

  it('keeps bmc on the CPU', () => {
    expect(pick(bmc, facts(true, true))).toEqual(['docker', null])
    expect(pick(bmc, facts(false, false))).toEqual(['local', null])
  })

  it('lets an explicit launcher win in every case', () => {
    for (const f of [facts(true, true), facts(true, false), facts(false, false)]) {
      expect(selectLauncher({ ...mrzero, launcher: 'docker' }, f).launcher).toBe('docker')
      expect(selectLauncher({ ...mrzero, launcher: 'local' }, f).launcher).toBe('local')
      expect(selectLauncher({ ...mrzero, launcher: 'fake' }, f).launcher).toBe('fake')
    }
    expect(pick({ ...mrzero, launcher: 'docker' }, facts(false, true))).toEqual(['docker', 0])
    expect(pick({ ...mrzero, launcher: 'docker' }, facts(false, false))).toEqual(['docker', null])
  })

  it('lets an explicit GPU win, including null', () => {
    for (const f of [facts(true, true), facts(true, false), facts(false, false)]) {
      expect(selectLauncher({ ...mrzero, launcher: 'docker', gpu: 2 }, f).gpu).toBe(2)
      expect(selectLauncher({ ...mrzero, gpu: null }, f).gpu).toBeNull()
    }
    expect(pick({ ...mrzero, gpu: 3 }, facts(true, false))).toEqual(['docker', 3])
  })

  it('runs an explicit command as given: auto then means local, and the command is kept', () => {
    const configured = { ...mrzero, command: ['my-engine', 'serve'] }
    expect(pick(configured, facts(true, true))).toEqual(['local', null])
    expect(selectLauncher(configured, facts(true, true)).command).toEqual(['my-engine', 'serve'])
    expect(selectLauncher({ ...configured, launcher: 'docker' }, facts(true, true)).command).toEqual(['my-engine', 'serve'])
  })
})

/** Run `body` with a PATH holding only the given fake programs (shell scripts); each appends its argv to `calls`. */
async function withHost(programs: Record<string, string>, body: (calls: () => Promise<string>) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'pulseos-probe-'))
  const saved = process.env.PATH
  try {
    const callLog = join(dir, 'calls.log')
    await writeFile(callLog, '')
    for (const [name, script] of Object.entries(programs)) {
      await writeFile(join(dir, name), `#!/bin/sh\necho "${name} $*" >> "${callLog}"\n${script}\n`)
      await chmod(join(dir, name), 0o755)
    }
    process.env.PATH = dir
    await body(() => readFile(callLog, 'utf8'))
  } finally {
    process.env.PATH = saved
    await rm(dir, { recursive: true, force: true })
  }
}

describe('probeHost', () => {
  const mrzero = resolveEngine('mrzero', {})

  it('finds Docker with the image and an NVIDIA GPU', async () => {
    await withHost({ docker: 'exit 0', 'nvidia-smi': 'exit 0' }, async (calls) => {
      expect(await probeHost(mrzero)).toEqual({ dockerImage: true, nvidia: true })
      expect(await calls()).toBe('docker image inspect pulseos/mrzero-mcp:dev\nnvidia-smi -L\n')
    })
  })

  it('reports no image when docker exits non-zero (no daemon, or the image is not built)', async () => {
    await withHost({ docker: 'exit 1', 'nvidia-smi': 'exit 0' }, async (calls) => {
      expect(await probeHost(mrzero)).toEqual({ dockerImage: false, nvidia: false })
      // The GPU is only asked about when the engine would run in Docker.
      expect(await calls()).toBe('docker image inspect pulseos/mrzero-mcp:dev\n')
    })
  })

  it('reports nothing for programs that are not installed', async () => {
    await withHost({}, async () => {
      expect(await probeHost(mrzero)).toEqual({ dockerImage: false, nvidia: false })
      expect(await probeHost({ ...mrzero, launcher: 'docker' })).toEqual({ dockerImage: false, nvidia: false })
    })
  })

  it('asks only what the configuration leaves open', async () => {
    await withHost({ docker: 'exit 0', 'nvidia-smi': 'exit 0' }, async (calls) => {
      expect(await probeHost({ ...mrzero, launcher: 'local' })).toEqual({ dockerImage: false, nvidia: false })
      expect(await probeHost({ ...mrzero, launcher: 'fake' })).toEqual({ dockerImage: false, nvidia: false })
      expect(await probeHost({ ...mrzero, command: ['x'] })).toEqual({ dockerImage: false, nvidia: false })
      expect(await calls()).toBe('')
      expect(await probeHost({ ...mrzero, gpu: null })).toEqual({ dockerImage: true, nvidia: false })
      expect(await probeHost({ ...mrzero, launcher: 'docker' })).toEqual({ dockerImage: false, nvidia: true })
      expect(await calls()).toBe('docker image inspect pulseos/mrzero-mcp:dev\nnvidia-smi -L\n')
    })
  })

  it('gives up on a probe that hangs after five seconds', async () => {
    await withHost({ docker: 'exec /bin/sleep 60' }, async () => {
      const started = Date.now()
      expect(await probeHost(mrzero)).toEqual({ dockerImage: false, nvidia: false })
      expect(Date.now() - started).toBeLessThan(15_000)
    })
  }, 20_000)
})

const record = (type: string, data: unknown) => ({ type, data, seq: 1, time: 0, ignorable: true }) as unknown as SessionEvent

describe('simulation state', () => {

  it('folds runs and failures and ignores other events', () => {
    const empty: SimulationState = { runs: [], lastFailure: null }
    let state = applySimRecord(empty, record('plugin:pulseos/sim-run', { id: 'a', rev: 1 }))
    state = applySimRecord(state, record('plugin:pulseos/sim-failed', { id: 'b', rev: 2, error: { kind: 'input', message: 'm' } }))
    expect(state.runs.map(r => r.id)).toEqual(['a'])
    expect(state.lastFailure).toMatchObject({ id: 'b', afterRuns: 1 })
    expect(applySimRecord(state, record('plugin:pulseos/revision', {}))).toBe(state)
  })

  it('canonicalises settings so equal settings hash equally', () => {
    expect(JSON.stringify(canonicalSettings({ noise: 0.1, b0: true, resolution: undefined } as unknown as SimSettings))).toBe('{"b0":true,"noise":0.1}')
  })
})
