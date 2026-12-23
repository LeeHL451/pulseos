/**
 * An upstream parameter-set entry that is not downloaded yet is fetched by the run that needs it
 * (a local HTTP server stands in for the upstream host), and a failed fetch still tells the user
 * what to do.
 */
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { syncedYamlPath } from '@pulseos/sim-library'
import { startSim, type Harness } from './harness.ts'

const ID = 'Test_3T--WM_3T_fake'
const COMMIT = 'a'.repeat(40)
const PATH = 'sim-library/Test/WM_3T_fake.yaml'
const YAML = 'water_pool: {f: 1, t1: 1.2, t2: 0.08}\n'

let scratch: string
let libraryDir: string
let server: Server
let requests: string[]
let status: number
let harness: Harness | undefined

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'pulseos-library-'))
  libraryDir = join(scratch, 'library')
  await mkdir(join(libraryDir, 'entries'), { recursive: true })
  await mkdir(join(libraryDir, 'sets'))
  await writeFile(join(libraryDir, 'entries', `${ID}.meta.json`), JSON.stringify({
    id: ID, title: 'Fake upstream entry',
    source: { kind: 'upstream', repo: 'kherz/pulseq-cest-library', commit: COMMIT, path: PATH, sha256: createHash('sha256').update(YAML).digest('hex') },
    references: [], appliesTo: { tissues: ['wm'] }, exchangePools: 0,
  }))
  requests = []
  status = 200
  server = createServer((request, response) => {
    requests.push(request.url ?? '')
    response.statusCode = status
    response.end(status === 200 ? YAML : 'no')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
})
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
  await new Promise(resolve => server.close(resolve))
  await rm(scratch, { recursive: true, force: true })
})

async function start(baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`): Promise<Harness> {
  harness = await startSim({
    defaultEngine: 'fake', libraryDir, libraryBaseUrl: baseUrl, defaultParams: { tubes: ID },
    engines: { fake: { launcher: 'fake', fakeDelayMs: 0 } },
  })
  return harness
}

describe('library on demand', () => {
  it('fetches the entry a run needs, then runs, and fetches nothing the second time', async () => {
    const h = await start()
    const progress: (string | null | undefined)[] = []
    h.sim.onChange(() => { progress.push(h.sim.jobsOf(h.session)[0]?.progress?.message) })
    const outcome = await h.run()
    if (!outcome.ok) throw new Error(outcome.failure.error.message)
    expect(outcome.run.params).toMatchObject({ set: ID })
    expect(requests).toEqual([`/kherz/pulseq-cest-library/${COMMIT}/${PATH}`])
    expect(await readFile(syncedYamlPath(h.dataDir, ID), 'utf8')).toBe(YAML)
    expect(progress).toContain('Fetching the parameter library')
    expect((await h.run({ phantom: 'tubes', settings: { noise: 0 } as never })).ok).toBe(true)
    expect(requests).toHaveLength(1)
  })

  it('shares one fetch between jobs that need it at once', async () => {
    const h = await start()
    const jobs = await Promise.all([h.start(), h.start({ params: ID, phantom: 'brainweb-axial' })])
    const outcomes = await Promise.all(jobs.map(j => j.done))
    expect(outcomes.map(o => o.ok)).toEqual([true, true])
    expect(requests).toHaveLength(1)
  })

  it('does not fetch for inline parameters', async () => {
    const h = await start()
    const outcome = await h.run({ inlineParams: { name: 'mine', yaml: YAML } })
    expect(outcome.ok).toBe(true)
    expect(requests).toEqual([])
  })

  it('keeps telling the user to sync when the fetch fails, and adds why', async () => {
    status = 404
    const h = await start()
    const outcome = await h.run()
    if (outcome.ok) throw new Error('expected a failure')
    expect(outcome.failure.error.kind).toBe('input')
    expect(outcome.failure.error.message).toMatch(/has not been downloaded yet\. Run `pnpm run sim-library:sync` to fetch it\. The automatic download failed/s)
    status = 200
    expect((await h.run()).ok).toBe(true)
  })

  it('does the same when the host cannot be reached', async () => {
    const h = await start('http://127.0.0.1:1')
    const outcome = await h.run()
    if (outcome.ok) throw new Error('expected a failure')
    expect(outcome.failure.error.message).toMatch(/pnpm run sim-library:sync.*The automatic download failed/s)
  })
})
