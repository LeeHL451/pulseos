/** Builds throwaway library directories for tests. */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syncedYamlPath, type EntryMeta, type ParamSetFile } from '../src/index.ts'

const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex')

export const yamlText = (t1: number) => `water_pool: {f: 1.0, t1: ${t1}, t2: 0.1}\nb0: 3\n`

export function pulseosMeta(id: string, overrides: Partial<EntryMeta> = {}): EntryMeta {
  return { id, title: `Entry ${id}`, source: { kind: 'pulseos' }, references: [], appliesTo: { tissues: [id] }, exchangePools: 0, ...overrides }
}

export function upstreamMeta(id: string, yaml: string, overrides: Partial<EntryMeta> = {}): EntryMeta {
  return {
    id, title: `Upstream ${id}`, references: [{ citation: 'A paper', doi: '10.1/x' }], appliesTo: { tissues: [id] }, exchangePools: 0,
    source: { kind: 'upstream', repo: 'kherz/pulseq-cest-library', commit: 'a'.repeat(40), path: `sim-library/${id}.yaml`, sha256: sha256Hex(yaml) },
    ...overrides,
  }
}

export interface Fixture { libraryDir: string; dataDir: string; syncUpstream(id: string, yaml: string): void }

/** Write entries (YAML for pulseos ones) and sets into fresh directories. */
export function makeLibrary(entries: { meta: EntryMeta; yaml: string }[], sets: ParamSetFile[] = []): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'sim-library-'))
  const libraryDir = join(root, 'library')
  const dataDir = join(root, 'data')
  mkdirSync(join(libraryDir, 'entries'), { recursive: true })
  mkdirSync(join(libraryDir, 'sets'), { recursive: true })
  mkdirSync(join(dataDir, 'sim-library'), { recursive: true })
  for (const { meta, yaml } of entries) {
    writeFileSync(join(libraryDir, 'entries', `${meta.id}.meta.json`), JSON.stringify(meta))
    if (meta.source.kind === 'pulseos') writeFileSync(join(libraryDir, 'entries', `${meta.id}.yaml`), yaml)
  }
  for (const set of sets) writeFileSync(join(libraryDir, 'sets', `${set.id}.json`), JSON.stringify(set))
  return { libraryDir, dataDir, syncUpstream: (id, yaml) => writeFileSync(syncedYamlPath(dataDir, id), yaml) }
}
