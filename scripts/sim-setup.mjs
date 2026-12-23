#!/usr/bin/env node
/**
 * Set the simulation engines up ahead of the first Simulate: the same steps the service runs on
 * first use (`packages/sim/service/src/provision.ts`). For each engine it probes the host and picks
 * the launcher as the service does; an engine that would run in Docker needs nothing, a local one
 * gets its uv environment synced and its phantoms prepared. Then it fetches the parameter library.
 * Output streams to stdout (and to `<data-dir>/logs/sim-setup-<engine>.log`); exit code 1 when any
 * step failed.
 *
 * Usage: node scripts/sim-setup.mjs [--engine <id>]... [--local] [--data-dir <dir>] [--uv <path>]
 *        [--library-dir <dir>] [--base-url <url>]
 *   --engine   mrzero and bmc by default; repeatable.
 *   --local    set the engines up for the local launcher even where Docker would be used.
 */
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { engineSetupSteps, librarySyncStep, runSetup } from '../packages/sim/service/src/provision.ts'
import { probeHost, resolveEngine, selectLauncher } from '../packages/sim/service/src/launch.ts'
import { repoRoot } from './paths.mjs'

const { values } = parseArgs({
  options: {
    engine: { type: 'string', multiple: true },
    local: { type: 'boolean', default: false },
    'data-dir': { type: 'string', default: join(repoRoot, '.pulseos-data') },
    uv: { type: 'string', default: 'uv' },
    'library-dir': { type: 'string', default: join(repoRoot, 'profiles', 'sim-library') },
    'base-url': { type: 'string' },
  },
})
const dataDir = resolve(values['data-dir'])
const controller = new AbortController()
process.once('SIGINT', () => { controller.abort(new Error('interrupted')) })

/** Run steps, printing each step's title and every output line. */
async function setUp(label, steps, logName) {
  let shown
  await runSetup(steps, {
    signal: controller.signal,
    logFile: join(dataDir, 'logs', `sim-setup-${logName}.log`),
    onProgress: ({ step, log }) => {
      if (step !== shown) { shown = step; console.log(`[${label}] ${step}`) }
      if (log.length > 0) console.log(`  ${log.at(-1)}`)
    },
  })
  if (shown === undefined) console.log(`[${label}] already set up`)
}

let failed = false
for (const id of values.engine ?? ['mrzero', 'bmc']) {
  try {
    const engine = resolveEngine(id, values.local ? { launcher: 'local' } : {})
    const concrete = selectLauncher(engine, await probeHost(engine))
    if (concrete.launcher !== 'local') {
      console.log(`[${id}] runs with ${concrete.launcher}${concrete.launcher === 'docker' ? ` (image ${engine.image})` : ''}: nothing to set up here (--local sets up the local environment anyway)`)
      continue
    }
    await setUp(id, engineSetupSteps(concrete, { uv: values.uv }), id)
  } catch (error) {
    failed = true
    console.error(`[${id}] ${error.message}`)
  }
}
try {
  await setUp('library', [librarySyncStep({ dataDir, libraryDir: resolve(values['library-dir']), ...(values['base-url'] === undefined ? {} : { baseUrl: values['base-url'] }) })], 'library')
} catch (error) {
  failed = true
  console.error(`[library] ${error.message}`)
}
if (failed) process.exitCode = 1
