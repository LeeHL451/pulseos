/** k-space trajectories: hand-computed cases and agreement with pypulseq's calculate_kspace. */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { computeTrajectory, GAMMA_HZ_PER_T, type SequenceEvent, type SequenceModel } from '../src/index.ts'

const repo = fileURLToPath(new URL('../../../../', import.meta.url))
const python = `${repo}python/.venv/bin/python`
const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url))
const K = 1e-3 * GAMMA_HZ_PER_T // 1/m per mT/m·s

const base = { block: 0, loop: {}, delay: 0, fingerprint: '' }
const rf = (t0: number, use: string): SequenceEvent => ({
  ...base, id: `t:rf${t0}.rf`, role: `rf${t0}`, name: 'rf', channel: 'rf', kind: 'rf', t0, duration: 1e-3,
  shape: 'box', peak: 1, peakUnit: 'uT', flipAngle: 90, freqOffset: 0, phaseOffset: 0, use,
})
const trap = (channel: 'gx' | 'gy' | 'gz', t0: number, amplitude: number): SequenceEvent => ({
  ...base, id: `t:g${t0}.${channel}`, role: `g${t0}`, name: channel, channel, kind: 'trap', t0, duration: 1.2e-3,
  amplitude, amplitudeUnit: 'mT/m', rise: 1e-4, flat: 1e-3, fall: 1e-4, area: amplitude * 1.1e-3 * K, areaUnit: '1/m',
})
const adc = (t0: number, numSamples: number, dwell: number): SequenceEvent => ({
  ...base, id: `t:adc${t0}.adc`, role: `adc${t0}`, name: 'adc', channel: 'adc', kind: 'adc', t0, duration: numSamples * dwell,
  numSamples, dwell, freqOffset: 0, phaseOffset: 0,
})
function syntheticModel(events: SequenceEvent[]): SequenceModel {
  return {
    schema: 'pulseos.sequence/1', seq: 't', recipe: { hash: '', file: null }, pypulseqVersion: '', profile: { id: '', title: '', limits: {} },
    params: {}, duration: 0.02, loops: [], roles: [], blocks: [], events, markers: [],
    shapes: { box: { t: [0, 0.5e-3, 1e-3], value: [0.2, 1, 0.2] } }, timing: { ok: true, errors: [] },
  }
}

describe('computeTrajectory', () => {
  it('starts at zero at the excitation centre and integrates the gradient', () => {
    // A gx trapezoid before the excitation is forgotten; one after it moves k by its area.
    const traj = computeTrajectory(syntheticModel([trap('gx', 0, 10), rf(2e-3, 'excitation'), trap('gx', 4e-3, 10), adc(6e-3, 2, 1e-4)]))
    expect(traj.readouts).toHaveLength(1)
    const area = 10 * 1.1e-3 * K
    expect(Array.from(traj.readouts[0]!.kx)).toEqual([expect.closeTo(area, 6), expect.closeTo(area, 6)])
    expect(traj.readouts[0]!.ky[0]).toBe(0)
    expect(traj.is3d).toBe(false)
  })

  it('samples at the centre of each dwell interval', () => {
    // Samples at 4.1+0.05 ms (rise from 4.0 to 4.1 ms done, 0.05 ms into the flat top) and 4.15+0.1 ms.
    const traj = computeTrajectory(syntheticModel([rf(2e-3, 'excitation'), trap('gy', 4e-3, 20), adc(4.1e-3, 2, 1e-4)]))
    const ramp = 20 * 0.5e-4
    expect(traj.readouts[0]!.ky[0]).toBeCloseTo((ramp + 20 * 0.5e-4) * K, 6)
    expect(traj.readouts[0]!.ky[1]).toBeCloseTo((ramp + 20 * 1.5e-4) * K, 6)
  })

  it('negates k at a refocusing pulse and ignores other RF uses', () => {
    const traj = computeTrajectory(syntheticModel([
      rf(0, 'excitation'), trap('gx', 2e-3, 10), rf(4e-3, 'refocusing'), rf(6e-3, 'saturation'), adc(8e-3, 1, 1e-5),
    ]))
    expect(traj.readouts[0]!.kx[0]).toBeCloseTo(-10 * 1.1e-3 * K, 6)
  })

  it('flags a trajectory with kz encoding as 3D', () => {
    const traj = computeTrajectory(syntheticModel([rf(0, 'excitation'), trap('gx', 2e-3, 10), trap('gz', 2e-3, 5), adc(4e-3, 1, 1e-5)]))
    expect(traj.is3d).toBe(true)
    expect(traj.extent.kz).toBeCloseTo(5 * 1.1e-3 * K, 6)
    expect(traj.samples).toBe(1)
  })
})

function reference(target: string, params: Record<string, number>): { model: SequenceModel; kAdc: number[][] } {
  const run = spawnSync(python, [`${fixtures}kspace_reference.py`, target, JSON.stringify(params)], { cwd: `${repo}python`, encoding: 'utf8', maxBuffer: 256 << 20 })
  if (run.status !== 0) throw new Error(run.stderr)
  return JSON.parse(run.stdout) as { model: SequenceModel; kAdc: number[][] }
}

function largestError(model: SequenceModel, kAdc: number[][]): number {
  const traj = computeTrajectory(model)
  let i = 0
  let error = 0
  for (const r of traj.readouts) {
    for (let s = 0; s < r.kx.length; s++, i++) {
      for (const [axis, k] of [r.kx, r.ky, r.kz].entries()) error = Math.max(error, Math.abs(k[s]! - kAdc[axis]![i]!))
    }
  }
  expect(i).toBe(kAdc[0]!.length)
  return error
}

describe.skipIf(!existsSync(python))('agreement with pypulseq calculate_kspace', () => {
  it('matches the Cartesian gre2d trajectory', () => {
    const { model, kAdc } = reference('gre2d', { Nx: 32, Ny: 16 })
    // 1/FOV is 3.9 1/m; agreement to 0.01 1/m is well below one k-space line.
    expect(largestError(model, kAdc)).toBeLessThan(0.01)
    const traj = computeTrajectory(model)
    expect(traj.is3d).toBe(false)
    expect(traj.readouts.map(r => r.loop.line)).toEqual([...Array(16).keys()])
  }, 60_000)

  it('matches a 3D stack of spirals built from arbitrary gradients', () => {
    const { model, kAdc } = reference(`${fixtures}spiral.py`, { Nz: 4, interleaves: 4 })
    expect(largestError(model, kAdc)).toBeLessThan(1e-3)
    const traj = computeTrajectory(model)
    expect(traj.is3d).toBe(true)
    expect(traj.readouts).toHaveLength(16)
  }, 60_000)
})
