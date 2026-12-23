/**
 * REAL composition: boots `dsh headless` with the PulseOS overlay through the DSH Loader, driven by
 * a scripted model. Covers M2's "done when": list elements, change TE and flip angle, rebuild,
 * report timing, edit the recipe, then add a second sequence to the session and switch between
 * them; the tool results the model saw are snapshotted keyless.
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startScriptedLlm, toolResults, type ScriptedLlm, type ScriptStep } from './scripted-llm.ts'

const repo = fileURLToPath(new URL('../../../', import.meta.url))

/** Landlock ABI of this host (0 off Linux). */
const landlockAbi = Number(spawnSync(join(repo, 'python/.venv/bin/python'), ['-c', 'from pulseos_seq.confine import abi_version; print(abi_version())'], { encoding: 'utf8' }).stdout.trim() || 0)
/** Whether this host can confine builds (Landlock ABI >= 4 on Linux, Seatbelt on macOS; CI kernels may lack Landlock). */
const confine = spawnSync(join(repo, 'python/.venv/bin/python'), ['-c', 'from pulseos_seq.confine import available; print(int(available()))'], { encoding: 'utf8' }).stdout.trim() === '1'
/** The confinement record each stored model should carry. */
const expectedConfinement = !confine ? null : process.platform === 'darwin' ? { mechanism: 'seatbelt' } : { mechanism: 'landlock', landlockAbi }

const SCRIPT: ScriptStep[] = [
  { tool: 'seq_status', input: {} },
  { tool: 'seq_build', input: { cause: 'initial 2D GRE build' } },
  { tool: 'seq_status', input: {} },
  { tool: 'seq_get_element', input: { id: 'gre2d:excitation.rf' } },
  { tool: 'seq_set_params', input: { params: [{ name: 'TE', value: 0.005 }, { name: 'flip_angle', value: 25 }], cause: 'TE 5 ms, flip 25 deg' } },
  { tool: 'seq_set_params', input: { params: [{ name: 'TE', value: 0.001 }], cause: 'try TE 1 ms' } },
  { tool: 'seq_check_timing', input: {} },
  { tool: 'seq_edit_recipe', input: { edits: [{ old_text: 'b.block("excitation", rf=rf, gz=gz)', new_text: 'b.block("rf_excite", formerly="excitation", rf=rf, gz=gz)' }], cause: 'rename excitation role' } },
  { tool: 'seq_edit_recipe', input: { edits: [{ old_text: 'import math\n', new_text: 'import math\nimport os\n' }], cause: 'try a disallowed import' } },
  { tool: 'seq_get_element', input: { id: 'gre2d:excitation.rf', rev: 2 } },
  { tool: 'seq_diff', input: { from: 2 } },
  { tool: 'seq_show', input: { ky: 0 } },
  { tool: 'seq_show', input: { ky: 99 } },
  { tool: 'seq_new_sequence', input: { title: 'Long TE', start: 'copy', cause: 'variant with a longer TE' } },
  { tool: 'seq_set_params', input: { params: [{ name: 'TE', value: 0.0055 }], cause: 'TE 5.5 ms' } },
  { tool: 'seq_list_sequences', input: {} },
  { tool: 'seq_switch_sequence', input: { id: 'main' } },
  { tool: 'seq_status', input: {} },
  { tool: 'seq_switch_sequence', input: { id: 'missing' } },
  { text: 'Done: TE is 5 ms and the flip angle 25 degrees at [[gre2d:rf_excite.rf]].' },
]

function normalize(text: string): string {
  return text.replace(/sha256:[0-9a-f]{64}/g, 'sha256:<hash>').replace(/pypulseq \d[\w.]*/g, 'pypulseq <version>')
}

