/** Pure functions over a loaded `Library`: what a picker lists and what an engine receives. */
import type { ParamEntry, SimParams } from '@pulseos/sim-protocol'
import { sha256Hex } from './load.ts'
import type { Library, ParamSet, ParamSetInfo, Reference } from './types.ts'

export type ParamSetErrorKind = 'unknown-set' | 'not-synced' | 'tissue-not-covered'

/** A parameter set cannot be used as asked. The message is written for the user. */
export class ParamSetError extends Error {
  readonly kind: ParamSetErrorKind
  constructor(kind: ParamSetErrorKind, message: string) {
    super(message)
    this.name = 'ParamSetError'
    this.kind = kind
  }
}

function entriesOf(library: Library, set: ParamSet) {
  return [...new Set(Object.values(set.tissues))].map(id => library.entries.get(id)!)
}

/**
 * Sets a picker offers. With a phantom, only sets for that phantom or for any phantom (implicit sets).
 * @param library - loaded library.
 * @param phantom - phantom ID to filter by.
 * @returns explicit sets first, then implicit ones, each by ID.
 */
export function listSets(library: Library, phantom?: string): ParamSetInfo[] {
  const sets = [...library.sets.values()]
    .filter(set => phantom === undefined || set.phantoms.length === 0 || set.phantoms.includes(phantom))
    .toSorted((a, b) => Number(a.implicit) - Number(b.implicit) || a.id.localeCompare(b.id))
  return sets.map(set => {
    const entries = entriesOf(library, set)
    const references = new Map<string, Reference>()
    for (const entry of entries) for (const ref of entry.meta.references) references.set(JSON.stringify(ref), ref)
    return {
      id: set.id, title: set.title, description: set.description, implicit: set.implicit, phantoms: set.phantoms,
      available: entries.every(entry => entry.yaml !== null),
      exchangePools: entries.reduce((sum, entry) => sum + entry.meta.exchangePools, 0),
      sources: [...new Set(entries.map(entry => entry.meta.source.kind))].toSorted(),
      references: [...references.values()],
    }
  })
}

/**
 * Hash of what the engine will simulate: the YAML contents per tissue, not IDs or titles.
 * @param tissues - resolved entries by tissue.
 * @returns `sha256:<hex>` over the sorted [tissue, sha256(yaml)] pairs.
 */
export function hashParams(tissues: Record<string, ParamEntry>): string {
  const pairs = Object.entries(tissues).map(([tissue, entry]) => [tissue, sha256Hex(entry.yaml)]).toSorted(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0))
  return `sha256:${sha256Hex(JSON.stringify(pairs))}`
}

/**
 * Resolve a set for the tissues of a phantom.
 * @param library - loaded library.
 * @param setId - parameter-set ID.
 * @param tissues - tissue names to cover. Empty: `*` alone for a set with `*`, else every tissue the set names.
 * @returns the wire form, only the tissues asked for (`*` when empty), `*` expanded.
 * @throws ParamSetError for an unknown set, an unsynced entry or a tissue the set does not cover.
 */
export function resolveParams(library: Library, setId: string, tissues: readonly string[]): SimParams {
  const set = library.sets.get(setId)
  if (!set) {
    const ids = [...library.sets.values()].toSorted((a, b) => Number(a.implicit) - Number(b.implicit) || a.id.localeCompare(b.id)).map(s => s.id)
    const shown = ids.slice(0, 5).join(', ')
    throw new ParamSetError('unknown-set', `Unknown parameter set "${setId}". Available sets: ${shown}${ids.length > 5 ? `, and ${ids.length - 5} more` : ''}.`)
  }
  const wanted = tissues.length > 0 ? [...new Set(tissues)] : set.tissues['*'] !== undefined ? ['*'] : Object.keys(set.tissues)
  const resolved: Record<string, ParamEntry> = {}
  for (const tissue of wanted) {
    const entryId = set.tissues[tissue] ?? set.tissues['*']
    if (entryId === undefined) {
      throw new ParamSetError('tissue-not-covered', `Parameter set "${setId}" has no parameters for tissue "${tissue}"; it covers: ${Object.keys(set.tissues).join(', ')}.`)
    }
    const entry = library.entries.get(entryId)!
    const yaml = entry.yaml
    if (yaml === null) {
      const problem = entry.stale ? 'is stale: the downloaded file does not match the sha256 pinned in its sidecar. Rerun `pnpm run sim-library:sync` to replace it.' : 'has not been downloaded yet. Run `pnpm run sim-library:sync` to fetch it.'
      throw new ParamSetError('not-synced', `Parameter entry "${entryId}" (set "${setId}", tissue "${tissue}") ${problem}`)
    }
    resolved[tissue] = { id: entryId, yaml }
  }
  return { set: setId, hash: hashParams(resolved), tissues: resolved }
}
