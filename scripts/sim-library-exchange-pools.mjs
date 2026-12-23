#!/usr/bin/env node
/**
 * Write `exchangePools` into every `profiles/sim-library/entries/*.meta.json` from the entry's YAML:
 * 1 for a non-empty `mt_pool`, plus the number of keys of `cest_pool`. The mrzero engine counts the
 * same way (`parse_entry` in `sims/mrzero-mcp/src/mrzero_mcp/params.py`).
 *
 * A `pulseos` entry's YAML is `entries/<id>.yaml`; an upstream entry's is
 * `<data-dir>/sim-library/<id>.yaml`, which `pnpm run sim-library:sync` downloads. An upstream entry
 * that is not downloaded keeps the value it has and is named on stderr. {@link UNPARSABLE_UPSTREAM}
 * lists the two entries whose YAML does not parse.
 *
 * Usage: node scripts/sim-library-exchange-pools.mjs [--check] [--data-dir <dir>] [--library-dir <dir>]
 * `--check` writes nothing and exits 1 when a sidecar disagrees with its YAML or has no value.
 */
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import yaml from 'js-yaml'
import { repoRoot } from './paths.mjs'

/**
 * Upstream files no YAML parser reads (a stray `}` closes `mt_pool` twice), so MRzero rejects them
 * as unparseable whatever the count. Each has the one `mt_pool` its name says (`2pool`: water and MT).
 * The test of this script fails once upstream fixes the file, which is when to remove its line.
 */
export const UNPARSABLE_UPSTREAM = {
  'Stanisz_3T--GM_3T_Stanisz2005_2pool_bmsim': 1,
  'Stanisz_3T--WM_3T_Stanisz2005_2pool_bmsim': 1,
}

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * MT and CEST pools of a pulseq-cest YAML other than the water pool.
 * @param {string} text - the YAML.
 * @returns {number} 1 for a non-empty `mt_pool` plus the keys of `cest_pool`.
 */
export function countExchangePools(text) {
  const doc = yaml.load(text)
  if (!isObject(doc)) throw new Error('expected a YAML mapping')
  const mt = isObject(doc.mt_pool) ? Object.keys(doc.mt_pool).length > 0 : Boolean(doc.mt_pool)
  return (mt ? 1 : 0) + (isObject(doc.cest_pool) ? Object.keys(doc.cest_pool).length : 0)
}

/**
 * Where an entry's YAML is, or null when it is not there.
 * @param {string} libraryDir - library directory.
 * @param {string} dataDir - data directory holding `sim-library/`.
 * @param {{ id: string, source: { kind: string } }} meta - the sidecar.
 * @returns {Promise<string | null>} the YAML text.
 */
export async function readEntryYaml(libraryDir, dataDir, meta) {
  const path = meta.source.kind === 'pulseos' ? join(libraryDir, 'entries', `${meta.id}.yaml`) : join(dataDir, 'sim-library', `${meta.id}.yaml`)
  return readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error })
}

/**
 * Compare or set `exchangePools` of every sidecar.
 * @param {{ libraryDir: string, dataDir: string, write: boolean }} options - directories, and whether to rewrite the sidecars.
 * @returns {Promise<{ changed: string[], missing: string[], unchecked: string[] }>} sidecars whose value differs from the YAML (rewritten when `write`), without any value and without YAML, and with a value but no YAML.
 */
export async function syncExchangePools({ libraryDir, dataDir, write }) {
  const dir = join(libraryDir, 'entries')
  const out = { changed: [], missing: [], unchecked: [] }
  for (const name of (await readdir(dir)).filter(n => n.endsWith('.meta.json')).toSorted()) {
    const file = join(dir, name)
    const meta = JSON.parse(await readFile(file, 'utf8'))
    const text = await readEntryYaml(libraryDir, dataDir, meta)
    const count = UNPARSABLE_UPSTREAM[meta.id] ?? (text === null ? undefined : countExchangePools(text))
    if (count === undefined) {
      out[meta.exchangePools === undefined ? 'missing' : 'unchecked'].push(meta.id)
      continue
    }
    if (meta.exchangePools === count) continue
    out.changed.push(meta.id)
    if (!write) continue
    const ordered = {}
    for (const [key, value] of Object.entries(meta)) {
      if (key === 'exchangePools') continue
      ordered[key] = value
      if (key === 'appliesTo') ordered.exchangePools = count
    }
    await writeFile(file, `${JSON.stringify(ordered, null, 2)}\n`)
  }
  return out
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { check: { type: 'boolean', default: false }, 'data-dir': { type: 'string' }, 'library-dir': { type: 'string' } } })
  const libraryDir = resolve(values['library-dir'] ?? join(repoRoot, 'profiles/sim-library'))
  const dataDir = resolve(values['data-dir'] ?? join(repoRoot, '.pulseos-data'))
  const { changed, missing, unchecked } = await syncExchangePools({ libraryDir, dataDir, write: !values.check })
  if (unchecked.length > 0) console.error(`not downloaded, value kept (run pnpm run sim-library:sync): ${unchecked.join(', ')}`)
  if (missing.length > 0) console.error(`no exchangePools and no YAML to count: ${missing.join(', ')}`)
  console.log(`${values.check ? 'differ' : 'updated'}: ${changed.length}`)
  if (values.check && (changed.length > 0 || missing.length > 0)) process.exitCode = 1
  if (!values.check && missing.length > 0) process.exitCode = 1
}
