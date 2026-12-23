/**
 * First-run setup of a managed local engine: an ordered list of idempotent steps (sync the uv
 * project, prepare the phantoms, fetch the parameter library). Each step knows whether it is still
 * needed (a stamp that names what it did), takes a cross-process lock while it runs, and streams
 * its output line by line to a log file and a progress callback.
 *
 * This file imports only node built-ins and uses erasable TypeScript only, so
 * `node scripts/*.mjs` can import it.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { access, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { managedLayout, type EngineConfig } from './launch.ts'

/** What a step may do while it runs. */
export interface SetupIO {
  /** One line of output. */
  log(line: string): void
  /** Aborted when setup is cancelled; a step must stop its work. */
  signal: AbortSignal
}

/** One idempotent unit of setup. */
export interface SetupStep {
  id: string
  /** What the panel shows, e.g. `Installing the Python environment`. */
  title: string
  /** Path of the lock directory; steps that must not run at once share it. */
  lock: string
  /** Whether the step still has to run. Asked before and, once the lock is held, again. */
  needed(): Promise<boolean>
  run(io: SetupIO): Promise<void>
}

/** What setup has reported so far for the running step. */
export interface SetupProgress {
  /** Title of the running step. */
  step: string
  /** The last lines of its output. */
  log: string[]
}

/** A setup failure whose message is final and says what to do. */
export class SetupError extends Error {
  override name = 'SetupError'
}

/** A program a step wanted to run is not installed. */
export class CommandNotFoundError extends Error {
  override name = 'CommandNotFoundError'
}

/** A program a step ran exited with an error. */
export class CommandExitError extends Error {
  override name = 'CommandExitError'
}

const TAIL_LINES = 8
const LOCK_POLL_MS = 150
/** A lock whose owner never wrote its pid is stale after this long. */
const LOCK_PID_GRACE_MS = 10_000
const KILL_GRACE_MS = 2000

const SYNC_SCRIPT = fileURLToPath(new URL('../../../../scripts/sim-library-sync.mjs', import.meta.url))

const sha256 = (...parts: (string | Buffer)[]): string => {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part).update('\0')
  return hash.digest('hex')
}

async function readOr(path: string, fallback: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return fallback
  }
}

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false)

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', done); resolve() }, ms)
    if (signal.aborted) done()
    else signal.addEventListener('abort', done, { once: true })
  })
}

/** Whether a process with this pid is alive (a process we may not signal still counts). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Why a lock is stale (its owner is gone), or undefined while it is held. The lock is a directory with the owner's pid in it. */
async function staleOwner(lock: string): Promise<string | undefined> {
  const text = (await readOr(join(lock, 'pid'), '')).trim()
  const pid = Number(text)
  if (text !== '' && Number.isInteger(pid)) return alive(pid) ? undefined : text
  // The owner has created the directory but not yet written its pid, or died in between.
  try {
    return Date.now() - (await stat(lock)).mtimeMs > LOCK_PID_GRACE_MS ? 'unknown' : undefined
  } catch {
    return undefined
  }
}

/**
 * Take a lock: an atomic `mkdir` of `lock` with the pid inside. A lock whose pid is dead is stolen.
 * @param lock - lock directory path.
 * @param signal - cancellation of the wait.
 * @param onWait - called once, when the lock is held by someone else.
 * @returns release function.
 */
async function acquire(lock: string, signal: AbortSignal, onWait: () => void): Promise<() => Promise<void>> {
  await mkdir(dirname(lock), { recursive: true })
  let waiting = false
  for (;;) {
    signal.throwIfAborted()
    try {
      await mkdir(lock)
      await writeFile(join(lock, 'pid'), String(process.pid))
      return () => rm(lock, { recursive: true, force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const owner = await staleOwner(lock)
    if (owner !== undefined) {
      // Renaming is atomic, so of several processes that find the lock stale, one takes it away. Look again first:
      // another one may have taken the lock over since.
      if (await staleOwner(lock) === owner) {
        const aside = `${lock}.stale-${process.pid}-${Date.now()}`
        await rename(lock, aside).then(() => rm(aside, { recursive: true, force: true }), () => undefined)
      }
      continue
    }
    if (!waiting) { waiting = true; onWait() }
    await sleep(LOCK_POLL_MS, signal)
  }
}

/**
 * Run a program, streaming its stdout and stderr by line (a carriage return ends a line too, for
 * progress bars). It runs in its own process group; aborting kills the group.
 * @param io - where the lines go, and the cancellation.
 * @param command - program.
 * @param args - arguments.
 * @param env - environment.
 * @returns when the program exited 0.
 * @throws CommandNotFoundError when the program is not installed; CommandExitError on a non-zero exit; the abort reason when aborted.
 */
export function spawnLogged(io: SetupIO, command: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((resolve, reject) => {
    if (io.signal.aborted) { reject(io.signal.reason); return }
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    const pending = { out: '', err: '' }
    const feed = (key: 'out' | 'err') => (chunk: Buffer) => {
      const lines = (pending[key] + chunk.toString()).split(/\r\n|\r|\n/)
      pending[key] = lines.pop() ?? ''
      for (const line of lines) if (line.trim() !== '') io.log(line)
    }
    child.stdout.on('data', feed('out'))
    child.stderr.on('data', feed('err'))
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal)
      } catch {
        // The group is already gone.
      }
    }
    const onAbort = () => {
      kill('SIGTERM')
      killTimer = setTimeout(() => { kill('SIGKILL') }, KILL_GRACE_MS)
    }
    io.signal.addEventListener('abort', onAbort, { once: true })
    const finish = () => { clearTimeout(killTimer); io.signal.removeEventListener('abort', onAbort) }
    child.once('error', (error) => {
      finish()
      reject((error as NodeJS.ErrnoException).code === 'ENOENT' ? new CommandNotFoundError(`"${command}" was not found`) : error)
    })
    child.once('close', (code, signal) => {
      finish()
      for (const rest of Object.values(pending)) if (rest.trim() !== '') io.log(rest)
      if (io.signal.aborted) reject(io.signal.reason)
      else if (code === 0) resolve()
      else reject(new CommandExitError(code === null ? `killed by ${signal}` : `exit code ${code}`))
    })
  })
}

