#!/usr/bin/env node
/**
 * Download the upstream pulseq-cest YAML that the committed sidecars pin.
 *
 * The upstream repository has no LICENSE, so its YAML is never committed. Every
 * `profiles/sim-library/entries/*.meta.json` with `source.kind: "upstream"` names a repo, commit,
 * path and sha256; this script fetches `<base-url>/<repo>/<commit>/<path>` into
 * `<data-dir>/sim-library/<id>.yaml`, checks the hash and skips files that are already right.
 *
 * Usage: node scripts/sim-library-sync.mjs [--data-dir <dir>] [--library-dir <dir>] [--base-url <url>]
 * Exit code 1 when any file failed; each failure is named on stderr.
 */
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { repoRoot } from './paths.mjs'

const CONCURRENCY = 4

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function readIfPresent(path) {
  try {
    return await readFile(path)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/** Upstream sidecars of a library directory, as `{ id, repo, commit, path, sha256 }`. */
async function readManifest(libraryDir) {
  const dir = join(libraryDir, 'entries')
  const manifest = []
  for (const name of (await readdir(dir)).filter(n => n.endsWith('.meta.json')).toSorted()) {
    const meta = JSON.parse(await readFile(join(dir, name), 'utf8'))
    if (meta.source?.kind !== 'upstream') continue
    const { repo, commit, path, sha256: hash } = meta.source
    if (![meta.id, repo, commit, path, hash].every(v => typeof v === 'string')) throw new Error(`${name}: source needs repo, commit, path and sha256`)
    if (meta.id !== name.slice(0, -'.meta.json'.length)) throw new Error(`${name}: id "${meta.id}" must equal the file name`)
    manifest.push({ id: meta.id, repo, commit, path, sha256: hash })
  }
  return manifest
}

/** Fetch one entry unless it is already present with the pinned hash. Returns 'downloaded' or 'skipped'. */
async function syncEntry(entry, target, baseUrl) {
  const existing = await readIfPresent(target)
  if (existing !== null && sha256(existing) === entry.sha256) return 'skipped'
  const url = `${baseUrl}/${entry.repo}/${entry.commit}/${entry.path}`
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const actual = sha256(bytes)
  if (actual !== entry.sha256) throw new Error(`${url}: sha256 ${actual} does not match the pinned ${entry.sha256}`)
  const temp = `${target}.${process.pid}.tmp`
  try {
    await writeFile(temp, bytes)
    await rename(temp, target)
  } finally {
    await rm(temp, { force: true })
  }
  return 'downloaded'
}

async function main() {
  const { values } = parseArgs({
    options: {
      'data-dir': { type: 'string', default: join(repoRoot, '.pulseos-data') },
      'library-dir': { type: 'string', default: join(repoRoot, 'profiles', 'sim-library') },
      'base-url': { type: 'string', default: 'https://raw.githubusercontent.com' },
    },
  })
  const baseUrl = values['base-url'].replace(/\/+$/, '')
  const outDir = join(resolve(values['data-dir']), 'sim-library')
  const manifest = await readManifest(resolve(values['library-dir']))
  await mkdir(outDir, { recursive: true })

  const counts = { downloaded: 0, skipped: 0 }
  const failures = []
  const queue = [...manifest]
  const worker = async () => {
    for (let entry = queue.shift(); entry; entry = queue.shift()) {
      try {
        counts[await syncEntry(entry, join(outDir, `${entry.id}.yaml`), baseUrl)]++
      } catch (error) {
        failures.push(`${entry.id}: ${error.message}`)
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker))

  console.log(`sim-library: ${manifest.length} upstream entries, ${counts.downloaded} downloaded, ${counts.skipped} already present, ${failures.length} failed (${outDir})`)
  if (failures.length > 0) {
    for (const failure of failures.toSorted()) console.error(`FAILED ${failure}`)
    process.exitCode = 1
  }
}

main().catch(error => {
  console.error(`sim-library-sync: ${error.message}`)
  process.exitCode = 1
})
