/**
 * One engine connection: an MCP client over stdio to an engine process. Started lazily, restarted
 * after a crash on the next call, and stopped after an idle period.
 */
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import {
  parseEngineInfo, parsePhantoms, parseScoutReply, parseSimulateReply, SIM_TOOLS,
  type EngineInfo, type EngineStatus, type PhantomInfo, type Progress, type ScoutArgs, type ScoutReply, type SimulateArgs, type SimulateReply,
} from '@pulseos/sim-protocol'
import type { LaunchSpec } from './launch.ts'
import type { SetupProgress } from './provision.ts'


/** The engine could not be started or reached. */
export class EngineUnavailableError extends Error {
  override name = 'EngineUnavailableError'
}

/** The engine answered a call with an error result (bad input, or a failure inside the engine). */
export class EngineToolError extends Error {
  override name = 'EngineToolError'
}


/** The structured content of a tool result; an error result throws {@link EngineToolError} with the engine's message. */
function toolResult(result: { isError?: boolean | undefined; content?: unknown; structuredContent?: unknown }): unknown {
  if (result.isError === true) {
    // Python FastMCP prefixes every error with "Error executing tool <name>: "; the rest is the engine's message.
    const text = ((result.content ?? []) as { type: string; text?: string }[]).map(c => c.text ?? '').join('\n').trim().replace(/^Error executing tool \S+: /, '')
    throw new EngineToolError(text || 'the engine reported an error')
  }
  return result.structuredContent
}

interface Live { client: Client; transport: StdioClientTransport; info: EngineInfo; phantoms: PhantomInfo[] }

const STDERR_TAIL = 4000

export class EngineConnection {
  private live: Promise<Live> | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  /** Aborts the launch (and its setup) in flight; undefined once the process is being started. */
  private launching: AbortController | undefined
  private busy = 0
  private stderr = ''
  status: EngineStatus = 'stopped'
  error: string | null = null
  /** The running setup step; non-null only in status `setup`. */
  setup: SetupProgress | null = null
  info: EngineInfo | null = null
  phantoms: PhantomInfo[] | null = null

  constructor(
    readonly id: string,
    /** Prepare and describe the process: first-run setup (reported through `onSetup`, stopped by `signal`), then its command. */
    private readonly launch: (io: { signal: AbortSignal; onSetup: (progress: SetupProgress) => void }) => Promise<LaunchSpec>,
    private readonly options: { connectTimeoutMs: number; idleShutdownMs: number; onChange?: () => void },
  ) {}

  /** Start the engine (if needed) and return its identity and phantoms. */
  async connect(): Promise<Live> {
    this.live ??= this.open()
    try {
      return await this.live
    } catch (error) {
      this.live = undefined
      throw error
    }
  }

  private async open(): Promise<Live> {
    this.set('starting', null)
    const launching = new AbortController()
    this.launching = launching
    let spec: LaunchSpec
    try {
      spec = await this.launch({ signal: launching.signal, onSetup: (progress) => { this.setup = progress; this.set('setup', null) } })
    } catch (error) {
      this.launching = undefined
      if (launching.signal.aborted) {
        // Cancelled: not a failure of the engine.
        this.set('stopped', null)
        throw error
      }
      const message = error instanceof EngineUnavailableError ? error.message : `could not start the ${this.id} engine: ${(error as Error).message}`
      this.set('unavailable', message)
      throw error instanceof EngineUnavailableError ? error : new EngineUnavailableError(message, { cause: error })
    }
    this.launching = undefined
    this.set('starting', null)
    const transport = new StdioClientTransport({ command: spec.command, args: spec.args, env: spec.env, stderr: 'pipe' })
    this.stderr = ''
    transport.stderr?.on('data', (chunk: Buffer) => { this.stderr = (this.stderr + chunk.toString()).slice(-STDERR_TAIL) })
    const client = new Client({ name: 'pulseos-sim', version: '0.1.0' }, { capabilities: {} })
    const timeout = { timeout: this.options.connectTimeoutMs }
    try {
      await client.connect(transport, timeout)
      const info = parseEngineInfo((await client.callTool({ name: SIM_TOOLS.info, arguments: {} }, timeout)).structuredContent)
      const phantoms = parsePhantoms((await client.callTool({ name: SIM_TOOLS.phantoms, arguments: {} }, timeout)).structuredContent)
      const live = { client, transport, info, phantoms }
      // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the SDK exposes only this hook.
      client.onclose = () => {
        // The process exited or the pipe closed; the next call starts a new one.
        if (this.live !== undefined) {
          this.live = undefined
          this.set('unavailable', `the engine process exited${this.stderrTail()}`)
        }
      }
      this.info = info
      this.phantoms = phantoms
      this.set('ready', null)
      this.touch()
      return live
    } catch (error) {
      await client.close().catch(() => undefined)
      const message = `could not start the ${this.id} engine (${spec.command} ${spec.args.at(-1) ?? ''}): ${(error as Error).message}${this.stderrTail()}`
      this.set('unavailable', message)
      throw new EngineUnavailableError(message, { cause: error })
    }
  }

