/** The request the panel sends: the run route's query for the picks, and for a retry of a recorded run. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NO_SLICE, picksOf, prescriptionOf, SimStore, slicePicks } from '../src/client/store.ts'

let posted: URL[]

beforeEach(() => {
  posted = []
  vi.stubGlobal('document', { baseURI: 'http://host/' })
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posted.push(new URL(input))
      return Promise.resolve(new Response(JSON.stringify({ id: 'j1' }), { status: 202 }))
    }
    return Promise.resolve(new Response(JSON.stringify({ runs: [], lastFailure: null, jobs: [], engines: [], revisions: [], defaults: { engine: 'fake', phantom: 'brain-cest', params: {} }, paramSets: [] })))
  })
})
afterEach(() => { vi.unstubAllGlobals() })

describe('simulate', () => {
  it('reads the queued job even when an older poll is still in flight after the POST', async () => {
    const store = new SimStore('s1')
    const stale = Promise.withResolvers<Response>()
    const fetch = vi.spyOn(globalThis, 'fetch')
    fetch.mockImplementationOnce(() => stale.promise)
    const poll = store.refresh()
    const submitted = store.simulate()
    await Promise.resolve()
    stale.resolve(new Response(JSON.stringify({ jobs: [], engines: [], runs: [], revisions: [] })))
    await Promise.all([poll, submitted])
    expect(fetch.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'POST', 'GET'])
    store.dispose()
  })

  it('sends no slice values until they are picked', async () => {
    const store = new SimStore('s1')
    await store.simulate()
    expect([...posted[0]!.searchParams.keys()]).toEqual(['sessionId'])
  })

  it('sends the picked slice, orientation and FOV', async () => {
    const store = new SimStore('s1')
    store.setPick({ phantom: 'brain-cest', slice: -12.5, orientation: 'sagittal', fov: [120, 120] })
    await store.simulate()
    expect(Object.fromEntries(posted[0]!.searchParams)).toEqual({ sessionId: 's1', phantom: 'brain-cest', slice: '-12.5', orientation: 'sagittal', fov: '120' })
  })

  it('sends a slice position of 0, which is a pick and not the default', async () => {
    const store = new SimStore('s1')
    store.setPick({ slice: 0 })
    await store.simulate()
    expect(posted[0]!.searchParams.get('slice')).toBe('0')
  })

  it('re-runs a record with its own settings, not the current picks', async () => {
    const store = new SimStore('s1')
    store.setPick({ slice: 5, orientation: 'coronal', fov: [90, 90] })
    await store.simulate({ rev: 2, phantom: 'brain-cest', ...slicePicks({ slice: -3, orientation: 'sagittal' }) })
    expect(Object.fromEntries(posted[0]!.searchParams)).toEqual({ sessionId: 's1', rev: '2', phantom: 'brain-cest', slice: '-3', orientation: 'sagittal' })
    await store.simulate({ ...slicePicks({}) })
    expect([...posted[1]!.searchParams.keys()]).toEqual(['sessionId'])
  })

  it('goes back to the engine defaults when the picks are reset', async () => {
    const store = new SimStore('s1')
    store.setPick({ slice: 5, orientation: 'coronal', fov: [90, 90] })
    store.setPick({ phantom: 'tubes', ...NO_SLICE })
    await store.simulate()
    expect(Object.fromEntries(posted[0]!.searchParams)).toEqual({ sessionId: 's1', phantom: 'tubes' })
  })
})

describe('slice stacks and regions', () => {
  it('sends a rectangular FOV, its offset, and the stack', async () => {
    const store = new SimStore('s1')
    store.setPick({ fov: [120, 80], offset: [10, -4.5], slices: 5, spacing: 3 })
    await store.simulate()
    expect(Object.fromEntries(posted[0]!.searchParams)).toEqual({ sessionId: 's1', fov: '120,80', offset: '10,-4.5', slices: '5', spacing: '3' })
  })

  it('leaves out a centred offset, one slice and the spacing of one slice', async () => {
    const store = new SimStore('s1')
    store.setPick({ offset: [0, 0], slices: 1, spacing: 3 })
    await store.simulate()
    expect([...posted[0]!.searchParams.keys()]).toEqual(['sessionId'])
  })

  it('re-runs a stack with the settings it had', async () => {
    const store = new SimStore('s1')
    await store.simulate({ ...slicePicks({ fov: 90, offset: [5, 5], slices: 3, spacing: 4 }) })
    expect(Object.fromEntries(posted[0]!.searchParams)).toEqual({ sessionId: 's1', fov: '90', offset: '5,5', slices: '3', spacing: '4' })
  })

  const phantom = { dims: [108, 108, 90] as [number, number, number], fov: [0.216, 0.216, 0.18] as [number, number, number] }
  const centres = { axial: -11, coronal: 3, sagittal: 1 }

  it('fills the defaults in from the phantom and the engine centres', () => {
    expect(prescriptionOf(NO_SLICE, phantom, centres)).toEqual({ orientation: 'axial', position: -11, fov: [216, 216], offset: [0, 0], slices: 1, spacing: 2, thickness: 2 })
    expect(prescriptionOf({ ...NO_SLICE, orientation: 'sagittal', slices: 4 }, phantom, centres)).toMatchObject({ position: 1, fov: [216, 180], slices: 4, spacing: 2 })
  })

  it('turns a prescription back into picks, defaults as null', () => {
    expect(picksOf(prescriptionOf(NO_SLICE, phantom, centres), phantom, centres)).toEqual(NO_SLICE)
    const dragged = { ...prescriptionOf(NO_SLICE, phantom, centres), position: -20.04, fov: [100.06, 216] as [number, number], offset: [12.02, 0] as [number, number], slices: 3, spacing: 4 }
    expect(picksOf(dragged, phantom, centres)).toEqual({ orientation: null, slice: -20, fov: [100.1, 216], offset: [12, 0], slices: 3, spacing: 4 })
  })
})
