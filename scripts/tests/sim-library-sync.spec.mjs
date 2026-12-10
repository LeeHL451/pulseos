/** `sim-library-sync.mjs` against a local HTTP server standing in for raw.githubusercontent.com. */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../sim-library-sync.mjs', import.meta.url))
const COMMIT = 'c'.repeat(40)
const REPO = 'kherz/pulseq-cest-library'
const files = {
  'sim-library/a.yaml': 'water_pool: {f: 1, t1: 1, t2: 0.1}\n',
  'sim-library/dir/b.yaml': 'water_pool: {f: 1, t1: 2, t2: 0.2}\n',
}
const sha256 = text => createHash('sha256').update(text).digest('hex')

let server
let requests
let baseUrl
beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(req.url)
    const body = files[req.url.replace(`/${REPO}/${COMMIT}/`, '')]
    res.statusCode = body === undefined ? 404 : 200
    res.end(body ?? 'not found')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})
afterAll(() => new Promise(resolve => server.close(resolve)))

/** A library directory with one pulseos sidecar and an upstream sidecar per file; `pins` overrides hashes. */
function makeLibrary(pins = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sim-library-sync-'))
  const libraryDir = join(root, 'library')
  mkdirSync(join(libraryDir, 'entries'), { recursive: true })
  const meta = (id, source) => writeFileSync(join(libraryDir, 'entries', `${id}.meta.json`), JSON.stringify({ id, title: id, source, references: [], appliesTo: { tissues: [] } }))
  meta('own', { kind: 'pulseos' })
  for (const [path, text] of Object.entries(files)) {
    meta(path.replace(/^sim-library\//, '').replace(/\.yaml$/, '').replaceAll('/', '--'), { kind: 'upstream', repo: REPO, commit: COMMIT, path, sha256: pins[path] ?? sha256(text) })
  }
  return { libraryDir, dataDir: join(root, 'data') }
}

async function sync({ libraryDir, dataDir }) {
  requests = []
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [script, '--library-dir', libraryDir, '--data-dir', dataDir, '--base-url', baseUrl])
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr }
  }
}

describe('sim-library-sync', () => {
  it('downloads every upstream entry to <data-dir>/sim-library/<id>.yaml and skips pulseos ones', async () => {
    const dirs = makeLibrary()
    const result = await sync(dirs)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('2 upstream entries, 2 downloaded, 0 already present, 0 failed')
    const out = join(dirs.dataDir, 'sim-library')
    expect(readdirSync(out).toSorted()).toEqual(['a.yaml', 'dir--b.yaml'])
    expect(readFileSync(join(out, 'dir--b.yaml'), 'utf8')).toBe(files['sim-library/dir/b.yaml'])
    expect(requests.toSorted()).toEqual([`/${REPO}/${COMMIT}/sim-library/a.yaml`, `/${REPO}/${COMMIT}/sim-library/dir/b.yaml`])
  })

  it('is idempotent: a second run downloads nothing, and a damaged file is fetched again', async () => {
    const dirs = makeLibrary()
    await sync(dirs)
    const again = await sync(dirs)
    expect(again.code).toBe(0)
    expect(again.stdout).toContain('0 downloaded, 2 already present')
    expect(requests).toEqual([])
    const damaged = join(dirs.dataDir, 'sim-library', 'a.yaml')
    writeFileSync(damaged, 'tampered')
    const repaired = await sync(dirs)
    expect(repaired.stdout).toContain('1 downloaded, 1 already present')
    expect(readFileSync(damaged, 'utf8')).toBe(files['sim-library/a.yaml'])
  })

  it('fails naming each file whose hash does not match, writes nothing for it and still fetches the rest', async () => {
    const dirs = makeLibrary({ 'sim-library/a.yaml': sha256('something else') })
    const result = await sync(dirs)
    expect(result.code).toBe(1)
    expect(result.stderr).toMatch(/FAILED a: .*sim-library\/a\.yaml: sha256 .* does not match the pinned/)
    expect(result.stdout).toContain('1 downloaded')
    expect(result.stdout).toContain('1 failed')
    const out = join(dirs.dataDir, 'sim-library')
    expect(existsSync(join(out, 'a.yaml'))).toBe(false)
    expect(readdirSync(out)).toEqual(['dir--b.yaml'])
  })

  it('fails naming a file the server does not have', async () => {
    const dirs = makeLibrary()
    const extra = join(dirs.libraryDir, 'entries', 'gone.meta.json')
    writeFileSync(extra, JSON.stringify({ id: 'gone', source: { kind: 'upstream', repo: REPO, commit: COMMIT, path: 'sim-library/gone.yaml', sha256: sha256('x') } }))
    const result = await sync(dirs)
    expect(result.code).toBe(1)
    expect(result.stderr).toMatch(/FAILED gone: .*gone\.yaml: HTTP 404/)
  })
})
