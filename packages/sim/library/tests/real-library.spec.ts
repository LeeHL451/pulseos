/** The library committed in profiles/sim-library, and the rule that keeps upstream YAML out of git. */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BUNDLED_LIBRARY_DIRECTORY, listSets, loadLibrary, resolveParams } from '../src/index.ts'
import { makeLibrary } from './fixture.ts'

const entriesDir = join(BUNDLED_LIBRARY_DIRECTORY, 'entries')
const noData = makeLibrary([]).dataDir

/** Water-pool numbers of a single-pool YAML, read without a YAML parser. */
function waterPool(yaml: string) {
  const [, f, t1, t2] = /water_pool:\s*\{\s*f:\s*([\d.]+),\s*t1:\s*([\d.]+),\s*t2:\s*([\d.]+)\s*\}/.exec(yaml)!
  return { f: Number(f), t1: Number(t1), t2: Number(t2) }
}

describe('license rule: no upstream YAML in the repository', () => {
  const files = readdirSync(entriesDir)

  it('every committed entry YAML has a sidecar whose source is pulseos', () => {
    const yamls = files.filter(name => name.endsWith('.yaml'))
    expect(yamls.length).toBeGreaterThan(0)
    for (const name of yamls) {
      const sidecar = `${name.slice(0, -'.yaml'.length)}.meta.json`
      expect(files, `${name} has no sidecar ${sidecar}`).toContain(sidecar)
      const meta = JSON.parse(readFileSync(join(entriesDir, sidecar), 'utf8')) as { source?: { kind?: string } }
      expect(meta.source?.kind, `${name} belongs to a sidecar whose source is not pulseos`).toBe('pulseos')
    }
  })

  it('every pulseos sidecar has its YAML and every set names existing entries', async () => {
    const library = await loadLibrary({ libraryDir: BUNDLED_LIBRARY_DIRECTORY, dataDir: noData })
    for (const entry of library.entries.values()) {
      if (entry.meta.source.kind === 'pulseos') expect(entry.yaml, entry.meta.id).not.toBeNull()
    }
    for (const set of library.sets.values()) {
      for (const id of Object.values(set.tissues)) expect(library.entries.has(id), `${set.id} names ${id}`).toBe(true)
    }
  })
})

describe('profiles/sim-library', () => {
  it('loads, and every upstream entry is unsynced when the data directory is empty', async () => {
    const library = await loadLibrary({ libraryDir: BUNDLED_LIBRARY_DIRECTORY, dataDir: noData })
    for (const entry of library.entries.values()) {
      expect(entry.yaml === null).toBe(entry.meta.source.kind === 'upstream')
    }
  })

  it('offers brainweb-3t for brainweb-axial and tubes-3t for tubes, ahead of single entries', async () => {
    const library = await loadLibrary({ libraryDir: BUNDLED_LIBRARY_DIRECTORY, dataDir: noData })
    expect(listSets(library, 'brainweb-axial')[0]).toMatchObject({ id: 'brainweb-3t', available: true, implicit: false })
    expect(listSets(library, 'tubes')[0]).toMatchObject({ id: 'tubes-3t', available: true })
    expect(listSets(library, 'tubes').map(s => s.id)).not.toContain('brainweb-3t')
  })

  it('keeps the numbers MRzero hard-coded for BrainWeb at 3 T', async () => {
    const library = await loadLibrary({ libraryDir: BUNDLED_LIBRARY_DIRECTORY, dataDir: noData })
    const params = resolveParams(library, 'brainweb-3t', ['gm', 'wm', 'csf', 'vessels', 'fat'])
    const pool = (tissue: string) => waterPool(params.tissues[tissue]!.yaml)
    expect(pool('gm')).toEqual({ f: 0.8, t1: 1.56, t2: 0.083 })
    expect(pool('wm')).toEqual({ f: 0.7, t1: 0.83, t2: 0.075 })
    expect(pool('csf')).toEqual({ f: 1, t1: 4.16, t2: 1.65 })
    expect(pool('vessels')).toEqual({ f: 1, t1: 4.16, t2: 1.65 })
    expect(pool('fat')).toEqual({ f: 1, t1: 0.37, t2: 0.125 })
  })

  it('keeps the numbers of the six tubes', async () => {
    const library = await loadLibrary({ libraryDir: BUNDLED_LIBRARY_DIRECTORY, dataDir: noData })
    const names = ['fat-like', 'wm-like', 'gm-like', 'long-T2', 'short-T2', 'csf-like']
    const params = resolveParams(library, 'tubes-3t', names)
    expect(names.map(name => waterPool(params.tissues[name]!.yaml))).toEqual([
      { f: 1, t1: 0.37, t2: 0.125 }, { f: 0.7, t1: 0.83, t2: 0.075 }, { f: 0.8, t1: 1.56, t2: 0.083 },
      { f: 0.9, t1: 1.2, t2: 0.3 }, { f: 0.9, t1: 1, t2: 0.03 }, { f: 1, t1: 4.16, t2: 1.65 },
    ])
  })
})
