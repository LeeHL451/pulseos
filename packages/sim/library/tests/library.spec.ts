/** Loading, listing and resolving parameter sets, against throwaway library directories. */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ParamSetError, listSets, loadLibrary, resolveParams, type ParamSetFile } from '../src/index.ts'
import { makeLibrary, pulseosMeta, upstreamMeta, yamlText } from './fixture.ts'

const tissueSet: ParamSetFile = {
  id: 'two-tissue', title: 'Two tissue', description: 'gm and wm, rest water', phantoms: ['brainweb-axial'],
  tissues: { gm: 'gm-entry', wm: 'wm-entry', '*': 'water' },
}
const baseEntries = [
  { meta: pulseosMeta('gm-entry'), yaml: yamlText(1.5) },
  { meta: pulseosMeta('wm-entry'), yaml: yamlText(0.8) },
  { meta: pulseosMeta('water'), yaml: yamlText(3) },
]

async function load(entries = baseEntries, sets = [tissueSet]) {
  const fixture = makeLibrary(entries, sets)
  return { fixture, library: await loadLibrary(fixture) }
}

describe('resolveParams', () => {
  it('expands * for the tissues asked and returns only those', async () => {
    const { library } = await load()
    const params = resolveParams(library, 'two-tissue', ['gm', 'csf'])
    expect(params.set).toBe('two-tissue')
    expect(Object.keys(params.tissues).toSorted()).toEqual(['csf', 'gm'])
    expect(params.tissues.gm).toEqual({ id: 'gm-entry', yaml: yamlText(1.5) })
    expect(params.tissues.csf).toEqual({ id: 'water', yaml: yamlText(3) })
    expect(params.hash).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  it('returns "*" alone for a * set when no tissues are asked, else the named tissues', async () => {
    const { library } = await load()
    expect(Object.keys(resolveParams(library, 'water', []).tissues)).toEqual(['*'])
    expect(Object.keys(resolveParams(library, 'two-tissue', []).tissues)).toEqual(['*'])
    const named = await load(baseEntries, [{ ...tissueSet, tissues: { gm: 'gm-entry', wm: 'wm-entry' } }])
    expect(Object.keys(resolveParams(named.library, 'two-tissue', []).tissues).toSorted()).toEqual(['gm', 'wm'])
  })

  it('treats every entry as a set of its own, for any phantom', async () => {
    const { library } = await load()
    expect(resolveParams(library, 'gm-entry', ['anything']).tissues.anything?.id).toBe('gm-entry')
  })
})

describe('hash', () => {
  it('is stable across loads and tissue order', async () => {
    const { library } = await load()
    const a = resolveParams(library, 'two-tissue', ['gm', 'wm'])
    const b = resolveParams(library, 'two-tissue', ['wm', 'gm'])
    expect(a.hash).toBe(b.hash)
    expect(resolveParams((await load()).library, 'two-tissue', ['gm', 'wm']).hash).toBe(a.hash)
  })

  it('changes with the YAML content', async () => {
    const before = resolveParams((await load()).library, 'two-tissue', ['gm']).hash
    const changed = baseEntries.map(e => (e.meta.id === 'gm-entry' ? { ...e, yaml: yamlText(1.6) } : e))
    expect(resolveParams((await load(changed)).library, 'two-tissue', ['gm']).hash).not.toBe(before)
  })

  it('does not change with titles, IDs or set names', async () => {
    const before = resolveParams((await load()).library, 'two-tissue', ['gm']).hash
    const renamed = [
      { meta: pulseosMeta('other-id', { title: 'Another title' }), yaml: yamlText(1.5) },
      { meta: pulseosMeta('wm-entry'), yaml: yamlText(0.8) },
      { meta: pulseosMeta('water'), yaml: yamlText(3) },
    ]
    const set = { ...tissueSet, id: 'renamed-set', title: 'Other', tissues: { ...tissueSet.tissues, gm: 'other-id' } }
    expect(resolveParams((await load(renamed, [set])).library, 'renamed-set', ['gm']).hash).toBe(before)
  })

  it('depends on which tissue gets which YAML', async () => {
    const { library } = await load()
    const swapped = makeLibrary(baseEntries, [{ ...tissueSet, tissues: { gm: 'wm-entry', wm: 'gm-entry', '*': 'water' } }])
    const other = await loadLibrary(swapped)
    expect(resolveParams(other, 'two-tissue', ['gm', 'wm']).hash).not.toBe(resolveParams(library, 'two-tissue', ['gm', 'wm']).hash)
  })
})

describe('ParamSetError', () => {
  it('names an unknown set and lists a few IDs', async () => {
    const extra = ['e1', 'e2'].map(id => ({ meta: pulseosMeta(id), yaml: yamlText(1) }))
    const { library } = await load([...baseEntries, ...extra])
    const error = catchError(() => resolveParams(library, 'nope', ['gm']))
    expect(error.kind).toBe('unknown-set')
    expect(error.message).toContain('"nope"')
    expect(error.message).toContain('gm-entry')
    expect(error.message).toContain('and 1 more')
  })

  it('names the tissue a set does not cover', async () => {
    const { library } = await load([{ meta: pulseosMeta('a'), yaml: yamlText(1) }], [{ ...tissueSet, tissues: { gm: 'a' } }])
    const error = catchError(() => resolveParams(library, 'two-tissue', ['gm', 'fat']))
    expect(error.kind).toBe('tissue-not-covered')
    expect(error.message).toContain('"two-tissue"')
    expect(error.message).toContain('"fat"')
  })

  it('names an unsynced entry and the sync command', async () => {
    const yaml = yamlText(1.2)
    const { library } = await load([{ meta: upstreamMeta('up', yaml), yaml }], [])
    const error = catchError(() => resolveParams(library, 'up', []))
    expect(error.kind).toBe('not-synced')
    expect(error.message).toContain('"up"')
    expect(error.message).toContain('pnpm run sim-library:sync')
  })
})

describe('upstream entries before and after sync', () => {
  const yaml = yamlText(1.2)
  const entries = [{ meta: upstreamMeta('up', yaml), yaml }, ...baseEntries]

  it('are listed as unavailable until their YAML is present', async () => {
    const fixture = makeLibrary(entries, [{ ...tissueSet, tissues: { gm: 'up', '*': 'water' } }])
    const before = listSets(await loadLibrary(fixture)).find(s => s.id === 'two-tissue')
    expect(before?.available).toBe(false)
    fixture.syncUpstream('up', yaml)
    const library = await loadLibrary(fixture)
    expect(listSets(library).find(s => s.id === 'two-tissue')?.available).toBe(true)
    expect(resolveParams(library, 'up', []).tissues['*']?.yaml).toBe(yaml)
  })

  it('mark a synced file that does not match the pinned hash as stale, for that entry only', async () => {
    const fixture = makeLibrary(entries)
    fixture.syncUpstream('up', yamlText(9))
    const library = await loadLibrary(fixture)
    expect(library.entries.get('up')).toMatchObject({ yaml: null, stale: true })
    expect(listSets(library).find(s => s.id === 'up')?.available).toBe(false)
    expect(() => resolveParams(library, 'up', [])).toThrow(/"up".*is stale.*sim-library:sync/)
    expect(resolveParams(library, 'water', []).tissues['*']?.id).toBe('water')
  })
})

describe('listSets', () => {
  it('filters by phantom, puts explicit sets first and summarises sources and references', async () => {
    const yaml = yamlText(1.2)
    const { library } = await load([...baseEntries, { meta: upstreamMeta('up', yaml), yaml }])
    const all = listSets(library)
    expect(all[0]).toMatchObject({ id: 'two-tissue', implicit: false, sources: ['pulseos'], phantoms: ['brainweb-axial'] })
    expect(all.slice(1).every(s => s.implicit)).toBe(true)
    expect(all.find(s => s.id === 'up')).toMatchObject({ available: false, sources: ['upstream'], references: [{ citation: 'A paper', doi: '10.1/x' }] })
    expect(listSets(library, 'brainweb-axial').map(s => s.id)).toContain('two-tissue')
    expect(listSets(library, 'tubes').map(s => s.id)).not.toContain('two-tissue')
    expect(listSets(library, 'tubes').map(s => s.id)).toContain('up')
  })
})

describe('exchangePools', () => {
  it('is summed over the distinct entries of a set, and is the entry value for its implicit set', async () => {
    const entries = [
      { meta: pulseosMeta('gm-entry', { exchangePools: 2 }), yaml: yamlText(1.5) },
      { meta: pulseosMeta('wm-entry', { exchangePools: 3 }), yaml: yamlText(0.8) },
      { meta: pulseosMeta('water'), yaml: yamlText(3) },
    ]
    const { library } = await load(entries, [tissueSet, { ...tissueSet, id: 'repeats', tissues: { gm: 'gm-entry', wm: 'gm-entry', '*': 'water' } }])
    const pools = Object.fromEntries(listSets(library).map(s => [s.id, s.exchangePools]))
    expect(pools).toMatchObject({ 'two-tissue': 5, repeats: 2, 'gm-entry': 2, 'wm-entry': 3, water: 0 })
  })

  it.each([[undefined, 'must be a non-negative integer'], [-1, 'must be a non-negative integer'], [1.5, 'must be a non-negative integer'], ['2', 'must be a non-negative integer']])(
    'rejects %j in a sidecar', async (value, message) => {
      const fixture = makeLibrary(baseEntries, [tissueSet])
      const file = join(fixture.libraryDir, 'entries', 'water.meta.json')
      writeFileSync(file, JSON.stringify({ ...pulseosMeta('water'), exchangePools: value }))
      await expect(loadLibrary(fixture)).rejects.toThrow(`${file}: exchangePools ${message}`)
    })
})

describe('loadLibrary validation', () => {
  it('names file and field for a bad sidecar', async () => {
    const fixture = makeLibrary(baseEntries, [tissueSet])
    const file = join(fixture.libraryDir, 'entries', 'water.meta.json')
    writeFileSync(file, JSON.stringify({ ...pulseosMeta('water'), source: { kind: 'upstream', repo: 'x/y' } }))
    await expect(loadLibrary(fixture)).rejects.toThrow(`${file}: source.repo must be "kherz/pulseq-cest-library"`)
    writeFileSync(file, JSON.stringify({ ...pulseosMeta('water'), id: 'other' }))
    await expect(loadLibrary(fixture)).rejects.toThrow(`${file}: id "other" must equal the file name "water"`)
    writeFileSync(file, JSON.stringify({ ...pulseosMeta('water'), extra: 1 }))
    await expect(loadLibrary(fixture)).rejects.toThrow(`${file}: meta.extra is not a known field`)
  })

  it('rejects a set naming a missing entry and a pulseos entry without YAML', async () => {
    const missing = makeLibrary(baseEntries, [{ ...tissueSet, tissues: { gm: 'ghost' } }])
    await expect(loadLibrary(missing)).rejects.toThrow('two-tissue.json: tissues["gm"] names unknown entry "ghost"')
    const noYaml = makeLibrary(baseEntries)
    writeFileSync(join(noYaml.libraryDir, 'entries', 'extra.meta.json'), JSON.stringify(pulseosMeta('extra')))
    await expect(loadLibrary(noYaml)).rejects.toThrow('extra.yaml does not exist')
  })

  it('rejects a set whose ID collides with an entry', async () => {
    const clash = makeLibrary(baseEntries, [{ ...tissueSet, id: 'water' }])
    await expect(loadLibrary(clash)).rejects.toThrow('already the ID of an entry')
  })
})

function catchError(run: () => unknown): ParamSetError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(ParamSetError)
    return error as ParamSetError
  }
  throw new Error('expected a ParamSetError')
}
