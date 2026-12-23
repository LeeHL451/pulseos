/** Boundary checks for the library's JSON files. Every error names the file and the field. */
import type { EntryMeta, EntrySource, ParamSetFile, Reference } from './types.ts'

export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export const UPSTREAM_REPO = 'kherz/pulseq-cest-library'

type Obj = Record<string, unknown>

function fail(file: string, field: string, problem: string): never {
  throw new Error(`${file}: ${field} ${problem}`)
}

function object(file: string, field: string, value: unknown, allowed: readonly string[]): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(file, field, 'must be an object')
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(file, `${field}.${key}`, 'is not a known field')
  return value as Obj
}

function string(file: string, field: string, value: unknown): string {
  if (typeof value !== 'string' || value === '') fail(file, field, 'must be a non-empty string')
  return value
}

function optionalString(file: string, field: string, value: unknown): string | undefined {
  return value === undefined ? undefined : string(file, field, value)
}

function strings(file: string, field: string, value: unknown): string[] {
  if (!Array.isArray(value)) fail(file, field, 'must be an array of strings')
  return value.map((v, i) => string(file, `${field}[${i}]`, v))
}

function id(file: string, field: string, value: unknown, stem: string): string {
  const text = string(file, field, value)
  if (!ID_PATTERN.test(text)) fail(file, field, `"${text}" must match ${ID_PATTERN}`)
  if (text !== stem) fail(file, field, `"${text}" must equal the file name "${stem}"`)
  return text
}

function parseSource(file: string, value: unknown): EntrySource {
  const base = object(file, 'source', value, ['kind', 'repo', 'commit', 'path', 'sha256'])
  if (base.kind === 'pulseos') {
    object(file, 'source', value, ['kind'])
    return { kind: 'pulseos' }
  }
  if (base.kind !== 'upstream') fail(file, 'source.kind', 'must be "pulseos" or "upstream"')
  if (base.repo !== UPSTREAM_REPO) fail(file, 'source.repo', `must be "${UPSTREAM_REPO}"`)
  const commit = string(file, 'source.commit', base.commit)
  if (!/^[0-9a-f]{40}$/.test(commit)) fail(file, 'source.commit', 'must be 40 lowercase hex digits')
  const path = string(file, 'source.path', base.path)
  if (!/^sim-library\/[A-Za-z0-9._/-]+\.yaml$/.test(path) || path.split('/').includes('..')) fail(file, 'source.path', 'must be a sim-library/**/*.yaml path without ".."')
  const sha256 = string(file, 'source.sha256', base.sha256)
  if (!/^[0-9a-f]{64}$/.test(sha256)) fail(file, 'source.sha256', 'must be 64 lowercase hex digits')
  return { kind: 'upstream', repo: UPSTREAM_REPO, commit, path, sha256 }
}

function parseReference(file: string, field: string, value: unknown): Reference {
  const ref = object(file, field, value, ['citation', 'doi', 'url'])
  const out: Reference = { citation: string(file, `${field}.citation`, ref.citation) }
  const doi = optionalString(file, `${field}.doi`, ref.doi)
  const url = optionalString(file, `${field}.url`, ref.url)
  if (doi !== undefined) out.doi = doi
  if (url !== undefined) out.url = url
  return out
}

/**
 * Check a parsed sidecar.
 * @param file - path, for messages.
 * @param stem - file name without `.meta.json`; the ID must equal it.
 * @param value - parsed JSON.
 */
export function parseEntryMeta(file: string, stem: string, value: unknown): EntryMeta {
  const meta = object(file, 'meta', value, ['id', 'title', 'source', 'references', 'appliesTo', 'exchangePools', 'notes'])
  if (!Array.isArray(meta.references)) fail(file, 'references', 'must be an array')
  if (!Number.isInteger(meta.exchangePools) || (meta.exchangePools as number) < 0) fail(file, 'exchangePools', 'must be a non-negative integer')
  const applies = object(file, 'appliesTo', meta.appliesTo, ['tissues', 'fieldStrengthT', 'sequences', 'phantoms'])
  const out: EntryMeta = {
    id: id(file, 'id', meta.id, stem),
    title: string(file, 'title', meta.title),
    source: parseSource(file, meta.source),
    references: meta.references.map((r, i) => parseReference(file, `references[${i}]`, r)),
    appliesTo: { tissues: strings(file, 'appliesTo.tissues', applies.tissues) },
    exchangePools: meta.exchangePools as number,
  }
  if (applies.fieldStrengthT !== undefined) {
    if (typeof applies.fieldStrengthT !== 'number' || !(applies.fieldStrengthT > 0)) fail(file, 'appliesTo.fieldStrengthT', 'must be a positive number')
    out.appliesTo.fieldStrengthT = applies.fieldStrengthT
  }
  if (applies.sequences !== undefined) out.appliesTo.sequences = strings(file, 'appliesTo.sequences', applies.sequences)
  if (applies.phantoms !== undefined) out.appliesTo.phantoms = strings(file, 'appliesTo.phantoms', applies.phantoms)
  const notes = optionalString(file, 'notes', meta.notes)
  if (notes !== undefined) out.notes = notes
  return out
}

/**
 * Check a parsed set file. Whether its entries exist is checked by the loader, which knows them.
 * @param file - path, for messages.
 * @param stem - file name without `.json`; the ID must equal it.
 * @param value - parsed JSON.
 */
export function parseSetFile(file: string, stem: string, value: unknown): ParamSetFile {
  const set = object(file, 'set', value, ['id', 'title', 'description', 'phantoms', 'tissues'])
  if (typeof set.tissues !== 'object' || set.tissues === null || Array.isArray(set.tissues)) fail(file, 'tissues', 'must be an object')
  const tissues = set.tissues as Obj
  if (Object.keys(tissues).length === 0) fail(file, 'tissues', 'must name at least one tissue')
  return {
    id: id(file, 'id', set.id, stem),
    title: string(file, 'title', set.title),
    description: string(file, 'description', set.description),
    phantoms: strings(file, 'phantoms', set.phantoms),
    tissues: Object.fromEntries(Object.entries(tissues).map(([tissue, entry]) => [tissue, string(file, `tissues["${tissue}"]`, entry)])),
  }
}
