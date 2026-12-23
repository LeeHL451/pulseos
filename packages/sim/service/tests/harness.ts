/** A `PulseSimService` on a temporary data directory, with a stand-in sequence service that serves one revision. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { Session, type SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { RevisionRecord } from '@pulseos/seq-protocol'
import PulseSimService, { type Config, type SimOutcome, type SimRequest } from '../src/index.ts'

const SEQ = `[BLOCKS]\n 1 10 1 0 0 1 0 0\n 2 10 0 1 0 0 1 0\n 3 10 0 1 0 0 1 0\n\n[ADC]\n1 8 100 0 0 0\n`

export interface Harness {
  sim: PulseSimService
  session: Session
  dataDir: string
  /** Queue a simulation of r1 and wait for its outcome. */
  run(request?: Partial<SimRequest>): Promise<SimOutcome>
  /** Queue a simulation of r1; resolves to the job once it is queued. */
  start(request?: Partial<SimRequest>): Promise<{ id: string; done: Promise<SimOutcome> }>
  dispose(): Promise<void>
}

/**
 * @param config - service configuration; `dataDir` defaults to a fresh temporary directory (pass one to share it).
 * @returns the service and helpers.
 */
export async function startSim(config: Partial<Config>): Promise<Harness> {
  const scratch = await mkdtemp(join(tmpdir(), 'pulseos-sim-harness-'))
  const seqFile = join(scratch, 'r1.seq')
  await writeFile(seqFile, SEQ)
  const revision = { rev: 1, seq: 'gre2d', modelHash: `sha256:${'1'.repeat(64)}` } as unknown as RevisionRecord
  const session = Session.create(brandString<SessionId>(`harness-${Math.random().toString(36).slice(2)}`))
  const ctx = new Context()
  ctx.provide('pulseSeq', { current: () => revision, revision: () => revision, seqPath: () => seqFile })
  ctx.provide('sessionProjections', { register: () => Promise.resolve({ stateOf: () => ({ runs: [], lastFailure: null }) }) })
  const dataDir = config.dataDir ?? join(scratch, 'data')
  await mkdir(dataDir, { recursive: true })
  await ctx.plugin(PulseSimService, {
    defaultPhantom: 'tubes', defaultParams: { tubes: 'tubes-3t' }, idleShutdownMs: 0, libraryBaseUrl: 'http://127.0.0.1:1', ...config, dataDir,
  })
  const sim = ctx.pulseSim
  const start = (request: Partial<SimRequest> = {}) => sim.run(session, { rev: 1, author: 'user', cause: 'test', ...request })
  return {
    sim, session, dataDir, start,
    run: async request => (await start(request)).done,
    dispose: async () => {
      await ctx.fiber.dispose()
      await rm(scratch, { recursive: true, force: true })
    },
  }
}
