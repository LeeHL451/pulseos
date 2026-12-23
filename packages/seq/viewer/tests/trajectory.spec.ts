/** Trajectory plot geometry: camera fit, pan, zoom, rotation, focus, stepping, hit testing and play mode. */
import { describe, expect, it } from 'vitest'
import type { ReadoutTrajectory, Trajectory } from '@pulseos/seq-protocol'
import {
  fitCamera, focusedReadouts, fromScreen, hitReadout, pan, playReadouts, project, reveal, rotate, stepReadout, tickStep, toScreen, zoomAt,
} from '../src/client/trajectory-view.ts'

const size = { width: 400, height: 200 }

function readout(line: number, points: [number, number, number][]): ReadoutTrajectory {
  return {
    id: `gre2d:readout.adc@slice=0,line=${line}`, role: 'readout', name: 'adc', loop: { slice: 0, line }, t0: 0, dwell: 1e-5,
    kx: Float64Array.from(points.map(p => p[0])), ky: Float64Array.from(points.map(p => p[1])), kz: Float64Array.from(points.map(p => p[2])),
  }
}
const trajectory: Trajectory = {
  readouts: [readout(0, [[-100, -50, 0], [0, -50, 0], [100, -50, 0]]), readout(1, [[-100, 0, 0], [0, 0, 0], [100, 0, 0]]), readout(2, [[-100, 50, 10], [100, 50, 10]])],
  extent: { kx: 100, ky: 50, kz: 10 },
  samples: 8,
  is3d: true,
}

describe('camera', () => {
  it('fits the in-plane extent in 2D and the bounding sphere in 3D', () => {
    const flat = fitCamera(trajectory, size, '2d')
    expect(flat).toMatchObject({ mode: '2d', cx: 0, cy: 0, yaw: 0, pitch: 0 })
    expect(flat.scale).toBeCloseTo(0.9 * 100 / 100)
    const solid = fitCamera(trajectory, size, '3d')
    expect(solid.scale).toBeCloseTo(0.9 * 100 / Math.hypot(100, 50, 10))
    expect(solid.pitch).not.toBe(0)
  })

  it('zooms around the pointer, keeping the point under it fixed', () => {
    const camera = fitCamera(trajectory, size, '2d')
    const before = fromScreen(camera, size, 300, 40)
    const zoomed = zoomAt(camera, size, 2, 300, 40)
    expect(zoomed.scale).toBeCloseTo(camera.scale * 2)
    const after = fromScreen(zoomed, size, 300, 40)
    expect(after.u).toBeCloseTo(before.u)
    expect(after.v).toBeCloseTo(before.v)
  })

  it('pans so the content follows the pointer', () => {
    const camera = fitCamera(trajectory, size, '2d')
    const origin = toScreen(camera, size, 0, 0)
    const moved = pan(camera, 30, -20)
    const shifted = toScreen(moved, size, 0, 0)
    expect(shifted.x - origin.x).toBeCloseTo(30)
    expect(shifted.y - origin.y).toBeCloseTo(-20)
  })

  it('rotates only in 3D, with pitch held within ±90°', () => {
    const flat = fitCamera(trajectory, size, '2d')
    expect(rotate(flat, 50, 50)).toBe(flat)
    const solid = { ...fitCamera(trajectory, size, '3d'), yaw: 0, pitch: 0 }
    const turned = rotate(solid, 100, 0)
    expect(turned.yaw).toBeCloseTo(1)
    expect(rotate(solid, 0, 10_000).pitch).toBeCloseTo(Math.PI / 2)
    expect(rotate(solid, 0, -10_000).pitch).toBeCloseTo(-Math.PI / 2)
  })

  it('projects like the 2D view when looking down kz, and shows kz when tilted', () => {
    const top = { ...fitCamera(trajectory, size, '3d'), yaw: 0, pitch: 0 }
    expect(project(top, 3, 4, 5)).toMatchObject({ u: 3, v: 4, depth: 5 })
    const side = { ...top, pitch: -Math.PI / 2 }
    const p = project(side, 3, 4, 5)
    expect(p.u).toBeCloseTo(3)
    expect(p.v).toBeCloseTo(5)
    expect(project(fitCamera(trajectory, size, '2d'), 3, 4, 5)).toEqual({ u: 3, v: 4, depth: 0 })
  })

  it('picks a tick step from 1-2-5', () => {
    expect(tickStep(250, 5)).toBe(50)
    expect(tickStep(1, 4)).toBe(0.5)
  })
})

