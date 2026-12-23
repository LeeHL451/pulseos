/**
 * `ctx.pulseSim`: the only MCP client of PulseOS simulation engines. It turns a sequence revision
 * into its `.seq` text, runs it on an engine (an MCP server, usually in Docker), caches results by
 * content, queues jobs one at a time per engine, and records every run in the session log.
 *
 * Session state is a projection over `plugin:pulseos/sim-run` and `plugin:pulseos/sim-failed`
 * (see `@pulseos/sim-protocol`). Jobs in flight and their progress live in memory only.
 * @module @pulseos/sim-service
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { appendPluginRecord, pluginRecordOf, type Session } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { RevisionRecord } from '@pulseos/seq-protocol'
import type {} from '@pulseos/seq-service'
import { BUNDLED_LIBRARY_DIRECTORY, hashParams, listSets, loadLibrary, ParamSetError, resolveParams, type Library, type ParamSetInfo } from '@pulseos/sim-library'
import {
  ENGINE_ERROR_PREFIX, isPartInfo, isResultKey, partByteLength, SIM_FAILED_RECORD, SIM_PROTOCOL, SIM_RUN_RECORD,
  type EngineState, type PartInfo, type PhantomInfo, type RunParams, type SimAuthor, type SimJob, type SimFailedRecord, type SimFailureKind,
  type SimParams, type SimPart, type SimRunRecord, type SimSettings, type SimulateReply, type SliceOrientation,
} from '@pulseos/sim-protocol'
import { EngineConnection, EngineToolError, EngineUnavailableError } from './engine.ts'
import { engineSetupSteps, librarySyncStep, runSetup, type SetupProgress } from './provision.ts'
import { launchSpec, probeHost, resolveEngine, selectLauncher, type ConcreteEngine, type EngineConfig, type LaunchSpec } from './launch.ts'

export { EngineUnavailableError, EngineToolError } from './engine.ts'
export type { EngineState, EngineStatus, Progress, SimJob } from '@pulseos/sim-protocol'
export { resolveEngine, selectLauncher, probeHost, launchSpec } from './launch.ts'
export type { ConcreteEngine, EngineConfig, HostFacts } from './launch.ts'
export { SetupError, runSetup, engineSetupSteps, librarySyncStep, type SetupProgress, type SetupStep } from './provision.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** One finished simulation. */
    'plugin:pulseos/sim-run': SimRunRecord
    /** A simulation that produced no result. */
    'plugin:pulseos/sim-failed': SimFailedRecord
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** PulseOS sequence simulation. */
    pulseSim: PulseSimService
  }
}

/** Per-session simulation state folded from the session log. */
export interface SimulationState {
  runs: SimRunRecord[]
  /** The latest failure, with the number of runs recorded before it. */
  lastFailure: (SimFailedRecord & { afterRuns: number }) | null
}

const EMPTY: SimulationState = { runs: [], lastFailure: null }
const PROJECTION_KEY = 'pulseosSimulation'

/** What to simulate. Unset fields use the latest revision and the configured defaults (a parameter set has a default per phantom only). */
export interface SimRequest {
  rev?: number
  engine?: string
  phantom?: string
  settings?: SimSettings
  /** Parameter-set ID. */
  params?: string
  /** One pulseq-cest YAML for every tissue, instead of a set; `name` is recorded as the set. Wins over `params`. */
  inlineParams?: { name: string; yaml: string }
  author: SimAuthor
  /** Why, in the requester's words. */
  cause: string
}

export type SimOutcome = { ok: true; run: SimRunRecord } | { ok: false; failure: SimFailedRecord }

/** The request cannot be served in the session's current state (no sequence, unknown revision or engine). */
export class SimRequestError extends Error {
  override name = 'SimRequestError'
}

/** A stored result is missing or does not match its key. */
export class ResultUnavailableError extends Error {
  override name = 'ResultUnavailableError'
}

/** A stored phantom scout: where to read it, and what the page needs to place slices on it. */
export interface PhantomScout {
  engine: string
  phantom: PhantomInfo
  /** `sha256:<hex>`; read the `scout` part with {@link PulseSimService.part}. */
  resultKey: string
  /** `[nz, ny, nx]`. */
  shape: number[]
  /** Default slice position per orientation, mm from the phantom centre. */
  centres: Record<SliceOrientation, number>
}

