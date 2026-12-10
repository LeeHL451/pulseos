/** Pixel mapping and signal envelopes of the Simulation page. */
import { describe, expect, it } from 'vitest'
import { busiestSlice, cestMap, linePeak, mtrAsym, num, pixels, signalEnvelope, spectrumOf, spectrumTrace, voxelSpectrum, type TissueSpectra } from '../src/client/draw.ts'
import { paramChoices, phantomChoices, shownRun, targetRev, type PartArray, type SimSnapshot } from '../src/client/store.ts'
import type { SimPanelState } from '../src/routes.ts'

const array = (values: [number, number][], rows: number, cols: number): PartArray => ({ rows, cols, data: new Float32Array(values.flat()) })

describe('pixels', () => {
  const a = array([[0, 0], [3, 4], [0, 2], [-1, 0]], 2, 2)

  it('scales magnitude to the peak', () => {
    expect([...pixels(a, 'magnitude')].filter((_, i) => i % 4 === 0)).toEqual([0, 255, 102, 51])
  })

  it('masks the phase of near-zero pixels and maps -pi..pi to grey', () => {
    const p = [...pixels(a, 'phase')].filter((_, i) => i % 4 === 0)
    expect(p[0]).toBe(0)
    expect(p[2]).toBe(Math.round(255 * 0.75))
    expect(p[3]).toBe(255)
  })

  it('compresses dynamic range on the log scale', () => {
    const log = [...pixels(array([[1000, 0], [1, 0]], 1, 2), 'log')].filter((_, i) => i % 4 === 0)
    expect(log[0]).toBe(255)
    expect(log[1]).toBeGreaterThan(60)
  })
})

describe('signal', () => {
  const s = array([[1, 0], [0, 2], [3, 0], [0, 0], [0, 1], [0, 0]], 2, 3)

  it('decimates to the available width keeping maxima', () => {
    const { columns, peak } = signalEnvelope(s, 2)
    expect(peak).toBe(3)
    expect([...columns]).toEqual([3, 1])
    expect(linePeak(s, 1)).toBe(1)
    expect(num(0.000123)).toBe('1.23e-4')
    expect(num(431.68)).toBe('432')
  })
})

const set = (id: string, phantoms: string[], implicit: boolean) => ({ id, phantoms, implicit }) as SimPanelState['paramSets'][number]

const run = (id: string, rev: number, phantom = 'tubes') => ({ id, rev, phantom, engine: 'mrzero' }) as SimPanelState['runs'][number]

describe('store helpers', () => {
  const state = {
    runs: [run('a', 1), run('b', 2, 'brainweb-axial')], lastFailure: null, jobs: [], revisions: [],
    engines: [{ id: 'mrzero', launcher: 'docker', status: 'stopped', error: null, info: null, phantoms: null, defaultPhantom: 'brainweb-axial' }],
    defaults: { engine: 'mrzero', phantom: 'brainweb-axial', params: { 'brainweb-axial': 'brainweb-3t', tubes: 'tubes-3t' } }, paramSets: [],
  } as SimPanelState

  it('follows the latest run unless one is pinned', () => {
    const snap = { state, pinnedRun: null } as SimSnapshot
    expect(shownRun(snap)?.id).toBe('b')
    expect(shownRun({ ...snap, pinnedRun: 'a' })?.id).toBe('a')
  })

  it('offers the default and used phantoms before the engine has listed its own', () => {
    expect(phantomChoices(state, 'mrzero').map(p => p.id)).toEqual(['brainweb-axial', 'tubes'])
    const listed = { ...state, engines: [{ ...state.engines[0]!, phantoms: [{ id: 'x', title: 'X' }, { id: 'broken', title: 'B' }] }] } as SimPanelState
    expect(phantomChoices(listed, 'mrzero')).toEqual([{ id: 'x', title: 'X' }])
  })

  it('simulates the revision the viewer shows, else the latest; an explicit pick wins', () => {
    const withRevs = { ...state, revisions: [{ rev: 1, seq: 'gre2d', cause: '' }, { rev: 2, seq: 'gre2d', cause: '' }] } as SimPanelState
    const snap = { state: withRevs, viewerRev: 1, pick: { rev: null } } as SimSnapshot
    expect(targetRev(snap)).toBe(1)
    expect(targetRev({ ...snap, viewerRev: null })).toBe(2)
    expect(targetRev({ ...snap, pick: { ...snap.pick, rev: 2 } })).toBe(2)
  })

  it('offers sets for the phantom first, then single-entry sets, and none made for another phantom', () => {
    const sets = { ...state, paramSets: [set('a', ['tubes'], false), set('e', [], true), set('b', ['brainweb-axial'], false), set('c', ['tubes'], false)] } as SimPanelState
    expect(paramChoices(sets, 'tubes').map(s => s.id)).toEqual(['a', 'c', 'e'])
  })

  it('offers an engine\'s own default phantom before it has started', () => {
    const withBmc = { ...state, engines: [...state.engines, { ...state.engines[0]!, id: 'bmc', defaultPhantom: 'voxel' }] } as SimPanelState
    expect(phantomChoices(withBmc, 'bmc').map(p => p.id)).toEqual(['voxel'])
  })
})

