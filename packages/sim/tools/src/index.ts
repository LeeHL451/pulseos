/**
 * Model-facing simulation tools, and `[[sim:r<rev>/<phantom>]]` references in user messages.
 * - `sim_run` simulates a revision on a phantom through `ctx.pulseSim` and returns a compact summary:
 *   image contrast from an imaging engine, or the Z-spectrum from the `bmc` engine.
 * - `sim_summary` summarizes a recorded run, compared with the previous run on the same phantom.
 * - Before a model step, a user message containing `[[sim:...]]` tokens is followed by one context
 *   message (source kind `pulseos-sim-reference`) with each referenced run's summary.
 * @module @pulseos/sim-tools
 */
import type { Context } from '@deepseek-ai/cordis'
import { boundContextSummary, createUserMessage, HarnessError, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError, ToolContextUnavailableError, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@pulseos/seq-service'
import { findSimReferences, parseSliceSettings, SLICE_ORIENTATION_IDS, type AppliedParams } from '@pulseos/sim-protocol'
import { SimRequestError, type PulseSimService } from '@pulseos/sim-service'
import { describeOrigin, findRun, previousRun, summarize } from './format.ts'

export { describeOrigin, findRun, previousRun, runReference, summarize } from './format.ts'

/** Source of the injected simulation reference context. */
export interface PulseosSimReferenceSource {
  kind: 'pulseos-sim-reference'
  form: 'notice'
  summary: string
  version: 1
  references: { raw: string; resolved: boolean }[]
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'pulseos-sim-reference': PulseosSimReferenceSource
  }
}

export const name = 'pulseos-sim-tools'
export const inject = ['tools', 'pulseSim', 'pulseSeq']

/** A simulation requested by a tool failed. */
export class SimulationFailedError extends HarnessError {
  constructor(message: string) {
    super(message, 'PULSEOS_SIM_FAILED')
    this.name = 'SimulationFailedError'
  }
}

/** The tool needs a built sequence, a recorded run or a known engine. */
export class SimulationStateError extends HarnessError {
  constructor(message: string) {
    super(message, 'PULSEOS_SIM_STATE')
    this.name = 'SimulationStateError'
  }
}

const CITE = 'Cite runs in replies as [[sim:r<rev>/<phantom>]] so the user can open them in the Simulation panel.'
const REV = { type: 'integer', description: 'Revision number; omit for the latest revision.' } as const

function sessionOf(exec: ToolRunContext, tool: string): Session {
  if (exec.agent === undefined) throw new ToolContextUnavailableError(`${tool} requires an owning agent session`)
  return exec.agent.session
}

async function summaryOf(ctx: Context, sim: PulseSimService, session: Session, run: Parameters<typeof summarize>[0]): Promise<string> {
  const runs = sim.state(session).runs
  const params = ctx.pulseSeq.revision(session, run.rev)?.params
  const previous = previousRun(runs, run)
  const applied = await sim.result(run.resultKey).then(({ meta }) => meta.params as AppliedParams | undefined, () => undefined)
  const origin = run.params === undefined ? undefined : await sim.library().then(library => describeOrigin(library, Object.values(run.params!.entries)), () => undefined)
  return summarize(run, {
    defaultEngine: sim.defaults.engine, ...(params === undefined ? {} : { params }), ...(applied === undefined ? {} : { applied }),
    ...(origin === undefined ? {} : { origin }), ...(previous === undefined ? {} : { previous }),
  })
}

/**
 * Register the tools and the reference listener.
 * @param ctx - plugin context with `tools`, `pulseSim` and `pulseSeq`.
 */