/** Service configuration. */
export interface Config {
  /** Directory for results (`<dataDir>/sim/<hex>/`). Shared with the engine processes. */
  dataDir: string
  /** Engines by ID; fields left out take the engine's defaults (resolved in the constructor). */
  engines: Record<string, Partial<EngineConfig>>
  defaultEngine: string
  defaultPhantom: string
  /** Parameter set used when a request names none, by `<engine>/<phantom>`, then by phantom. */
  defaultParams: Record<string, string>
  /** Directory with `entries/` and `sets/`; upstream YAML is read from `<dataDir>/sim-library`. */
  libraryDir: string
  /** Wall-clock limit of one simulation. */
  timeoutMs: number
  /** Limit for starting an engine and listing its phantoms (Docker start and torch import). */
  connectTimeoutMs: number
  /** Stop an engine after this long without work; 0 keeps it running. */
  idleShutdownMs: number
  /** The uv executable that sets up managed local engines. */
  uv: string
  /** Host the upstream parameter-library YAML is fetched from; null uses the sync script's default (raw.githubusercontent.com). */
  libraryBaseUrl: string | null
}

const REPO = fileURLToPath(new URL('../../../../', import.meta.url))

/**
 * Engine fields carry no schema defaults: an engine's defaults depend on its ID (see
 * {@link resolveEngine}), which a per-field default cannot express.
 */
const EngineSchema = z.object({
  launcher: z.union(['auto', 'docker', 'local', 'fake'] as const).description('How the engine process is started; default auto: Docker when it runs and has the image, else a local uv environment.'),
  image: z.string().description('Docker image (docker launcher).'),
  gpu: z.union([z.natural(), z.const(null), z.const('auto')]).description('GPU index for --gpus device=N; null runs on the CPU; auto (default) is GPU 0 when nvidia-smi works, else the CPU (docker launcher).'),
  command: z.union([z.array(z.string()), z.const(null)]).description('Command of the local launcher; null (default) sets up and runs the uv project of the engine.'),
  project: z.union([z.string(), z.const(null)]).description('Absolute uv project directory of a managed local engine.'),
  script: z.union([z.string(), z.const(null)]).description('Console script of the uv project, e.g. mrzero-mcp.'),
  device: z.string().description('Device of the local launcher: auto, cpu, cuda or cuda:N; default auto.'),
  env: z.dict(z.string()).description('Extra environment of the local launcher.'),
  memory: z.string().description('Container memory limit (docker launcher).'),
  fakeDelayMs: z.natural().description('Per-line delay of the fake engine.'),
  defaultPhantom: z.union([z.string(), z.const(null)]).description('Phantom used when a request names none; null uses the service default.'),
  exchange: z.boolean().description('The engine simulates MT and CEST exchange pools; default false (water pool only), true for bmc. The panel hides MT/CEST parameter sets of an engine that does not.'),
}) as unknown as z<Partial<EngineConfig>, Partial<EngineConfig>>

/** Simulation service; see the module documentation. */
export class PulseSimService extends Service {
  static inject = ['pulseSeq', 'sessionProjections']

  static Config: z<Partial<Config>, Config> = z.object({
    dataDir: z.string().default(join(REPO, '.pulseos-data')).description('Directory for simulation results (dataDir/sim).'),
    engines: z.dict(EngineSchema).default({ mrzero: {}, bmc: {} }).description('Simulation engines by ID; `mrzero` and `bmc` have built-in defaults.'),
    defaultEngine: z.string().default('mrzero').description('Engine used when a request names none.'),
    defaultPhantom: z.string().default('brainweb-3d').description('Phantom used when a request names none and its engine sets no defaultPhantom.'),
    defaultParams: z.dict(z.string()).default({
      'brainweb-3d': 'brainweb-3t', 'bmc/brainweb-3d': 'brainweb-cest-3t', 'brainweb-axial': 'brainweb-3t', tubes: 'tubes-3t', voxel: 'WM_3T_default_7pool_bmsim',
    }).description('Parameter set used when a request names none, by `<engine>/<phantom>` and then by phantom.'),
    libraryDir: z.string().default(BUNDLED_LIBRARY_DIRECTORY).description('Parameter library directory (entries/ and sets/). Upstream YAML is read from dataDir/sim-library.'),
    timeoutMs: z.natural().min(1000).max(2_147_483_647).default(600_000).description('Wall-clock limit of one simulation.'),
    connectTimeoutMs: z.natural().min(1000).default(180_000).description('Limit for connecting to an engine process and its first two calls; first-run setup is not counted.'),
    idleShutdownMs: z.natural().default(900_000).description('Stop an idle engine after this long; 0 keeps it running.'),
    uv: z.string().default('uv').description('The uv executable that sets up managed local engines.'),
    libraryBaseUrl: z.union([z.string(), z.const(null)]).default(null).description('Host of the upstream parameter-library YAML; null uses raw.githubusercontent.com.'),
  }) as unknown as z<Partial<Config>, Config>

