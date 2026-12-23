/**
 * How an engine process is started. Engines are MCP servers on stdio; `ctx.pulseSim` owns their
 * lifecycle.
 * - `docker`: `docker run -i --rm` with no network, a read-only root filesystem, a non-root user,
 *   no capabilities, `no-new-privileges`, a tmpfs scratch, and only the result directory mounted
 *   writable. The `.seq` text travels inline, so the container needs no other host path.
 * - `local`: the same server as a plain process (no Docker). A managed engine (`command: null`)
 *   runs the console script of its uv project, which `provision.ts` sets up first; an explicit
 *   `command` is run as given. Every engine server accepts `--out` and `--device`.
 * - `fake`: the bundled fake engine (tests, CI).
 * - `auto` (the default) is not a process: {@link selectLauncher} turns it into `docker` when
 *   Docker runs and has the engine's image, else `local`.
 *
 * This file imports only node built-ins and uses erasable TypeScript only, so
 * `node scripts/*.mjs` can import it.
 */
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Engine configuration. */
export interface EngineConfig {
  launcher: 'auto' | 'docker' | 'local' | 'fake'
  /** Docker image (`docker`). */
  image: string
  /** GPU index for `--gpus device=N` (`docker`); null runs on the CPU; `auto` is 0 when an NVIDIA GPU is usable, else null. */
  gpu: number | null | 'auto'
  /** Command and arguments (`local`); `--out` and `--device` are appended. Null: the managed console script of `project`. */
  command: string[] | null
  /** Absolute uv project directory of a managed engine (`local` with `command: null`). */
  project: string | null
  /** Console script of `project` (`mrzero-mcp`); names its package, phantom directory and phantom variable. */
  script: string | null
  /** Device for `local`: `auto`, `cpu`, `cuda` or `cuda:N`. */
  device: string
  /** Extra environment for `local` (e.g. `MRZERO_PHANTOMS`). */
  env: Record<string, string>
  /** Container memory limit (`docker`), e.g. `16g`. */
  memory: string
  /** Per-step delay of the fake engine, ms. */
  fakeDelayMs: number
  /** Phantom used when a request names none; null uses the service's `defaultPhantom`. */
  defaultPhantom: string | null
  /** The engine simulates MT and CEST exchange pools. False: it simulates the water pool only and ignores them. */
  exchange: boolean
}

/** An engine configuration with every automatic choice made. */
export type ConcreteEngine = EngineConfig & { launcher: 'docker' | 'local' | 'fake'; gpu: number | null }

/** A resolved process to spawn. */
export interface LaunchSpec {
  command: string
  args: string[]
  env: Record<string, string>
}

/** What the host offers, as far as the engine's configuration needs to know. */
export interface HostFacts {
  /** `docker image inspect <image>` succeeds: Docker runs and has the engine's image. */
  dockerImage: boolean
  /** `nvidia-smi -L` succeeds: an NVIDIA GPU is usable. */
  nvidia: boolean
}

const REPO = fileURLToPath(new URL('../../../../', import.meta.url))
const FAKE_ENGINE = fileURLToPath(new URL('./fake-engine.ts', import.meta.url))
const PROBE_TIMEOUT_MS = 5000

/** Defaults of an engine with no preset: the MRzero image, and its uv project when run without Docker. */
export const ENGINE_DEFAULTS: EngineConfig = {
  launcher: 'auto', image: 'pulseos/mrzero-mcp:dev', gpu: 'auto', command: null,
  project: join(REPO, 'sims/mrzero-mcp'), script: 'mrzero-mcp',
  device: 'auto', env: {}, memory: '16g', fakeDelayMs: 2, defaultPhantom: null, exchange: false,
}

/** What the other engines that ship in `sims/` change, by engine ID. */
export const ENGINE_PRESETS: Record<string, Partial<EngineConfig>> = {
  bmc: {
    image: 'pulseos/bmc-mcp:dev', gpu: null, memory: '2g', defaultPhantom: 'brainweb-3d', exchange: true,
    project: join(REPO, 'sims/bmc-mcp'), script: 'bmc-mcp',
  },
}

/**
 * An engine's full configuration: the defaults, then the preset of its ID, then the configured fields.
 * @param id - engine ID.
 * @param configured - fields from the service configuration.
 * @returns the configuration the launcher uses.
 */
export function resolveEngine(id: string, configured: Partial<EngineConfig>): EngineConfig {
  const set = Object.fromEntries(Object.entries(configured).filter(([, value]) => value !== undefined))
  return { ...ENGINE_DEFAULTS, ...ENGINE_PRESETS[id], ...set }
}

/** Where a managed engine lives: its uv project, console script, phantoms and what a phantom change is detected by. */
export interface ManagedLayout {
  project: string
  script: string
  /** The console script in the project's virtual environment. */
  bin: string
  /** Directory of the prepared phantoms, passed as `--phantoms`. */
  phantomDir: string
  /** The engine's phantom definitions; a change re-prepares the phantoms. */
  phantomSource: string
}

