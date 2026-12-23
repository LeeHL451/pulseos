/** Template previews: bundled for every catalogue template, and the "Start from scratch" prompt. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { CHANNELS } from '../src/client/geometry.ts'
import { PREVIEW_SAMPLES, templatePreview } from '../src/client/previews.ts'
import { scratchPrompt } from '../src/client/scratch.ts'

const catalogue = JSON.parse(readFileSync(new URL('../../../../python/pulseos_seq/recipes/templates.json', import.meta.url), 'utf8')) as { name: string }[]

describe('template previews', () => {
  it('has a preview for every template (regenerate with scripts/template-previews.ts)', () => {
    for (const { name } of catalogue) expect(templatePreview(name), name).toBeDefined()
  })

  it('stores every track as PREVIEW_SAMPLES values in -100…100, breaks inside the window', () => {
    for (const { name } of catalogue) {
      const preview = templatePreview(name)!
      for (const channel of CHANNELS) {
        expect(preview.tracks[channel], `${name} ${channel}`).toHaveLength(PREVIEW_SAMPLES)
        expect(preview.tracks[channel].every(v => Number.isInteger(v) && v >= -100 && v <= 100)).toBe(true)
      }
      expect(Math.max(...preview.tracks.rf)).toBe(100)
      expect(preview.tracks.adc.some(v => v === 100), `${name} has a readout in view`).toBe(true)
      for (const b of preview.breaks) expect(b.at > 0 && b.at < 1 && b.seconds > 0).toBe(true)
      expect(preview.window.t1).toBeGreaterThan(preview.window.t0)
    }
  })
})

describe('start from scratch', () => {
  it('sends the description first, with how to build it', () => {
    const text = scratchPrompt('  2D bSSFP, 128 × 128  ')
    expect(text.startsWith('Start a new sequence from scratch: 2D bSSFP, 128 × 128\n')).toBe(true)
    expect(text).toContain('seq_edit_recipe')
  })
})