export function apply(ctx: Context): void {
  const sim = ctx.pulseSim
  const text = { schema: { type: 'string' } as const, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] }

  ctx.tools.register(defineTool({
    name: 'sim_run',
    description: 'Simulate the pulse sequence on a digital phantom (MR physics simulation of the revision\'s built .seq file, whatever the sequence) and get the image contrast: mean signal per tissue, contrast ratios and the change from the previous simulation. '
      + 'Phantoms: brainweb-3d (the default: a whole BrainWeb head at 2 mm; a 2D sequence is simulated on one slice, by default the axial slice through the middle of the brain, or on the slices chosen with slice, orientation, slices, spacing, fov and offset; each slice of a stack is simulated on its own), brainweb-axial (one 1 mm brain slice) and tubes (six vials with distinct T1/T2); the brains have tissues gm, wm, csf, vessels and fat. Tissue parameters come from a parameter set (params); the result names the set and the T1, T2 and PD it used. '
      + 'The result also opens in the user\'s Simulation panel. '
      + 'For a CEST/MT preparation (a pulseq-cest sequence with offsets_ppm), use engine bmc: a Bloch-McConnell simulation that returns the Z-spectrum. On brainweb-3d (its default, parameter set brainweb-cest-3t) it simulates every tissue (a 2D sequence on one slice, as for mrzero), reports the mean over gray and white matter on that slice, and the user can hover any voxel in the panel to see that voxel\'s Z-spectrum; phantom voxel (one voxel, no slice settings) simulates one tissue. The summary gives the minimum, the APT (+3.5 ppm) and NOE (-3.5 ppm) points, an MT point when the offsets reach 10 ppm or farther from water, and MTRasym. '
      + `Build the sequence first (seq_build). ${CITE}`,
    parameters: {
      rev: REV,
      phantom: { type: 'string', description: 'Phantom ID; default brainweb-3d.' },
      params: { type: 'string', description: 'Parameter-set ID. The default depends on the phantom and engine: brainweb-3t for brainweb-3d and brainweb-axial, brainweb-cest-3t for brainweb-3d on engine bmc, tubes-3t for tubes, WM_3T_default_7pool_bmsim for voxel (engine bmc). Upstream pulseq-cest entries (library IDs such as Wang_3T--GM_3T_001_bmsim) are usable as a set and are downloaded on first use (needs network); a set that does not cover the phantom\'s tissues fails with the tissues it lacks.' },
      engine: { type: 'string', description: 'Engine ID; default mrzero. bmc simulates CEST/MT Z-spectra.' },
      params_yaml: { type: 'string', description: 'Instead of params: one tissue as pulseq-cest parameter-set YAML text (water_pool, mt_pool, cest_pool, b0, gamma), used for every tissue of the phantom.' },
      params_name: { type: 'string', description: 'A short name for params_yaml, recorded with the run; default "inline".' },
      noise: { type: 'number', description: 'Complex Gaussian noise as a fraction of the peak signal (0-1); default 0.' },
      resolution: { type: 'integer', description: 'Simulation grid per side (8-256); default the sequence matrix.' },
      slice: { type: 'number', description: 'Both engines, a 2D sequence on a 3D phantom (brainweb-3d): the slice position in mm from the phantom centre along the slice normal (z axial, y coronal, x sagittal); default the middle of the brain. A 3D sequence ignores it. Not for phantom voxel.' },
      orientation: { type: 'string', enum: [...SLICE_ORIENTATION_IDS], description: 'Slice orientation for a 2D sequence on a 3D phantom; default axial. A 3D sequence ignores it. Not for phantom voxel.' },
      slices: { type: 'integer', description: 'Number of slices for a 2D sequence on a 3D phantom, 1-64, centred on slice; default 1. Each is simulated on its own, so time grows with the count. A 3D sequence ignores it.' },
      spacing: { type: 'number', description: 'Distance in mm between slice centres when slices > 1; default the phantom voxel size (2 mm on brainweb-3d: contiguous).' },
      fov: { type: 'number', description: 'Side in mm of the in-plane region that is simulated, for a 2D sequence on a 3D phantom: along u (axial x, coronal x, sagittal y), and along v too unless fov_v is given; default the whole phantom, and a larger value is clamped to it. A 3D sequence ignores it. Not for phantom voxel.' },
      fov_v: { type: 'number', description: 'Side in mm of that region along v (axial y, coronal z, sagittal z), for a rectangle; needs fov.' },
      offset: { type: 'array', items: { type: 'number' }, description: 'Centre of that region, [u, v] mm from the phantom centre; default [0, 0]. A region that would leave the phantom is moved back inside.' },
      cause: { type: 'string', required: true, description: 'One short line saying why, e.g. "check GM/WM contrast at flip 30".' },
    },
    output: text,
    async execute(args, exec) {
      const session = sessionOf(exec, 'sim_run')
      let slice
      try {
        if (args.fov_v !== undefined && args.fov === undefined) throw new Error('fov_v needs fov (the side along u)')
        slice = parseSliceSettings({ ...args, fov: args.fov === undefined || args.fov_v === undefined ? args.fov : [args.fov, args.fov_v] })
      } catch (error) {
        throw new ToolArgsError([(error as Error).message])
      }
      const settings = { ...(args.noise === undefined ? {} : { noise: args.noise }), ...(args.resolution === undefined ? {} : { resolution: args.resolution }), ...slice }
      let job
      try {
        job = await sim.run(session, {
          ...(args.rev === undefined ? {} : { rev: args.rev }),
          ...(args.phantom === undefined ? {} : { phantom: args.phantom }),
          ...(args.engine === undefined ? {} : { engine: args.engine }),
          ...(args.params === undefined ? {} : { params: args.params }),
          ...(args.params_yaml === undefined ? {} : { inlineParams: { name: args.params_name ?? 'inline', yaml: args.params_yaml } }),
          settings, author: 'model', cause: args.cause,
        }, exec.signal)
      } catch (error) {
        if (error instanceof SimRequestError) throw new SimulationStateError(`${error.message}.`)
        throw error
      }
      const outcome = await job.done
      if (!outcome.ok) {
        const { error } = outcome.failure
        throw new SimulationFailedError(`Simulation failed (${error.kind}): ${error.message}`)
      }
      return await summaryOf(ctx, sim, session, outcome.run)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'sim_summary',
    description: `Summarize a recorded simulation (no new run): the parameter set it used, per-tissue signal and contrast ratios of an imaging run, or the Z-spectrum minimum and APT/NOE/MT points of a bmc run, and the change from the previous run on the same phantom. Without arguments, the latest run. ${CITE}`,
    parameters: {
      rev: REV,
      phantom: { type: 'string', description: 'Phantom ID; default any.' },
      params: { type: 'string', description: 'Parameter-set ID; default any.' },
    },
    output: text,
    async execute(args, exec) {
      const session = sessionOf(exec, 'sim_summary')
      const runs = sim.state(session).runs
      const run = runs.findLast(r => (args.rev === undefined || r.rev === args.rev) && (args.phantom === undefined || r.phantom === args.phantom) && (args.params === undefined || r.params?.set === args.params))
      if (run === undefined) {
        throw new SimulationStateError(runs.length === 0 ? 'No simulation has run in this session yet. Call sim_run.' : 'No recorded simulation matches; call sim_run for that revision, phantom and parameter set.')
      }
      const failure = sim.state(session).lastFailure
      const note = failure !== null && failure.afterRuns === runs.length ? `\nThe latest simulation attempt (r${failure.rev}, ${failure.phantom}) failed: ${failure.error.message}` : ''
      return await summaryOf(ctx, sim, session, run) + note
    },
  }))

  ctx.on('agent/pre-step', async ({ agent }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const messages: UserMessage[] = []
    for (const message of decision.messages) {
      messages.push(message)
      if (message.source.kind !== 'user') continue
      const content = message.content.map(block => (block.type === 'text' ? block.text : '')).join('\n')
      const seen = new Set<string>()
      const tokens = findSimReferences(content).filter(t => !seen.has(t.raw) && seen.add(t.raw)).slice(0, 8)
      if (tokens.length === 0) continue
      const runs = sim.state(agent.session).runs
      const parts = await Promise.all(tokens.map(async (token) => {
        const run = findRun(runs, token)
        return { raw: token.raw, run, text: run === undefined ? `${token.raw} — unresolved: no recorded simulation of r${token.rev} on ${token.phantom}${token.engine ? ` with ${token.engine}` : ''}.` : `${token.raw} —\n${await summaryOf(ctx, sim, agent.session, run)}` }
      }))
      messages.push(createUserMessage({
        source: {
          kind: 'pulseos-sim-reference', form: 'notice', version: 1, references: parts.map(p => ({ raw: p.raw, resolved: p.run !== undefined })),
          summary: boundContextSummary(`Simulation references: ${parts.map(p => p.raw).join(', ')}`),
        },
        content: [{ type: 'text', text: ['<simulation-references>', 'The user\'s message refers to these simulation results; each [[sim:...]] token means the run described here.', ...parts.map(p => p.text), '</simulation-references>'].join('\n\n') }],
      }))
    }
    return { ...decision, messages }
  }, { prepend: true })

}
