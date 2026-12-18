/** Geometry of the three-pane view: planes, pixel mapping, the planned region and its drags, result stacks. */
import { describe, expect, it } from 'vitest'
import { complexValues, sliceOf } from '../src/client/draw.ts'
import {
  autoWindow, dragPrescription, dragWindow, fromPixel, hitRegion, paneLayout, planeOf, previewSlabs, regionOf, slicePositions, stackCursor, stackVolume, stepNormal, toPixel,
  voxelCentre, voxelIndex, windowed, type Prescription, type Region, type Volume,
} from '../src/client/ortho.ts'

/** 4 x 3 x 2 voxels of 2 x 4 x 10 mm; every voxel holds its own index (z * 12 + y * 4 + x). */
const volume: Volume = { dims: [4, 3, 2], voxel: [2, 4, 10], centre: [0, 0, 0], data: Float32Array.from({ length: 24 }, (_, i) => i) }

describe('volume axes', () => {
  it('index voxels from the low end, clamped, and centre them', () => {
    expect(voxelIndex(volume, 0, -3.9)).toBe(0)
    expect(voxelIndex(volume, 0, 0)).toBe(2)
    expect(voxelIndex(volume, 0, 99)).toBe(3)
    expect(voxelCentre(volume, 2, 1)).toBe(5)
    expect(voxelCentre({ ...volume, centre: [0, 0, 30] }, 2, 0)).toBe(25)
  })

  it('step one voxel along a pane normal and stay inside', () => {
    expect(stepNormal(volume, 'axial', [0, 0, -5], 1)).toEqual([0, 0, 5])
    expect(stepNormal(volume, 'axial', [0, 0, 5], 1)).toEqual([0, 0, 5])
    expect(stepNormal(volume, 'sagittal', [-3, 0, 0], 2)).toEqual([1, 0, 0])
  })
})

describe('planes', () => {
  it('take the voxels of the cursor plane with row 0 the highest v', () => {
    const axial = planeOf(volume, 'axial', [0, 0, 5])
    expect([axial.width, axial.height]).toEqual([4, 3])
    expect([...axial.values]).toEqual([20, 21, 22, 23, 16, 17, 18, 19, 12, 13, 14, 15])
    const coronal = planeOf(volume, 'coronal', [0, -5, 0])
    expect([...coronal.values]).toEqual([12, 13, 14, 15, 0, 1, 2, 3])
    const sagittal = planeOf(volume, 'sagittal', [3, 0, 0])
    expect([sagittal.width, sagittal.height]).toEqual([3, 2])
    expect([...sagittal.values]).toEqual([15, 19, 23, 3, 7, 11])
  })

  it('are empty outside the volume along the normal', () => {
    expect([...planeOf(volume, 'axial', [0, 0, 11]).values].every(Number.isNaN)).toBe(true)
  })

  it('map through a window, NaN transparent', () => {
    expect([...windowed(Float32Array.of(0, 5, 10, Number.NaN, 20), [0, 10])]).toEqual([0, 0, 0, 255, 128, 128, 128, 255, 255, 255, 255, 255, 0, 0, 0, 0, 255, 255, 255, 255])
  })

  it('auto-window from the lowest value to the 99.5th percentile, and drag it', () => {
    const data = Float32Array.from({ length: 1000 }, (_, i) => (i === 999 ? 1e6 : i))
    expect(autoWindow(data)).toEqual([0, 995])
    expect(autoWindow(Float32Array.of(Number.NaN))).toEqual([0, 1])
    const [low, high] = dragWindow([0, 300], [0, 300], 30, 0)
    expect(high - low).toBeCloseTo(330)
    expect(dragWindow([0, 300], [0, 300], 0, 30)).toEqual([30, 330])
  })
})

describe('pane layout', () => {
  it('keeps the physical aspect, centred, and maps pixels both ways', () => {
    // Sagittal: u = y (12 mm), v = z (20 mm), in a 100 x 100 box: 5 px per mm, 60 x 100 px.
    const layout = paneLayout(volume, 'sagittal', { width: 100, height: 100 })
    expect(layout).toMatchObject({ scale: 5, width: 60, height: 100, x0: 20, y0: 0 })
    expect(toPixel(layout, [-6, 10])).toEqual({ x: 20, y: 0 })
    expect(fromPixel(layout, { x: 50, y: 50 })).toEqual([0, 0])
  })
})

const bounds: Region = { min: [-100, -100, -50], max: [100, 100, 50] }
const base: Prescription = { orientation: 'axial', position: 0, fov: [100, 60], offset: [10, 0], slices: 3, spacing: 5, thickness: 2 }