/**
 * The layout of a managed engine: `project` and `script`, with the phantom directory the engine
 * itself defaults to (`~/.cache/<script>/phantoms`), so existing caches are reused, unless its
 * `env` sets the engine's phantom variable (`MRZERO_PHANTOMS` for `mrzero-mcp`).
 * @param engine - engine configuration.
 * @returns the layout, or null when the engine is not managed (explicit `command`, no project).
 */
export function managedLayout(engine: EngineConfig): ManagedLayout | null {
  if (engine.command !== null || engine.project === null || engine.script === null) return null
  const variable = `${engine.script.replace(/-mcp$/, '').replaceAll('-', '_').toUpperCase()}_PHANTOMS`
  return {
    project: engine.project,
    script: engine.script,
    bin: join(engine.project, '.venv', 'bin', engine.script),
    phantomDir: engine.env[variable] ?? join(homedir(), '.cache', engine.script, 'phantoms'),
    phantomSource: join(engine.project, 'src', engine.script.replaceAll('-', '_'), 'phantoms.py'),
  }
}

/**
 * Make the automatic choices of an engine's configuration. Explicit settings always win.
 * @param engine - configuration, possibly with `launcher: 'auto'` and `gpu: 'auto'`.
 * @param facts - what the host offers (see {@link probeHost}).
 * @returns the same configuration with a concrete launcher and GPU.
 */
export function selectLauncher(engine: EngineConfig, facts: HostFacts): ConcreteEngine {
  const launcher = engine.launcher !== 'auto' ? engine.launcher : engine.command === null && facts.dockerImage ? 'docker' : 'local'
  const gpu = engine.gpu === 'auto' ? (launcher === 'docker' && facts.nvidia ? 0 : null) : engine.gpu
  return { ...engine, launcher, gpu }
}

/** Run a program and report whether it exited 0 within the probe timeout. A missing program is false. */
function succeeds(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: 'ignore', timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL' })
    child.once('error', () => { resolve(false) })
    child.once('close', (code) => { resolve(code === 0) })
  })
}

/**
 * Probe the host for what {@link selectLauncher} needs, and only that: Docker is asked only when
 * the launcher is `auto` with no explicit command, and the GPU only when `gpu` is `auto` and the
 * engine would run in Docker.
 * @param engine - engine configuration.
 * @returns the facts; anything not probed is false.
 */
export async function probeHost(engine: EngineConfig): Promise<HostFacts> {
  const dockerImage = engine.launcher === 'auto' && engine.command === null && await succeeds('docker', ['image', 'inspect', engine.image])
  const usesDocker = engine.launcher === 'docker' || dockerImage
  const nvidia = engine.gpu === 'auto' && usesDocker && await succeeds('nvidia-smi', ['-L'])
  return { dockerImage, nvidia }
}

/**
 * The process that serves one engine.
 * @param engine - engine configuration with the automatic choices made.
 * @param resultDir - absolute host directory the engine writes results to.
 * @param user - host uid/gid; the container runs as this (non-root) user so results are owned by it.
 * @returns command, arguments and environment.
 */
export function launchSpec(engine: ConcreteEngine, resultDir: string, user: { uid: number; gid: number }): LaunchSpec {
  const base = { PATH: process.env.PATH ?? '/usr/bin:/bin' }
  switch (engine.launcher) {
    case 'docker': {
      const uid = user.uid === 0 ? 10001 : user.uid
      const gid = user.gid === 0 ? 10001 : user.gid
      const args = [
        'run', '-i', '--rm',
        '--network', 'none',
        '--read-only',
        '--tmpfs', '/tmp:rw,nosuid,nodev,size=1g',
        '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges',
        '--user', `${uid}:${gid}`,
        '--pids-limit', '512',
        '--memory', engine.memory,
        '--volume', `${resultDir}:/data:rw`,
        '--env', 'MRZERO_OUT=/data',
        '--env', `MRZERO_DEVICE=${engine.gpu === null ? 'cpu' : 'cuda'}`,
        ...(engine.gpu === null ? [] : ['--gpus', `device=${engine.gpu}`]),
        engine.image,
      ]
      return { command: 'docker', args, env: { ...base, ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}), ...(process.env.HOME ? { HOME: process.env.HOME } : {}) } }
    }
    case 'local': {
      const managed = managedLayout(engine)
      const [command, ...args] = engine.command ?? (managed === null ? [] : [managed.bin, 'serve', '--phantoms', managed.phantomDir])
      if (command === undefined) throw new Error('the local launcher needs a command or a uv project')
      return { command, args: [...args, '--out', resultDir, '--device', engine.device], env: { ...base, ...(process.env.HOME ? { HOME: process.env.HOME } : {}), ...engine.env } }
    }
    case 'fake':
      return { command: process.execPath, args: [FAKE_ENGINE, '--out', resultDir, '--delay-ms', String(engine.fakeDelayMs)], env: base }
  }
}
