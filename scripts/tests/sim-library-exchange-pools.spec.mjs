/** The `exchangePools` of every committed sidecar equals the count from its YAML, wherever the YAML is present. */
import { join } from 'node:path'
import yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { repoRoot } from '../paths.mjs'
import { UNPARSABLE_UPSTREAM, countExchangePools, readEntryYaml, syncExchangePools } from '../sim-library-exchange-pools.mjs'

const libraryDir = join(repoRoot, 'profiles/sim-library')
const dataDir = join(repoRoot, '.pulseos-data')

describe('countExchangePools', () => {
  it.each([
    ['water_pool: {f: 1, t1: 1, t2: 0.1}\nb0: 3\n', 0],
    ['water_pool: {f: 1}\nmt_pool: {f: 0.1, k: 20}\n', 1],
    ['water_pool: {f: 1}\nmt_pool: {}\n', 0],
    ['water_pool: {f: 1}\ncest_pool:\n  amide: {f: 0.001}\n  noe: {f: 0.002}\n', 2],
    ['water_pool: {f: 1}\nmt_pool: {f: 0.1}\ncest_pool: {a: {f: 1}, b: {f: 1}, c: {f: 1}}\n', 4],
  ])('counts %j as %i', (text, count) => {
    expect(countExchangePools(text)).toBe(count)
  })
})

describe('committed sidecars', () => {
  it('agree with the YAML of every entry that is present', async () => {
    const { changed, missing } = await syncExchangePools({ libraryDir, dataDir, write: false })
    expect(changed).toEqual([])
    expect(missing).toEqual([])
  })

  it('name only upstream files that still do not parse', async () => {
    for (const id of Object.keys(UNPARSABLE_UPSTREAM)) {
      const text = await readEntryYaml(libraryDir, dataDir, { id, source: { kind: 'upstream' } })
      if (text !== null) expect(() => yaml.load(text), id).toThrow()
    }
  })
})