describe('planned region', () => {
  it('spans the fov around the offset and the stack along the normal', () => {
    expect(slicePositions(base)).toEqual([-5, 0, 5])
    expect(regionOf(base)).toEqual({ min: [-40, -30, -6], max: [60, 30, 6] })
    expect(regionOf({ ...base, orientation: 'sagittal' })).toEqual({ min: [-6, -40, -30], max: [6, 60, 30] })
  })

  it('is grabbed by its edges, corners and inside', () => {
    const layout = paneLayout({ dims: [200, 200, 100], voxel: [1, 1, 1], centre: [0, 0, 0], data: new Float32Array(0) }, 'axial', { width: 200, height: 200 })
    const region = regionOf(base)
    expect(hitRegion(layout, region, { x: 60, y: 100 })).toEqual({ left: true })
    expect(hitRegion(layout, region, { x: 160, y: 70 })).toEqual({ right: true, top: true })
    expect(hitRegion(layout, region, { x: 100, y: 100 })).toBe('move')
    expect(hitRegion(layout, region, { x: 10, y: 10 })).toBeUndefined()
  })

  it('moves in the pane plane and stays inside the phantom', () => {
    const moved = dragPrescription(base, 'axial', 'move', [20, -10], bounds)
    expect(moved).toMatchObject({ offset: [30, -10], position: 0, fov: [100, 60], slices: 3 })
    expect(dragPrescription(base, 'coronal', 'move', [0, 100], bounds)).toMatchObject({ position: 44, offset: [10, 0] })
    expect(dragPrescription(base, 'axial', 'move', [500, 0], bounds).offset).toEqual([50, 0])
  })

  it('resizes the fov from one edge, keeping the other', () => {
    const wider = dragPrescription(base, 'axial', { right: true }, [20, 0], bounds)
    expect(wider).toMatchObject({ fov: [120, 60], offset: [20, 0] })
    expect(dragPrescription(base, 'axial', { left: true }, [500, 0], bounds).fov[0]).toBe(1)
  })

  it('shows the sampled planes and even-sized crop, including a shifted edge', () => {
    const scout: Volume = { ...volume, dims: [12, 12, 4], voxel: [200 / 12, 200 / 12, 20] }
    const plan = { ...base, thickness: 20, spacing: 20, offset: [80, -25] as [number, number] }
    const preview = previewSlabs(plan, scout)
    expect(preview.positions).toEqual([-10, 10, 30])
    expect(preview.region.min[0]).toBeCloseTo(0)
    expect(preview.region.max[0]).toBeCloseTo(100)
    expect(preview.region.min[1]).toBeCloseTo(-200 / 3)
    expect(previewSlabs({ ...plan, spacing: 1 }, scout).warning).toContain('same voxel')
    expect(previewSlabs({ ...plan, spacing: 60 }, scout).warning).toContain('outside')
  })

  it('keeps the opposite face fixed when the drag ends between slices or by the phantom edge', () => {
    const resized = dragPrescription(base, 'coronal', { top: true }, [0, 8], bounds)
    expect(regionOf(resized).min[2]).toBe(-6)
    expect(regionOf(resized).max[2]).toBe(16)
    const edge = dragPrescription(base, 'coronal', { bottom: true }, [0, -100], bounds)
    expect(regionOf(edge).max[2]).toBe(6)
    expect(regionOf(edge).min[2]).toBe(-46)
  })

  it('adds slices at the same spacing when an edge along the normal is dragged', () => {
    const more = dragPrescription(base, 'coronal', { top: true }, [0, 10], bounds)
    expect(more).toMatchObject({ slices: 5, spacing: 5 })
    expect(dragPrescription(base, 'coronal', { bottom: true }, [0, 50], bounds).slices).toBe(1)
  })
})

describe('result stacks', () => {
  it('place each slice image in world axes where the engine cut it', () => {
    // Two coronal slices of 2 x 3 pixels (u = x, v = z), 20 mm FOV along u and 30 mm along v, at y = -5 and +5 mm.
    const stack = Float32Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12)
    const vol = stackVolume(stack, 2, { slice: { orientation: 'coronal', position: 0, thickness: 2, spacing: 10, offset: [4, -6] }, grid: { nx: 2, ny: 3, fov: [0.02, 0.03] } })
    expect(vol.dims).toEqual([2, 2, 3])
    expect(vol.voxel).toEqual([10, 10, 10])
    expect(vol.centre).toEqual([4, 0, -6])
    // Coronal plane of the first slice, row 0 the top (+z): the stored rows as they are.
    expect([...planeOf(vol, 'coronal', [0, -5, 0]).values]).toEqual([1, 2, 3, 4, 5, 6])
    expect([...planeOf(vol, 'coronal', [0, 5, 0]).values]).toEqual([7, 8, 9, 10, 11, 12])
  })

  it('uses the applied positions for uneven steps, midpoints and off-centre selections', () => {
    const geometry = {
      slice: { orientation: 'axial' as const, position: 0, thickness: 2, spacing: 3, positions: [-5, -1, 1, 5], offset: [40, -60] as [number, number] },
      grid: { nx: 1, ny: 1, fov: [0.02, 0.03] as [number, number] },
    }
    const vol = stackVolume(Float32Array.of(1, 2, 3, 4), 4, geometry)
    const at = stackCursor(geometry, [50, 0, 1])
    expect(at).toEqual([40, -60, 1])
    expect(stepNormal(vol, 'axial', at, -1)).toEqual([40, -60, -1])
    expect(voxelIndex(vol, 2, 0)).toBe(2)
    expect(planeOf(vol, 'axial', stackCursor(geometry, null)).values[0]).toBe(3)
  })

  it('slice stacked parts and turn complex values into magnitude or masked phase', () => {
    const part = { rows: 2, cols: 1, shape: [2, 1, 1], data: Float32Array.of(3, 4, 0, -1) }
    expect([...sliceOf(part, 1).data]).toEqual([0, -1])
    expect(sliceOf({ rows: 1, cols: 1, data: Float32Array.of(1, 1) }, 3).rows).toBe(1)
    expect([...complexValues(Float32Array.of(3, 4, 0, 0.1), false)]).toEqual([5, Math.fround(0.1)])
    const phase = complexValues(Float32Array.of(0, 2, 0, 0.01), true)
    expect(phase[0]).toBeCloseTo(Math.PI / 2)
    expect(Number.isNaN(phase[1])).toBe(true)
  })
})
