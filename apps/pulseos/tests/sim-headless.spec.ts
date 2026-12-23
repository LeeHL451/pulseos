/**
 * REAL composition for the simulator: `dsh headless` with the PulseOS overlay and the fake engine
 * (a real MCP server over stdio), driven by a scripted model. The model builds, simulates, changes
 * the flip angle, simulates again and summarizes the contrast in one turn; the tool results it saw
 * are snapshotted keyless.
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startScriptedLlm, toolResults, type ScriptedLlm, type ScriptStep } from './scripted-llm.ts'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const landlockAbi = Number(spawnSync(join(repo, 'python/.venv/bin/python'), ['-c', 'from pulseos_seq.confine import abi_version; print(abi_version())'], { encoding: 'utf8' }).stdout.trim() || 0)

const SCRIPT: ScriptStep[] = [
  { tool: 'sim_run', input: { cause: 'too early' } },
  { tool: 'seq_build', input: { cause: 'initial 2D GRE build' } },
  { tool: 'sim_summary', input: {} },
  { tool: 'sim_run', input: { phantom: 'tubes', cause: 'baseline contrast' } },
  { tool: 'seq_set_params', input: { params: [{ name: 'flip_angle', value: 30 }], cause: 'flip 15 -> 30 deg' } },
  { tool: 'sim_run', input: { phantom: 'tubes', cause: 'contrast at flip 30' } },
  { tool: 'sim_run', input: { rev: 1, phantom: 'tubes', cause: 'baseline again (cached)' } },
  { tool: 'sim_run', input: { phantom: 'nope', cause: 'unknown phantom' } },
  { tool: 'sim_summary', input: { rev: 2 } },
  { tool: 'sim_run', input: { rev: 2, phantom: 'brainweb-axial', params: 'brainweb-3t-gm', cause: 'one entry for every tissue' } },
  { tool: 'sim_run', input: { rev: 2, params: 'Wang_3T--GM_3T_001_bmsim', cause: 'upstream entry, not synced' } },
  { tool: 'sim_summary', input: { params: 'tubes-3t' } },
  { tool: 'sim_run', input: { phantom: 'voxel', cause: 'Z-spectrum with the default set, not synced' } },
  { tool: 'sim_run', input: { phantom: 'voxel', params_yaml: 'water_pool: {f: 1.0, t1: 1.0, t2: 0.04}\nb0: 3\n', params_name: 'water-only', cause: 'Z-spectrum' } },
  { tool: 'sim_summary', input: { phantom: 'voxel' } },
  { tool: 'sim_run', input: { phantom: 'brain-cest', params: 'brainweb-3t', orientation: 'coronal', slice: -30, fov: 100, cause: 'coronal slice of the 3D brain' } },
  { tool: 'sim_run', input: { phantom: 'brain-cest', params: 'brainweb-3t', orientation: 'oblique', cause: 'a bad orientation' } },
  { tool: 'sim_run', input: { phantom: 'brain-cest', params: 'brainweb-3t', slice: 95, cause: 'a slice outside the phantom' } },
  { text: 'At flip 30 [[sim:r2/tubes]] the vials are brighter than at flip 15 [[sim:r1/tubes]].' },
]

function normalize(text: string): string {
  return text.replace(/sha256:[0-9a-f]{64}/g, 'sha256:<hash>')
}

describe('dsh headless: build, simulate and explain the contrast in one turn', () => {
  let llm: ScriptedLlm
  let scratch: string
  let exitCode: number | null
  let output = ''

  beforeAll(async () => {
    llm = await startScriptedLlm(SCRIPT, 'sim_')
    scratch = await mkdtemp(join(tmpdir(), 'pulseos-sim-headless-'))
    const overlay = join(scratch, 'test.patch.yml')
    await writeFile(overlay, `- id: pulseos-seq-service\n  config:\n    dataDir: ${JSON.stringify(join(scratch, 'data'))}\n    confine: ${landlockAbi >= 4}\n`
      + `- id: pulseos-sim-service\n  config:\n    dataDir: ${JSON.stringify(join(scratch, 'data'))}\n    defaultEngine: fake\n    defaultPhantom: tubes\n    libraryBaseUrl: http://127.0.0.1:1\n    engines:\n      fake:\n        launcher: fake\n        fakeDelayMs: 1\n`)
    const child = spawn(process.execPath, [join(repo, 'scripts/dsh.mjs'), 'headless', '--patch', overlay, 'Build the GRE, simulate it and explain the contrast'], {
      env: { ...process.env, DSH_HOME: join(scratch, 'home'), DEEPSEEK_BASE_URL: llm.url, DEEPSEEK_API_KEY: 'mock-key' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString() })
    exitCode = await new Promise<number | null>(resolve => child.on('exit', resolve))
  }, 240_000)

  afterAll(async () => {
    await llm?.close()
    if (scratch) await rm(scratch, { recursive: true, force: true })
  })

  it('runs the scripted conversation to completion', () => {
    expect(exitCode, output).toBe(0)
    expect(output).toContain('[[sim:r2/tubes]]')
  })

  it('gives the model the expected tool results', async () => {
    const results = toolResults(llm.requests.at(-1)!)
    expect(results.map(r => [r.tool, r.isError])).toEqual([
      ['sim_run', true], ['seq_build', false], ['sim_summary', true], ['sim_run', false], ['seq_set_params', false],
      ['sim_run', false], ['sim_run', false], ['sim_run', true], ['sim_summary', false],
      ['sim_run', false], ['sim_run', true], ['sim_summary', false],
      ['sim_run', true], ['sim_run', false], ['sim_summary', false],
      ['sim_run', false], ['sim_run', true], ['sim_run', true],
    ])
    expect(results[0]!.text).toContain('no sequence has been built in this session yet')
    expect(results[3]!.text).toContain('Simulation [[sim:r1/tubes]]: r1 (gre2d) on phantom tubes with fake 1')
    expect(results[3]!.text).toContain('Sequence at r1: TE 4.2 ms, TR 10 ms, flip_angle 15 deg')
    expect(results[5]!.text).toContain('Compared with r1 on the same phantom:')
    expect(results[6]!.text).toContain('from cache')
    expect(results[7]!.text).toContain('has no phantom "nope"')
    expect(results[3]!.text).toContain('Parameters: set tubes-3t; fat-like tubes-3t-fat-like (T1 0.37 s, T2 0.125 s, PD 1)')
    expect(results[3]!.text).toContain('From pulseos, TUBES in sims/mrzero-mcp')
    expect(results[9]!.text).toContain('Parameters: set brainweb-3t-gm; gm/wm/csf/vessels/fat brainweb-3t-gm (T1 1.56 s, T2 0.083 s, PD 0.8)')
    expect(results[10]!.text).toMatch(/"Wang_3T--GM_3T_001_bmsim".*has not been downloaded.*pnpm run sim-library:sync/)
    expect(results[11]!.text).toContain('Simulation [[sim:r1/tubes]]')
    expect(results[11]!.text).toContain('The latest simulation attempt (r2, tubes) failed')
    expect(results[12]!.text).toMatch(/"WM_3T_default_7pool_bmsim".*has not been downloaded/)
    expect(results[13]!.text).toContain('Z-spectrum (one voxel): 17 offsets from -4 to 4 ppm at 3 T')
    expect(results[13]!.text).toContain('Parameters: inline YAML "water-only" for every tissue')
    expect(results[13]!.text).toMatch(/APT point \(3\.5 ppm\): Z = [\d.]+, MTRasym = [\d.]+%/)
    expect(results[15]!.text).toContain('Slice: coronal · -25 mm · FOV 100 × 80 mm, 16.7 mm thick')
    expect(results[15]!.text).toContain('Z-spectrum (mean over gm and wm;')
    expect(results[16]!.text).toContain('orientation')
    expect(results[17]!.text).toContain('slice 95 mm is outside the phantom')
    await expect(results.map(r => `## ${r.tool}${r.isError ? ' (error)' : ''}\n${normalize(r.text)}`).join('\n\n'))
      .toMatchFileSnapshot('./__snapshots__/headless-sim-tool-results.md')
  })

  it('stores each distinct result once, by content key', async () => {
    const entries = (await readdir(join(scratch, 'data/sim'))).filter(name => /^[0-9a-f]{64}$/.test(name))
    expect(entries).toHaveLength(5)
  })
})
