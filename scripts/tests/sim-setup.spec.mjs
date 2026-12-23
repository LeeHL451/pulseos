/** `sim-setup.mjs`: engines that run in Docker need nothing, the library is fetched, failures exit 1. */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../sim-setup.mjs', import.meta.url))
const COMMIT = 'd'.repeat(40)
const YAML = 'water_pool: {f: 1, t1: 1, t2: 0.1}\n'

let server
let baseUrl
beforeAll(async () => {
  server = createServer((req, res) => { res.end(req.url.endsWith('/a.yaml') ? YAML : 'x') })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})
afterAll(() => new Promise(resolve => server.close(resolve)))

/** A temp root with a library of one upstream entry, and a PATH directory with a `docker` that succeeds. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sim-setup-'))
  const libraryDir = join(root, 'library')
  mkdirSync(join(libraryDir, 'entries'), { recursive: true })
  writeFileSync(join(libraryDir, 'entries', 'up--a.meta.json'), JSON.stringify({
    id: 'up--a', title: 'a', references: [], appliesTo: { tissues: [] },
    source: { kind: 'upstream', repo: 'kherz/pulseq-cest-library', commit: COMMIT, path: 'sim-library/a.yaml', sha256: createHash('sha256').update(YAML).digest('hex') },
  }))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\nexit 0\n`)
  chmodSync(join(bin, 'docker'), 0o755)
  return { root, libraryDir, bin, dataDir: join(root, 'data') }
}

async function run({ libraryDir, bin, dataDir }, args) {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [script, '--library-dir', libraryDir, '--data-dir', dataDir, ...args], { env: { ...process.env, PATH: bin } })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr }
  }
}

describe('sim-setup', () => {
  it('has nothing to set up for engines that run in Docker, then fetches the library', async () => {
    const f = fixture()
    const result = await run(f, ['--engine', 'bmc', '--engine', 'mrzero', '--base-url', baseUrl])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('[bmc] runs with docker (image pulseos/bmc-mcp:dev): nothing to set up here')
    expect(result.stdout).toContain('[mrzero] runs with docker')
    expect(result.stdout).toContain('[library] Fetching the parameter library')
    expect(result.stdout).toContain('1 downloaded')
    expect(readFileSync(join(f.dataDir, 'sim-library', 'up--a.yaml'), 'utf8')).toBe(YAML)
    expect(existsSync(join(f.dataDir, 'logs', 'sim-setup-library.log'))).toBe(true)
  })

  it('says the library is already there the second time', async () => {
    const f = fixture()
    await run(f, ['--engine', 'bmc', '--base-url', baseUrl])
    const again = await run(f, ['--engine', 'bmc', '--base-url', baseUrl])
    expect(again.code).toBe(0)
    expect(again.stdout).toContain('1 already present')
  })

  it('exits 1 and names the failure when the library cannot be fetched', async () => {
    const f = fixture()
    const result = await run(f, ['--engine', 'bmc', '--base-url', 'http://127.0.0.1:1'])
    expect(result.code).toBe(1)
    expect(result.stderr).toMatch(/\[library\] Fetching the parameter library failed \(exit code 1\)[\s\S]*FAILED up--a/)
  })
})