  private projection: ProjectionHandle<SimulationState> | undefined
  private readonly connections = new Map<string, EngineConnection>()
  private readonly engineConfigs = new Map<string, EngineConfig>()
  /** The launcher each engine's last start chose. */
  private readonly launchers = new Map<string, ConcreteEngine['launcher']>()
  private readonly jobs = new Map<string, { job: SimJob; controller: AbortController; resolve: (o: SimOutcome) => void; request: SimRequest; session: Session; revision: RevisionRecord }>()
  private readonly stopped = new AbortController()
  /** The library fetch in flight, shared by the jobs that need it. */
  private librarySync: Promise<boolean> | undefined
  private readonly queues = new Map<string, string[]>()
  private readonly running = new Set<string>()
  private readonly listeners = new Set<(sessionId: string) => void>()

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'pulseSim')
    if (!isAbsolute(config.dataDir)) throw new Error(`pulseSim: dataDir must be an absolute path, got "${config.dataDir}"`)
    if (config.engines[config.defaultEngine] === undefined) throw new Error(`pulseSim: defaultEngine "${config.defaultEngine}" is not configured`)
    for (const [id, engine] of Object.entries(config.engines)) {
      if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error(`pulseSim: engine ID "${id}" must be lowercase letters, digits and dashes`)
      const resolved = resolveEngine(id, engine)
      this.engineConfigs.set(id, resolved)
      this.connections.set(id, new EngineConnection(id, io => this.launch(id, resolved, io), {
        connectTimeoutMs: config.connectTimeoutMs, idleShutdownMs: config.idleShutdownMs, onChange: () => { this.notify('*') },
      }))
    }
  }

  /**
   * What starts an engine: make its result directory (Docker would create a missing mount source
   * owned by root), probe the host, make the automatic choices, and set a managed local engine up
   * (first run only; see `provision.ts`). Probed on every start, so an image built later is used
   * from the next start.
   */
  private async launch(id: string, engine: EngineConfig, io: { signal: AbortSignal; onSetup: (progress: SetupProgress) => void }): Promise<LaunchSpec> {
    await mkdir(this.resultDir, { recursive: true })
    const concrete: ConcreteEngine = selectLauncher(engine, await probeHost(engine))
    this.launchers.set(id, concrete.launcher)
    this.notify('*')
    if (concrete.launcher === 'local') {
      const steps = engineSetupSteps(concrete, { uv: this.config.uv })
      try {
        await runSetup(steps, { signal: io.signal, onProgress: io.onSetup, logFile: join(this.config.dataDir, 'logs', `sim-setup-${id}.log`) })
      } catch (error) {
        throw io.signal.aborted ? error : new EngineUnavailableError((error as Error).message, { cause: error })
      }
    }
    return launchSpec(concrete, this.resultDir, { uid: process.getuid?.() ?? 10001, gid: process.getgid?.() ?? 10001 })
  }

  /** Directory engines write results to. */
  get resultDir(): string {
    return join(this.config.dataDir, 'sim')
  }

  get defaults(): { engine: string; phantom: string; params: Record<string, string> } {
    return { engine: this.config.defaultEngine, phantom: this.config.defaultPhantom, params: { ...this.config.defaultParams } }
  }

  /**
   * Load the parameter library from disk. It is read on every call, so a `sim-library:sync` shows up without a restart.
   * @returns the validated library.
   */
  library(): Promise<Library> {
    return loadLibrary({ libraryDir: this.config.libraryDir, dataDir: this.config.dataDir })
  }

  /**
   * Parameter sets a picker offers.
   * @param phantom - only sets for this phantom or for any phantom; all sets when omitted.
   * @returns explicit sets first, then one implicit set per entry.
   */
  async paramSets(phantom?: string): Promise<ParamSetInfo[]> {
    return listSets(await this.library(), phantom)
  }

  protected async [Service.init](): Promise<void> {
    this.projection = await this.ctx.sessionProjections.register<typeof PROJECTION_KEY, SimulationState>({
      key: PROJECTION_KEY,
      stateSchema: zod.custom<SimulationState>(value => typeof value === 'object' && value !== null && 'runs' in value),
      init: () => EMPTY,
      apply: applySimRecord,
      stateVersion: 1,
    })
    this.ctx.effect(() => () => {
      this.stopped.abort(new Error('the simulation service stopped'))
      for (const entry of this.jobs.values()) entry.controller.abort(new Error('the simulation service stopped'))
      for (const connection of this.connections.values()) void connection.close()
    }, 'pulseSim: engines')
  }

  /**
   * Simulation state of a session.
   * @param session - the session.
   * @returns runs and the last failure.
   */
  state(session: Session): SimulationState {
    if (this.projection === undefined) throw new Error('pulseSim: the session projection is not registered yet')
    return this.projection.stateOf(session)
  }

  /**
   * Queued and running jobs of a session, oldest first.
   * @param session - the session.
   * @returns the jobs.
   */
  jobsOf(session: Session): SimJob[] {
    const id = String(session.id)
    return [...this.jobs.values()].map(e => e.job).filter(j => j.sessionId === id).toSorted((a, b) => a.queuedAt - b.queuedAt)
  }

  /** Configured engines and their connection state. */
  engines(): EngineState[] {
    return [...this.connections.entries()].map(([id, c]) => ({
      id, launcher: this.launchers.get(id) ?? this.engineConfigs.get(id)!.launcher, status: c.status, error: c.error, setup: c.setup, info: c.info, phantoms: c.phantoms,
      defaultPhantom: this.defaultPhantom(id), exchange: this.engineConfigs.get(id)!.exchange,
    }))
  }

  /**
   * Start an engine and list its phantoms.
   * @param engine - engine ID; default engine when omitted.
   * @returns the engine state after connecting.
   */
  async connect(engine = this.config.defaultEngine): Promise<EngineState> {
    const connection = this.connection(engine)
    await connection.connect()
    return this.engines().find(e => e.id === engine)!
  }

  /**
   * The scout of a 3D phantom, to plan slices on: stored once per engine version and phantom content.
   * @param engine - engine ID; default engine when omitted.
   * @param phantom - phantom ID; the engine's default when omitted.
   * @returns where the scout is stored.
   * @throws SimRequestError for an unknown engine or phantom, ResultUnavailableError when the engine has no scout of it.
   */
  async scout(engine = this.config.defaultEngine, phantom = this.defaultPhantom(engine)): Promise<PhantomScout> {
    const connection = this.connection(engine)
    const live = await connection.connect()
    const info = live.phantoms.find(p => p.id === phantom)
    if (info === undefined) throw new SimRequestError(`the ${engine} engine has no phantom "${phantom}"; phantoms: ${live.phantoms.map(p => p.id).join(', ')}`)
    if (!(info.dims[2] > 1)) throw new ResultUnavailableError(`phantom "${phantom}" is one slice; there is no volume to plan on`)
    const key = sha256Hex(JSON.stringify({ protocol: SIM_PROTOCOL, scout: true, engine: live.info.engine, engineVersion: live.info.engineVersion, phantom: info.hash }))
    const found = (meta: { parts?: { scout?: PartInfo }; centres?: Record<SliceOrientation, number> }): PhantomScout | undefined =>
      isPartInfo(meta.parts?.scout) && meta.centres !== undefined ? { engine, phantom: info, resultKey: `sha256:${key}`, shape: meta.parts.scout.shape, centres: meta.centres } : undefined
    try {
      const cached = found(JSON.parse(await readFile(join(this.resultDir, key, 'meta.json'), 'utf8')))
      if (cached !== undefined) return cached
    } catch {
      // Not stored yet: ask the engine.
    }
    await mkdir(this.resultDir, { recursive: true })
    let reply
    try {
      reply = await connection.scout({ phantom, resultKey: key }, this.config.connectTimeoutMs)
    } catch (error) {
      if (error instanceof EngineToolError) throw new ResultUnavailableError(`the ${engine} engine has no scout of "${phantom}": ${error.message}`, { cause: error })
      throw error
    }
    if (reply === undefined) throw new ResultUnavailableError(`the ${engine} engine does not offer phantom scouts`)
    return { engine, phantom: info, resultKey: `sha256:${key}`, shape: reply.parts.scout.shape, centres: reply.centres }
  }

  /**
   * Subscribe to job changes (queued, progress, finished). The argument is a session ID, or `*` for engine changes.
   * @param listener - callback.
   * @returns unsubscribe.
   */
  onChange(listener: (sessionId: string) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private notify(sessionId: string): void {
    for (const listener of this.listeners) {
      try {
        listener(sessionId)
      } catch {
        // A listener's failure must not stop the job.
      }
    }
  }

  private defaultPhantom(engine: string): string {
    return this.engineConfigs.get(engine)?.defaultPhantom ?? this.config.defaultPhantom
  }

  private connection(engine: string): EngineConnection {
    const connection = this.connections.get(engine)
    if (connection === undefined) throw new SimRequestError(`there is no engine "${engine}"; engines: ${[...this.connections.keys()].join(', ')}`)
    return connection
  }

  /**
   * Queue a simulation. One job runs at a time per engine. A newer request of the same session,
   * engine, phantom and parameter set supersedes an older one that has not started yet.
   * @param session - the session that owns the run.
   * @param request - what to simulate.
   * @param signal - cancellation of this job.
   * @returns the job ID and its outcome.
   */
  async run(session: Session, request: SimRequest, signal?: AbortSignal): Promise<{ id: string; done: Promise<SimOutcome> }> {
    const seq = this.ctx.pulseSeq
    const revision = request.rev === undefined ? seq.current(session) : seq.revision(session, request.rev)
    if (revision === undefined) {
      throw new SimRequestError(request.rev === undefined ? 'no sequence has been built in this session yet' : `there is no revision r${request.rev}`)
    }
    const engine = request.engine ?? this.config.defaultEngine
    this.connection(engine)
    const phantom = request.phantom ?? this.defaultPhantom(engine)
    const params = request.inlineParams?.name ?? request.params ?? this.config.defaultParams[`${engine}/${phantom}`] ?? this.config.defaultParams[phantom]
    if (params === undefined) {
      const known = this.connection(engine).phantoms
      if (known !== null && !known.some(p => p.id === phantom)) {
        throw new SimRequestError(`the ${engine} engine has no phantom "${phantom}"; phantoms: ${known.map(p => p.id).join(', ')}`)
      }
      const offered = (await this.paramSets(phantom)).map(set => set.id)
      throw new SimRequestError(`phantom "${phantom}" has no default parameter set; name one with params. Sets for it: ${offered.slice(0, 8).join(', ')}${offered.length > 8 ? `, and ${offered.length - 8} more` : ''}`)
    }
    const sessionId = String(session.id)
    const queue = this.queues.get(engine) ?? []
    this.queues.set(engine, queue)
    for (const id of queue.slice()) {
      const entry = this.jobs.get(id)!
      if (entry.job.sessionId === sessionId && entry.job.phantom === phantom && entry.job.params === params) this.finish(id, { kind: 'superseded', message: `superseded by a newer request (r${revision.rev})` }, false)
    }
    const id = randomUUID().slice(0, 8)
    const controller = new AbortController()
    signal?.addEventListener('abort', () => { controller.abort(signal.reason) }, { once: true })
    const job: SimJob = { id, sessionId, rev: revision.rev, engine, phantom, params, author: request.author, state: 'queued', progress: null, queuedAt: Date.now(), startedAt: null }
    const done = new Promise<SimOutcome>((resolve) => {
      this.jobs.set(id, { job, controller, resolve, request: { ...request, engine, phantom, params }, session, revision })
    })
    queue.push(id)
    this.notify(sessionId)
    void this.pump(engine)
    return { id, done }
  }

  /**
   * Cancel a session's job, or all of them.
   * @param session - the session.
   * @param id - job ID; all jobs of the session when omitted.
   * @returns the number of jobs cancelled.
   */
  cancel(session: Session, id?: string): number {
    let count = 0
    for (const job of this.jobsOf(session)) {
      if (id !== undefined && job.id !== id) continue
      const entry = this.jobs.get(job.id)!
      if (job.state === 'queued') this.finish(job.id, { kind: 'cancelled', message: 'the simulation was cancelled before it started' }, true)
      else entry.controller.abort(new Error('cancelled'))
      count++
    }
    return count
  }

  private async pump(engine: string): Promise<void> {
    if (this.running.has(engine)) return
    const queue = this.queues.get(engine)!
    const next = queue.shift()
    if (next === undefined) return
    this.running.add(engine)
    try {
      await this.execute(next)
    } finally {
      this.running.delete(engine)
      void this.pump(engine)
    }
  }

  private finish(id: string, outcome: { kind: SimFailureKind; message: string } | SimRunRecord, record: boolean): void {
    const entry = this.jobs.get(id)
    if (entry === undefined) return
    this.jobs.delete(id)
    const queue = this.queues.get(entry.job.engine)
    const at = queue?.indexOf(id) ?? -1
    if (at >= 0) queue!.splice(at, 1)
    if ('resultKey' in outcome) {
      appendPluginRecord(entry.session, SIM_RUN_RECORD, outcome)
      entry.resolve({ ok: true, run: outcome })
    } else {
      const { request } = entry
      const failure: SimFailedRecord = {
        id, rev: entry.revision.rev, engine: request.engine!, phantom: request.phantom!, settings: request.settings ?? {}, params: request.params!,
        author: request.author, cause: request.cause, error: outcome,
      }
      if (record) appendPluginRecord(entry.session, SIM_FAILED_RECORD, failure)
      entry.resolve({ ok: false, failure })
    }
    this.notify(entry.job.sessionId)
  }

  private async execute(id: string): Promise<void> {
    const entry = this.jobs.get(id)
    if (entry === undefined) return
    const { job, controller, request, revision } = entry
    if (controller.signal.aborted) {
      this.finish(id, { kind: 'cancelled', message: 'the simulation was cancelled before it started' }, true)
      return
    }
    job.state = 'running'
    job.startedAt = Date.now()
    this.notify(job.sessionId)
    const connection = this.connection(job.engine)
    try {
      let seqText: string
      try {
        seqText = await readFile(this.ctx.pulseSeq.seqPath(revision), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        this.finish(id, { kind: 'input', message: `the .seq file of r${revision.rev} is not in the store; rebuild the sequence first` }, true)
        return
      }
      const seqHash = `sha256:${sha256Hex(seqText)}`
      // Cancel stops a first-run download in progress; the connection goes back to stopped.
      const stopSetup = () => { connection.cancelSetup() }
      controller.signal.addEventListener('abort', stopSetup, { once: true })
      let live: Awaited<ReturnType<EngineConnection['connect']>>
      try {
        live = await connection.connect()
      } finally {
        controller.signal.removeEventListener('abort', stopSetup)
      }
      const phantom = live.phantoms.find(p => p.id === job.phantom)
      if (phantom === undefined) {
        this.finish(id, { kind: 'input', message: `the ${job.engine} engine has no phantom "${job.phantom}"; phantoms: ${live.phantoms.map(p => p.id).join(', ')}` }, true)
        return
      }
      let params: SimParams
      try {
        params = request.inlineParams === undefined ? await this.resolveWithLibrary(job, phantom.tissues, controller.signal) : inlineParams(request.inlineParams)
      } catch (error) {
        if (!(error instanceof ParamSetError)) throw error
        this.finish(id, { kind: 'input', message: error.message }, true)
        return
      }
      const runParams: RunParams = {
        set: params.set, hash: params.hash, entries: Object.fromEntries(Object.entries(params.tissues).map(([tissue, applied]) => [tissue, applied.id])),
        ...(request.inlineParams === undefined ? {} : { inline: true }),
      }
      const settings = canonicalSettings(request.settings ?? {})
      const key = sha256Hex(JSON.stringify({ protocol: SIM_PROTOCOL, seqHash, engine: live.info.engine, engineVersion: live.info.engineVersion, serverVersion: live.info.version, phantom: phantom.hash, params: params.hash, settings }))
      const base = {
        id, rev: revision.rev, seq: revision.seq, engine: job.engine, engineVersion: live.info.engineVersion, phantom: phantom.id, settings, params: runParams,
        resultKey: `sha256:${key}`, seqHash, author: request.author, cause: request.cause,
      }
      const cached = await this.cachedReply(key)
      if (cached !== undefined) {
        this.finish(id, runRecord(base, cached, true), true)
        return
      }
      await mkdir(this.resultDir, { recursive: true })
      const reply = await connection.simulate({ seqText, seqHash, phantom: phantom.id, resultKey: key, settings, params }, {
        signal: controller.signal,
        timeoutMs: this.config.timeoutMs,
        onprogress: (progress) => { job.progress = progress; this.notify(job.sessionId) },
      })
      if (reply.resultKey !== key) throw new EngineToolError('the engine stored the result under a different key')
      this.finish(id, runRecord(base, reply, false), true)
    } catch (error) {
      if (controller.signal.aborted) this.finish(id, { kind: 'cancelled', message: 'the simulation was cancelled' }, true)
      else if (error instanceof EngineUnavailableError) this.finish(id, { kind: 'unavailable', message: error.message }, true)
      else if (error instanceof EngineToolError) {
        const kind = /cancel/i.test(error.message) ? 'cancelled' : error.message.startsWith(ENGINE_ERROR_PREFIX) ? 'engine' : 'input'
        const message = kind === 'cancelled' ? error.message : `the ${job.engine} engine ${kind === 'input' ? 'rejected' : 'failed on'} r${revision.rev} (${revision.seq}): ${error.message}`
        this.finish(id, { kind, message }, true)
      }
      else if (/timed? ?out/i.test((error as Error).message)) this.finish(id, { kind: 'timeout', message: `the simulation did not finish within ${this.config.timeoutMs} ms` }, true)
      else this.finish(id, { kind: 'engine', message: `the ${job.engine} engine failed on r${revision.rev} (${revision.seq}): ${(error as Error).message}` }, true)
    }
  }

  /**
   * Resolve a job's parameter set. An upstream entry that is not downloaded yet is fetched once
   * (shared by concurrent jobs), then the library is read again; when the fetch itself failed
   * (offline), the library's message gains one sentence saying so. The details are in the setup log.
   */
  private async resolveWithLibrary(job: SimJob, tissues: string[], signal: AbortSignal): Promise<SimParams> {
    try {
      return resolveParams(await this.library(), job.params, tissues)
    } catch (error) {
      if (!(error instanceof ParamSetError) || error.kind !== 'not-synced') throw error
      job.progress = { done: 0, total: null, message: 'Fetching the parameter library' }
      this.notify(job.sessionId)
      const fetched = await abortable(this.syncLibrary(), signal)
      try {
        return resolveParams(await this.library(), job.params, tissues)
      } catch (again) {
        if (again instanceof ParamSetError && !fetched) throw new ParamSetError(again.kind, `${again.message} The automatic download failed; check the network connection.`)
        throw again
      }
    }
  }

  /** Download the upstream parameter-library YAML; resolves to whether it worked (the log file has the reason when not). */
  private syncLibrary(): Promise<boolean> {
    this.librarySync ??= runSetup([librarySyncStep({ dataDir: this.config.dataDir, libraryDir: this.config.libraryDir, ...(this.config.libraryBaseUrl === null ? {} : { baseUrl: this.config.libraryBaseUrl }) })], {
      signal: this.stopped.signal, onProgress: () => undefined, logFile: join(this.config.dataDir, 'logs', 'sim-setup-library.log'),
    }).then(() => true, () => false).finally(() => { this.librarySync = undefined })
    return this.librarySync
  }

  private async cachedReply(key: string): Promise<SimulateReply | undefined> {
    try {
      const meta = JSON.parse(await readFile(join(this.resultDir, key, 'meta.json'), 'utf8')) as SimulateReply
      return { ...meta, warnings: meta.warnings ?? [], timing: meta.timing ?? {}, device: meta.device ?? 'unknown' }
    } catch {
      // Not cached (or unreadable): simulate.
      return undefined
    }
  }

  /**
   * Metadata of a stored result.
   * @param resultKey - `sha256:<hex>` or bare hex.
   * @returns the parts and the engine's metadata.
   */
  async result(resultKey: string): Promise<{ parts: Partial<Record<SimPart, PartInfo>>; meta: Record<string, unknown> }> {
    const key = resultKey.replace(/^sha256:/, '')
    if (!isResultKey(key)) throw new ResultUnavailableError(`"${resultKey}" is not a result key`)
    let meta: Record<string, unknown>
    try {
      meta = JSON.parse(await readFile(join(this.resultDir, key, 'meta.json'), 'utf8')) as Record<string, unknown>
    } catch (error) {
      throw new ResultUnavailableError(`result ${resultKey} is not in the store; simulate again`, { cause: error })
    }
    return { parts: (meta.parts ?? {}) as Partial<Record<SimPart, PartInfo>>, meta }
  }

  /**
   * Bytes of one stored array.
   * @param resultKey - result key.
   * @param part - array name.
   * @returns the part's shape and element type, and its bytes.
   */
  async part(resultKey: string, part: SimPart): Promise<{ info: PartInfo; bytes: Uint8Array }> {
    const { parts } = await this.result(resultKey)
    const info = parts[part]
    if (!isPartInfo(info)) throw new ResultUnavailableError(`result ${resultKey} has no ${part}`)
    const bytes = await readFile(join(this.resultDir, resultKey.replace(/^sha256:/, ''), info.file))
    const expected = partByteLength(info)
    if (bytes.byteLength !== expected) throw new ResultUnavailableError(`stored ${part} of ${resultKey} has ${bytes.byteLength} bytes, expected ${expected}`)
    return { info, bytes }
  }
}

type RunIdentity = Omit<SimRunRecord, 'kind' | 'grid' | 'stats' | 'spectrum' | 'cached' | 'device' | 'timing' | 'warnings'>

/** The run record of an engine reply (fresh or from the cache), by result kind. */
function runRecord(base: RunIdentity, reply: SimulateReply, cached: boolean): SimRunRecord {
  const ignoredPools = reply.params?.ignoredPools ?? 0
  const common = { ...base, ...(ignoredPools > 0 && base.params !== undefined ? { params: { ...base.params, ignoredPools } } : {}), cached, device: reply.device, timing: reply.timing, warnings: reply.warnings, ...(reply.slice === undefined ? {} : { slice: reply.slice }) }
  return reply.kind === 'spectrum' ? { ...common, kind: 'spectrum', spectrum: reply.spectrum } : { ...common, grid: reply.grid, stats: reply.stats }
}

/** Inline YAML as the wire form: one entry for every tissue. */
function inlineParams({ name, yaml }: { name: string; yaml: string }): SimParams {
  const tissues = { '*': { id: name, yaml } }
  return { set: name, hash: hashParams(tissues), tissues }
}

/** A promise that rejects with the signal's reason as soon as it aborts, whatever the promise does. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    const onAbort = () => { reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => { signal.removeEventListener('abort', onAbort) })
  })
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Settings with sorted keys and without undefined values, so equal settings hash equally.
 * @param settings - settings.
 * @returns canonical settings.
 */
export function canonicalSettings(settings: SimSettings): SimSettings {
  return Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== undefined).toSorted(([a], [b]) => a.localeCompare(b))) as SimSettings
}

/**
 * Fold one session event into the simulation state; unrelated events return the same state.
 * @param state - state before the event.
 * @param event - session event.
 * @returns state after the event.
 */
export function applySimRecord(state: SimulationState, event: SessionEvent): SimulationState {
  const record = pluginRecordOf(event)
  if (record === undefined) return state
  switch (record.type) {
    case SIM_RUN_RECORD:
      return { ...state, runs: [...state.runs, record.data as SimRunRecord] }
    case SIM_FAILED_RECORD:
      return { ...state, lastFailure: { ...(record.data as SimFailedRecord), afterRuns: state.runs.length } }
    default:
      return state
  }
}

export default PulseSimService
