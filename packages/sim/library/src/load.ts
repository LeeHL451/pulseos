/** Reads `profiles/sim-library` and the synced upstream YAML into a validated `Library`. */
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Library, LibraryEntry, ParamSet } from './types.ts'
import { parseEntryMeta, parseSetFile } from './validate.ts'

/** Library directory shipped with the repository. */
export const BUNDLED_LIBRARY_DIRECTORY = fileURLToPath(new URL('../../../../profiles/sim-library', import.meta.url))

export interface LibraryDirs {
  /** Holds `entries/` and `sets/`. */
  libraryDir: string
  /** Data directory; synced upstream YAML lives in `<dataDir>/sim-library/<id>.yaml`. */
  dataDir: string
}

/** Where `sim-library:sync` writes the YAML of an upstream entry. */
export function syncedYamlPath(dataDir: string, id: string): string {
  return join(dataDir, 'sim-library', `${id}.yaml`)
}

export function sha256Hex(text: string | Uint8Array): string {
  return createHash('sha256').update(text).digest('hex')
}

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function listFiles(dir: string, suffix: string): Promise<string[]> {
  const names = await readdir(dir)
  return names.filter(name => name.endsWith(suffix)).toSorted()
}

async function readJson(path: string): Promise<unknown> {
  const text = await readFile(path, 'utf8')
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${path}: not valid JSON (${(error as Error).message})`, { cause: error })
  }
}

async function loadEntry(dirs: LibraryDirs, name: string): Promise<LibraryEntry> {
  const file = join(dirs.libraryDir, 'entries', name)
  const meta = parseEntryMeta(file, name.slice(0, -'.meta.json'.length), await readJson(file))
  if (meta.source.kind === 'pulseos') {
    const yamlFile = join(dirs.libraryDir, 'entries', `${meta.id}.yaml`)
    const yaml = await readIfPresent(yamlFile)
    if (yaml === null) throw new Error(`${file}: source is "pulseos" but ${yamlFile} does not exist`)
    return { meta, yaml, stale: false }
  }
  const yamlFile = syncedYamlPath(dirs.dataDir, meta.id)
  const yaml = await readIfPresent(yamlFile)
  if (yaml !== null && sha256Hex(yaml) !== meta.source.sha256) return { meta, yaml: null, stale: true }
  return { meta, yaml, stale: false }
}

/**
 * Load and validate the whole library. Every sidecar and set file is checked here, once, so the
 * rest of the code can trust the shapes.
 * @param dirs - library and data directories.
 * @returns the library; an upstream entry that is not synced, or whose file no longer matches its pinned sha256, has `yaml: null`.
 * @throws Error naming the file and field of the first problem.
 */
export async function loadLibrary(dirs: LibraryDirs): Promise<Library> {
  const entries = new Map<string, LibraryEntry>()
  for (const name of await listFiles(join(dirs.libraryDir, 'entries'), '.meta.json')) {
    const entry = await loadEntry(dirs, name)
    entries.set(entry.meta.id, entry)
  }
  const sets = new Map<string, ParamSet>()
  for (const entry of entries.values()) {
    sets.set(entry.meta.id, {
      id: entry.meta.id, title: entry.meta.title, description: entry.meta.notes ?? '', phantoms: [],
      tissues: { '*': entry.meta.id }, implicit: true,
    })
  }
  for (const name of await listFiles(join(dirs.libraryDir, 'sets'), '.json')) {
    const file = join(dirs.libraryDir, 'sets', name)
    const set = parseSetFile(file, name.slice(0, -'.json'.length), await readJson(file))
    if (sets.has(set.id)) throw new Error(`${file}: id "${set.id}" is already the ID of an entry or another set`)
    for (const [tissue, entryId] of Object.entries(set.tissues)) {
      if (!entries.has(entryId)) throw new Error(`${file}: tissues["${tissue}"] names unknown entry "${entryId}"`)
    }
    sets.set(set.id, { ...set, implicit: false })
  }
  return { entries, sets }
}
