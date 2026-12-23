/** What the chat model reads about a run. */
import { describe, expect, it } from 'vitest'
import type { SimRunRecord, SpectrumRunRecord } from '@pulseos/sim-protocol'
import { summarize } from '../src/format.ts'

const run = (ignoredPools?: number) => ({
  id: 'r', rev: 1, seq: 'gre2d', engine: 'mrzero', engineVersion: '1', phantom: 'tubes', settings: {}, cached: false, device: 'cpu', timing: {}, warnings: [],
  params: { set: 'arginine', hash: 'sha256:x', entries: { '*': 'arginine' }, ...(ignoredPools === undefined ? {} : { ignoredPools }) },
  grid: { nx: 8, ny: 8, fov: [0.2, 0.2], cartesian: true, samplesPerAdc: 8, adcCount: 8 },
  stats: { signalPeak: 1, echoPeak: 1, centreLine: 4, imageMax: 1, imageMean: 0.1, noiseStd: 0, tissueMeans: {}, simResolution: 8, repetitions: 8 },
}) as unknown as SimRunRecord

describe('summarize', () => {
  it('says how many MT/CEST pools the engine ignored and which engine simulates exchange', () => {
    expect(summarize(run(1), { defaultEngine: 'mrzero' })).toContain('1 MT/CEST pool ignored: the mrzero engine simulates the water pool only. Engine bmc simulates exchange.')
    expect(summarize(run(3), { defaultEngine: 'mrzero' })).toContain('3 MT/CEST pools ignored')
  })

  it('says nothing when no pool was ignored', () => {
    expect(summarize(run(), { defaultEngine: 'mrzero' })).not.toContain('MT/CEST')
  })
})

const sliceRun: SpectrumRunRecord = {
  id: 'run-1', rev: 1, seq: 'gre2d', engine: 'bmc', engineVersion: '1', phantom: 'brainweb-3d', settings: {}, resultKey: `sha256:${'a'.repeat(64)}`, seqHash: 'sha256:s',
  device: 'cpu', cached: false, timing: { totalMs: 1500 }, warnings: [], author: 'model', cause: 'test', kind: 'spectrum',
  spectrum: { points: 3, offsetRange: [-3.5, 3.5], m0: null, m0Scans: 0, min: { ppm: 0, z: 0.1 }, markers: [], mtrAsymPeak: null, pools: ['water'], b0: 3, tissues: ['gm', 'wm'], meanOf: ['gm', 'wm'] },
}

describe('summarize: the slice an engine cut out of a 3D phantom', () => {
  it('prints the slice the engine applied, with its thickness', () => {
    const text = summarize({ ...sliceRun, slice: { orientation: 'coronal', position: -2.5, thickness: 2, fov: [216, 180] } }, { defaultEngine: 'mrzero' })
    expect(text).toContain('Slice: coronal · -2.5 mm · FOV 216 × 180 mm, 2 mm thick (position from the phantom centre along the slice normal).')
  })

  it('writes a positive position with a sign, and says nothing for a whole-volume run', () => {
    expect(summarize({ ...sliceRun, slice: { orientation: 'axial', position: 3, thickness: 2, fov: [216, 216] } }, { defaultEngine: 'mrzero' })).toContain('Slice: axial · +3 mm · FOV 216 × 216 mm')
    expect(summarize(sliceRun, { defaultEngine: 'mrzero' })).not.toContain('Slice:')
  })
})
