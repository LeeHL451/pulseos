/**
 * Regenerate `src/client/template-previews.json`: build every bundled template once with the
 * Python runner (generic scanner profile, unconfined: these are the repository's own recipes) and
 * sample its first repetitions. Run after adding or changing a template:
 *
 *     dsh/node_modules/.bin/tsx packages/seq/viewer/scripts/template-previews.ts
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SequenceModel, SequenceTemplate } from '@pulseos/seq-protocol'
import { samplePreview, type TemplatePreview } from '../src/client/previews.ts'

const root = join(import.meta.dirname, '../../../..')
const python = join(root, 'python')
const templates = JSON.parse(readFileSync(join(python, 'pulseos_seq/recipes/templates.json'), 'utf8')) as SequenceTemplate[]
const interpreter = join(python, process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python')

const previews: TemplatePreview[] = []
for (const template of templates) {
  const request = { recipe: { bundled: template.name }, profile: { id: 'generic', directory: join(root, 'profiles/scanner') } }
  const run = spawnSync(interpreter, ['-m', 'pulseos_seq.run'], { cwd: python, input: JSON.stringify(request), encoding: 'utf8', maxBuffer: 1 << 30 })
  const result = JSON.parse(run.stdout) as { ok: true; model: SequenceModel } | { ok: false; error: { message: string } }
  if (!result.ok) throw new Error(`${template.name}: ${result.error.message}`)
  const preview = samplePreview(template.name, result.model)
  previews.push(preview)
  console.log(`${template.name}: ${preview.shownRepetitions} repetition(s) from #${preview.firstRepetition}, ${((preview.window.t1 - preview.window.t0) * 1e3).toFixed(1)} ms, ${preview.breaks.length} cut(s)`)
}
const round = (_: string, v: unknown) => typeof v === 'number' && !Number.isInteger(v) ? Number(v.toPrecision(6)) : v
writeFileSync(join(import.meta.dirname, '../src/client/template-previews.json'), `${JSON.stringify(previews, round)}\n`)