/**
 * Run steps in order. A step that is not needed is skipped. A needed step takes its lock, asks
 * again whether it is still needed (another process may have just done it), runs, and releases the
 * lock. A failing step stamps nothing, so the next call retries it.
 * @param steps - the steps.
 * @param options - cancellation, progress callback and the log file every line is appended to.
 * @throws SetupError naming the step, the failure, the last lines and the log file; the abort reason when cancelled.
 */
export async function runSetup(steps: SetupStep[], options: { signal: AbortSignal; onProgress: (progress: SetupProgress) => void; logFile: string }): Promise<void> {
  const { signal, onProgress, logFile } = options
  await mkdir(dirname(logFile), { recursive: true })
  for (const step of steps) {
    signal.throwIfAborted()
    if (!await step.needed()) continue
    const tail: string[] = []
    const log = (line: string) => {
      tail.push(line)
      if (tail.length > TAIL_LINES) tail.shift()
      appendFileSync(logFile, `${line}\n`)
      onProgress({ step: step.title, log: [...tail] })
    }
    appendFileSync(logFile, `--- ${new Date().toISOString()} ${step.title} ---\n`)
    onProgress({ step: step.title, log: [] })
    let release: (() => Promise<void>) | undefined
    try {
      release = await acquire(step.lock, signal, () => { log('waiting for another setup of this step to finish') })
      if (!await step.needed()) continue
      await step.run({ log, signal })
    } catch (error) {
      if (signal.aborted) throw signal.reason
      if (error instanceof SetupError) throw error
      const lines = tail.length === 0 ? '' : `\n${tail.join('\n')}`
      throw new SetupError(`${step.title} failed (${(error as Error).message}).${lines}\nThe full log is ${logFile}.`, { cause: error })
    } finally {
      await release?.()
    }
  }
}

/** The instruction for a machine without uv. */
function uvMissing(uv: string): string {
  return `uv is not installed${uv === 'uv' ? '' : ` ("${uv}" was not found)`}. Install it with "curl -LsSf https://astral.sh/uv/install.sh | sh" (or "brew install uv"), then press Simulate again.`
}

/**
 * The setup steps of an engine: a managed local one syncs its uv project, then prepares its
 * phantoms. Any other engine needs none.
 * @param engine - engine configuration with the launcher resolved.
 * @param options - the uv executable.
 * @returns the steps; empty when the engine is not managed.
 */
export function engineSetupSteps(engine: EngineConfig, options: { uv: string }): SetupStep[] {
  const layout = managedLayout(engine)
  if (layout === null) return []
  const env = { ...process.env, ...engine.env }
  delete env.VIRTUAL_ENV
  const syncStamp = join(layout.project, '.venv', '.pulseos-setup')
  const syncHash = async () => sha256(await readOr(join(layout.project, 'uv.lock'), ''), await readOr(join(layout.project, 'pyproject.toml'), ''))
  const phantomStamp = join(layout.phantomDir, '.pulseos-prepared')
  const phantomHash = async () => sha256(await readOr(layout.phantomSource, ''))
  return [
    {
      id: `${layout.script}:sync`,
      title: 'Installing the Python environment',
      // Not inside .venv: uv wants to create that directory itself.
      lock: join(layout.project, '.pulseos-setup.lock'),
      needed: async () => !(await exists(layout.bin)) || (await readOr(syncStamp, '')) !== await syncHash(),
      async run(io) {
        const hash = await syncHash()
        try {
          await spawnLogged(io, options.uv, ['sync', '--project', layout.project, '--locked'], env)
        } catch (error) {
          if (error instanceof CommandNotFoundError) throw new SetupError(uvMissing(options.uv), { cause: error })
          throw error
        }
        await mkdir(dirname(syncStamp), { recursive: true })
        await writeFile(syncStamp, hash)
      },
    },
    {
      id: `${layout.script}:phantoms`,
      title: 'Preparing the phantoms',
      lock: join(dirname(layout.phantomDir), `.${layout.script}-phantoms.lock`),
      needed: async () => (await readOr(phantomStamp, '')) !== await phantomHash(),
      async run(io) {
        const hash = await phantomHash()
        await spawnLogged(io, layout.bin, ['prepare-phantoms', '--phantoms', layout.phantomDir], env)
        await mkdir(layout.phantomDir, { recursive: true })
        await writeFile(phantomStamp, hash)
      },
    },
  ]
}

/**
 * The step that downloads the upstream parameter-library YAML (`scripts/sim-library-sync.mjs`,
 * which writes atomically and skips files that are present).
 * @param options - data and library directories; `baseUrl` replaces the script's default host.
 * @returns the step; it is always needed.
 */
export function librarySyncStep(options: { dataDir: string; libraryDir: string; baseUrl?: string }): SetupStep {
  return {
    id: 'library',
    title: 'Fetching the parameter library',
    lock: join(options.dataDir, '.sim-library-sync.lock'),
    needed: () => Promise.resolve(true),
    run: io => spawnLogged(io, process.execPath, [
      SYNC_SCRIPT, '--data-dir', options.dataDir, '--library-dir', options.libraryDir, ...(options.baseUrl === undefined ? [] : ['--base-url', options.baseUrl]),
    ]),
  }
}