describe('spectrum', () => {
  // Acquisition order is not offset order; MTRasym is undefined (NaN) at the negative offsets.
  const stored: PartArray = { rows: 3, cols: 4, data: new Float32Array([0, -2, 2, 4, 0.1, 0.5, 0.4, 0.8, 0, Number.NaN, 0.1, Number.NaN]) }
  const spectrum = spectrumOf(stored)

  it('splits the stored part into offsets, Z and MTRasym', () => {
    expect([...spectrum.offsets]).toEqual([0, -2, 2, 4])
    expect(spectrum.z[3]).toBeCloseTo(0.8)
    expect(() => spectrumOf({ rows: 2, cols: 4, data: new Float32Array(8) })).toThrow('3 rows')
  })

  it('lays Z out from the highest offset on the left, scaled from 0 to 1', () => {
    const trace = spectrumTrace(spectrum, 'z', { width: 600, height: 100 })
    expect(trace.points.map(p => p.ppm)).toEqual([4, 2, 0, -2])
    expect(trace.points.map(p => p.x)).toEqual([0, 200, 400, 600])
    expect(trace.points.map(p => Math.round(p.y))).toEqual([20, 60, 90, 50])
    expect(trace.ppm).toEqual([-2, 4])
    expect(trace.value).toEqual([0, 1])
    expect(trace.points[0]!.index).toBe(3)
  })

  it('leaves undefined MTRasym points out and scales to their own range', () => {
    const trace = spectrumTrace(spectrum, 'asym', { width: 100, height: 100 })
    expect(trace.points.map(p => p.ppm)).toEqual([2, 0])
    expect(trace.value[0]).toBeLessThan(0)
    expect(trace.value[1]).toBeGreaterThan(0.1)
    expect(spectrumTrace(spectrumOf({ rows: 3, cols: 1, data: new Float32Array([1, 0.5, Number.NaN]) }), 'asym', { width: 10, height: 10 }).points).toEqual([])
  })
})

describe('voxels of a 3D spectral run', () => {
  // Offsets -1, 0, 1 ppm; tissue a is flat 0.9 with a dip at +1, tissue b is flat 0.5.
  const spectrum = spectrumOf({ rows: 3, cols: 3, data: new Float32Array([-1, 0, 1, 0, 0, 0, 0, 0, 0]) })
  // Maps [T=2, nz=2, ny=1, nx=2]: slice 0 is (a, a+b), slice 1 is (b, nothing).
  const parts: TissueSpectra = {
    tissues: { rows: 2, cols: 3, data: new Float32Array([0.9, 0.9, 0.7, 0.5, 0.5, 0.5]) },
    maps: { rows: 2, cols: 2, shape: [2, 2, 1, 2], data: new Float32Array([1, 1, 0, 0, 0, 3, 1, 0]) },
  }

  it('mixes the tissue spectra by the voxel\'s weights', () => {
    expect([...voxelSpectrum(spectrum, parts, [0, 0, 0])!.z]).toEqual([0.9, 0.9, 0.7].map(Math.fround))
    const mixed = voxelSpectrum(spectrum, parts, [1, 0, 0])!
    expect(mixed.z[2]).toBeCloseTo((0.7 + 3 * 0.5) / 4)
    expect(mixed.asym[2]).toBeCloseTo(mixed.z[0]! - mixed.z[2]!)
    expect(Number.isNaN(mixed.asym[0]!)).toBe(true)
    expect(voxelSpectrum(spectrum, parts, [1, 0, 1])).toBeUndefined()
  })

  it('maps one slice at one offset, leaving empty voxels out', () => {
    const map = cestMap(spectrum, parts, 0, 2, 'z')
    expect(map.nx).toBe(2)
    expect(map.values[0]).toBeCloseTo(0.7)
    expect(map.values[1]).toBeCloseTo(0.55)
    expect(Number.isNaN(cestMap(spectrum, parts, 1, 2, 'z').values[1]!)).toBe(true)
    expect(cestMap(spectrum, parts, 0, 2, 'asym').values[0]).toBeCloseTo(0.2)
  })

  it('starts on the slice with the most weight in the chosen tissues', () => {
    expect(busiestSlice(parts, [0])).toBe(0)
    expect(busiestSlice(parts, [])).toBe(0)
    expect(busiestSlice({ ...parts, maps: { ...parts.maps, data: new Float32Array([0, 0, 1, 0, 0, 0, 1, 0]) } }, [1])).toBe(1)
  })

  it('computes MTRasym where the mirrored offset was measured', () => {
    const asym = mtrAsym(new Float32Array([-2, 0, 2, 3]), new Float32Array([0.8, 0.1, 0.7, 0.9]))
    expect(asym[2]).toBeCloseTo(0.1)
    expect(asym[1]).toBe(0)
    expect(Number.isNaN(asym[3]!)).toBe(true)
  })
})