describe('readout focus', () => {
  it('highlights one instance, every instance of the role, or the readouts of a block', () => {
    expect(focusedReadouts(trajectory, 'gre2d:readout.adc@slice=0,line=1')).toEqual([1])
    expect(focusedReadouts(trajectory, 'gre2d:readout.adc')).toEqual([0, 1, 2])
    expect(focusedReadouts(trajectory, 'gre2d:readout@slice=0,line=2')).toEqual([2])
    expect(focusedReadouts(trajectory, 'gre2d:excitation.rf')).toEqual([])
    expect(focusedReadouts(trajectory, null)).toEqual([])
  })

  it('steps to the neighbouring readout and stops at the ends', () => {
    expect(stepReadout(trajectory, 'gre2d:readout.adc@slice=0,line=1', 1)).toBe('gre2d:readout.adc@slice=0,line=2')
    expect(stepReadout(trajectory, 'gre2d:readout.adc@slice=0,line=2', 1)).toBe('gre2d:readout.adc@slice=0,line=2')
    expect(stepReadout(trajectory, 'gre2d:readout.adc@slice=0,line=0', -1)).toBe('gre2d:readout.adc@slice=0,line=0')
    expect(stepReadout(trajectory, null, 1)).toBe('gre2d:readout.adc@slice=0,line=0')
    expect(stepReadout(trajectory, null, -1)).toBe('gre2d:readout.adc@slice=0,line=2')
    expect(stepReadout(trajectory, 'gre2d:readout.adc', 1)).toBe('gre2d:readout.adc@slice=0,line=0')
    expect(stepReadout(trajectory, 'gre2d:readout.adc', -1)).toBe('gre2d:readout.adc@slice=0,line=2')
  })

  it('hits the readout nearest the pointer within the radius', () => {
    const camera = fitCamera(trajectory, size, '2d')
    const centre = toScreen(camera, size, 0, 0)
    expect(hitReadout(trajectory, camera, size, centre.x + 2, centre.y)).toEqual({ readout: 1, sample: 1 })
    expect(hitReadout(trajectory, camera, size, centre.x, centre.y + 25)).toBeNull()
  })
})

describe('play mode', () => {
  it('plays the focused readouts, or all of them without a focus or with the all scope', () => {
    expect(playReadouts(trajectory, 'gre2d:readout.adc@slice=0,line=1', 'focused')).toEqual([1])
    expect(playReadouts(trajectory, 'gre2d:readout.adc@slice=0,line=1', 'all')).toEqual([0, 1, 2])
    expect(playReadouts(trajectory, null, 'focused')).toEqual([0, 1, 2])
  })

  it('reveals readouts one after another and reports the last revealed sample', () => {
    expect(reveal(trajectory.readouts, [0, 1, 2], 0)).toEqual({ shown: new Map([[0, 0], [1, 0], [2, 0]]), current: null })
    expect(reveal(trajectory.readouts, [0, 1, 2], 4.7)).toEqual({ shown: new Map([[0, 3], [1, 1], [2, 0]]), current: { readout: 1, sample: 0 } })
    expect(reveal(trajectory.readouts, [0, 1, 2], 99)).toEqual({ shown: new Map([[0, 3], [1, 3], [2, 2]]), current: { readout: 2, sample: 1 } })
    expect(reveal(trajectory.readouts, [1], 2)).toEqual({ shown: new Map([[1, 2]]), current: { readout: 1, sample: 1 } })
  })
})