describe('dsh headless with the PulseOS overlay', () => {
  let llm: ScriptedLlm
  let scratch: string
  let exitCode: number | null
  let output = ''

  beforeAll(async () => {
    llm = await startScriptedLlm(SCRIPT)
    scratch = await mkdtemp(join(tmpdir(), 'pulseos-headless-'))
    const overlay = join(scratch, 'test.patch.yml')
    await writeFile(overlay, `- id: pulseos-seq-service\n  config:\n    dataDir: ${JSON.stringify(join(scratch, 'data'))}\n    confine: ${confine}\n`)
    const child = spawn(process.execPath, [join(repo, 'scripts/dsh.mjs'), 'headless', '--patch', overlay, 'Build the GRE and set TE to 5 ms'], {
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
    expect(output).toContain('[[gre2d:rf_excite.rf]]')
  })

  it('gives the model the expected tool results', async () => {
    const results = toolResults(llm.requests.at(-1)!)
    expect(results.map(r => [r.tool, r.isError])).toEqual([
      ['seq_status', false], ['seq_build', false], ['seq_status', false], ['seq_get_element', false],
      ['seq_set_params', false], ['seq_set_params', true], ['seq_check_timing', false],
      ['seq_edit_recipe', false], ['seq_edit_recipe', true], ['seq_get_element', false], ['seq_diff', false],
      ['seq_show', false], ['seq_show', true],
      ['seq_new_sequence', false], ['seq_set_params', false], ['seq_list_sequences', false],
      ['seq_switch_sequence', false], ['seq_status', false], ['seq_switch_sequence', true],
    ])
    expect(results[1]!.text).toContain('Built r1 (init, model)')
    expect(results[2]!.text).toContain('gre2d:param.TE: TE = 4.2 ms')
    expect(results[4]!.text).toMatch(/Built r2 \(param, model\)[\s\S]*gre2d:param.TE 0.0042 -> 0.005/)
    expect(results[5]!.text).toContain('TE = 1.00 ms is too short')
    expect(results[7]!.text).toContain('renamed excitation->rf_excite')
    expect(results[8]!.text).toContain('import of "os" is not allowed')
    expect(results[9]!.text).toContain('At r2:')
    expect(results[10]!.text).toContain('+            b.block("rf_excite", formerly="excitation", rf=rf, gz=gz)')
    expect(results[11]!.text).toContain('The viewer shows [[gre2d:readout@slice=0,line=32]] at r3: ky = 0 (slice=0,line=32)')
    expect(results[12]!.text).toContain('no repetition matches; ky lines are -32..31')
    // The copy starts its own history at r1 from main's latest recipe and parameters.
    expect(results[13]!.text).toMatch(/Created sequence Long TE \(long_te\); it is active\.\nBuilt r1 \(init, model\)/)
    expect(results[14]!.text).toMatch(/Built r2 \(param, model\)[\s\S]*Sequence Long TE \(long_te\)[\s\S]*gre2d:param.TE 0.005 -> 0.0055/)
    expect(results[15]!.text).toBe('Sequences (* = active):\n  gre2d (main): r3 (gre2d)\n* Long TE (long_te): r2 (gre2d)')
    expect(results[16]!.text).toBe('Active sequence: gre2d (main), at r3.')
    expect(results[17]!.text).toMatch(/Active sequence: gre2d \(main\)\.\nSequences in this session[\s\S]*Sequence gre2d at r3 of 3/)
    expect(results[18]!.text).toContain('there is no sequence "missing" in this session')
    await expect(results.map(r => `## ${r.tool}${r.isError ? ' (error)' : ''}\n${normalize(r.text)}`).join('\n\n'))
      .toMatchFileSnapshot('./__snapshots__/headless-tool-results.md')
  })

  it('stores the built models by content address', async () => {
    const models = await readdir(join(scratch, 'data/models'))
    // main r1-r3 and long_te r2; long_te r1 copies main r3 and shares its stored model.
    expect(models.length).toBe(4)
    const model = JSON.parse(await readFile(join(scratch, 'data/models', models[0]!), 'utf8')) as { confinement: unknown }
    expect(model.confinement).toEqual(expectedConfinement)
    expect((await readdir(join(scratch, 'data/seq'))).length).toBe(4)
  })
})