  private stderrTail(): string {
    const tail = this.stderr.trim().split('\n').slice(-6).join('\n')
    return tail === '' ? '' : `\n${tail}`
  }

  /** Stop the launch in flight, e.g. a first-run download the user cancelled; the engine goes back to `stopped`. */
  cancelSetup(): void {
    this.launching?.abort(new Error('cancelled'))
  }

  private set(status: EngineStatus, error: string | null): void {
    this.status = status
    this.error = error
    if (status !== 'setup') this.setup = null
    this.options.onChange?.()
  }

  private touch(): void {
    clearTimeout(this.idleTimer)
    if (this.busy > 0 || this.options.idleShutdownMs <= 0) return
    this.idleTimer = setTimeout(() => { void this.close('idle') }, this.options.idleShutdownMs)
    this.idleTimer.unref?.()
  }

  /**
   * Run one simulation.
   * @param args - contract arguments.
   * @param options - progress callback, cancellation and deadline.
   * @returns the checked reply.
   */
  async simulate(args: SimulateArgs, options: { onprogress: (p: Progress) => void; signal: AbortSignal; timeoutMs: number }): Promise<SimulateReply> {
    const live = await this.connect()
    this.busy++
    clearTimeout(this.idleTimer)
    try {
      const result = await live.client.callTool({ name: SIM_TOOLS.simulate, arguments: { ...args } }, {
        signal: options.signal,
        // The deadline covers the whole call; progress does not extend it.
        timeout: options.timeoutMs,
        maxTotalTimeout: options.timeoutMs,
        onprogress: (p) => { options.onprogress({ done: p.progress, total: p.total ?? null, message: p.message ?? null }) },
      })
      return parseSimulateReply(toolResult(result))
    } finally {
      this.busy--
      this.touch()
    }
  }

  /**
   * Store the scout of a 3D phantom (the optional `phantom_scout` tool).
   * @param args - phantom and result key.
   * @param timeoutMs - deadline of the call.
   * @returns the checked reply, or undefined when the engine has no such tool.
   */
  async scout(args: ScoutArgs, timeoutMs: number): Promise<ScoutReply | undefined> {
    const live = await this.connect()
    this.busy++
    clearTimeout(this.idleTimer)
    try {
      const { tools } = await live.client.listTools()
      if (!tools.some(tool => tool.name === SIM_TOOLS.scout)) return undefined
      return parseScoutReply(toolResult(await live.client.callTool({ name: SIM_TOOLS.scout, arguments: { ...args } }, { timeout: timeoutMs })))
    } finally {
      this.busy--
      this.touch()
    }
  }

  /** Stop the engine process. */
  async close(reason: 'idle' | 'dispose' = 'dispose'): Promise<void> {
    clearTimeout(this.idleTimer)
    this.launching?.abort(new Error('the simulation service stopped'))
    const live = this.live
    this.live = undefined
    if (live !== undefined) {
      const opened = await live.catch(() => undefined)
      await opened?.client.close().catch(() => undefined)
    }
    if (this.status !== 'unavailable' || reason === 'dispose') this.set('stopped', null)
  }
}
