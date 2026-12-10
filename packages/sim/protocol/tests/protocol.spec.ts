/** The pulseos.sim/1 reply checks and [[sim:...]] tokens. */
import { describe, expect, it } from 'vitest'
import { decodePart, findSimReferences, formatSimReference, isPartInfo, isResultKey, parseEngineInfo, parsePhantoms, parseSimParams, parseSimulateReply } from '../src/index.ts'

const key = 'a'.repeat(64)
const part = (file: string) => ({ file, shape: [2, 2], dtype: 'complex64' })
const reply = {
  resultKey: key,
  parts: { image: part('image.c64'), kspace: part('kspace.c64'), signal: part('signal.c64') },
  stats: { signalPeak: 1, tissueMeans: {} },
  grid: { nx: 2, ny: 2 },
}
const spectrum = {
  resultKey: key, kind: 'spectrum',
  parts: { spectrum: { file: 'spectrum.f32', shape: [3, 5], dtype: 'float32' } },
  spectrum: { points: 5, min: { ppm: 0, z: 0.01 }, markers: [] },
}

describe('pulseos.sim/1 replies', () => {
  it('accepts a well-formed simulate reply and fills optional fields', () => {
    expect(parseSimulateReply(reply)).toMatchObject({ resultKey: key, warnings: [], device: 'unknown' })
  })

  it('keeps the parameters an engine reports and rejects malformed ones', () => {
    const params = { set: 's', hash: `sha256:${'a'.repeat(64)}`, tissues: { gm: { entry: 'e', t1: 1.3, t2: 0.1, pd: 0.8 } } }
    expect(parseSimulateReply({ ...reply, params }).params).toEqual(params)
    expect(parseSimulateReply(reply).params).toBeUndefined()
    expect(() => parseSimulateReply({ ...reply, params: { ...params, tissues: { gm: { entry: 'e' } } } })).toThrow('params for tissue "gm"')
  })

  it('rejects replies that could escape the result directory or lack parts', () => {
    expect(() => parseSimulateReply({ ...reply, resultKey: '../etc' })).toThrow('resultKey')
    expect(() => parseSimulateReply({ ...reply, parts: { ...reply.parts, image: part('../x.c64') } })).toThrow('"image"')
    expect(() => parseSimulateReply({ ...reply, parts: { image: part('image.c64') } })).toThrow('"kspace"')
    expect(() => parseSimulateReply(undefined)).toThrow('no structured content')
  })

  it('accepts a spectrum reply, which has one float32 part and a summary instead of stats and grid', () => {
    expect(parseSimulateReply(spectrum)).toMatchObject({ kind: 'spectrum', warnings: [] })
    expect(() => parseSimulateReply({ ...spectrum, spectrum: undefined })).toThrow('spectrum summary')
    expect(() => parseSimulateReply({ ...spectrum, parts: reply.parts })).toThrow('"spectrum"')
    expect(() => parseSimulateReply({ ...spectrum, parts: { spectrum: { file: 'spectrum.f32', shape: [3, 4], dtype: 'float32' } } })).toThrow('does not match')
  })

  it('accepts tissue spectra and maps only together, with their tissue names and matching shapes', () => {
    const tissues = { file: 'tissues.f32', shape: [2, 5], dtype: 'float32' }
    const maps = { file: 'maps.f32', shape: [2, 3, 4, 4], dtype: 'float32' }
    const brain = { ...spectrum, parts: { ...spectrum.parts, tissues, maps }, spectrum: { ...spectrum.spectrum, tissues: ['gm', 'wm'], meanOf: ['gm', 'wm'] } }
    expect(parseSimulateReply(brain)).toMatchObject({ kind: 'spectrum' })
    expect(() => parseSimulateReply({ ...brain, parts: { ...spectrum.parts, tissues } })).toThrow('both parts')
    expect(() => parseSimulateReply({ ...brain, spectrum: spectrum.spectrum })).toThrow('both parts')
    expect(() => parseSimulateReply({ ...brain, parts: { ...brain.parts, tissues: { ...tissues, shape: [3, 5] } } })).toThrow('tissues part')
    expect(() => parseSimulateReply({ ...brain, parts: { ...brain.parts, maps: { ...maps, shape: [2, 16] } } })).toThrow('maps part')
    expect(() => parseSimulateReply({ ...reply, kind: 'movie' })).toThrow('unknown result kind')
  })

  it('accepts only plain part files whose extension matches the element type', () => {
    expect(isPartInfo({ file: 'spectrum.f32', shape: [3, 5], dtype: 'float32' })).toBe(true)
    expect(isPartInfo({ file: 'spectrum.c64', shape: [3, 5], dtype: 'float32' })).toBe(false)
    expect(isPartInfo({ file: '../spectrum.f32', shape: [3, 5], dtype: 'float32' })).toBe(false)
    expect(isPartInfo({ file: 'image.c64', shape: [2, -1], dtype: 'complex64' })).toBe(false)
  })

  it('checks engine info and phantom lists', () => {
    expect(() => parseEngineInfo({ protocol: 'other/1', engine: 'x', engineVersion: '1' })).toThrow('expected pulseos.sim/1')
    expect(parseEngineInfo({ protocol: 'pulseos.sim/1', engine: 'x', engineVersion: '1' }).engine).toBe('x')
    expect(() => parsePhantoms({ phantoms: [{ id: 'a' }] })).toThrow('without id or hash')
  })

  it('validates result keys and decodes parts', () => {
    expect(isResultKey(key)).toBe(true)
    expect(isResultKey(key.toUpperCase())).toBe(false)
    expect(decodePart(new Float32Array(8).buffer, { shape: [2, 2], dtype: 'complex64' })).toHaveLength(8)
    expect(() => decodePart(new Float32Array(6).buffer, { shape: [2, 2], dtype: 'complex64' })).toThrow('expected 32')
    expect(decodePart(new Float32Array(15).buffer, { shape: [3, 5], dtype: 'float32' })).toHaveLength(15)
    expect(() => decodePart(new Float32Array(15).buffer, { shape: [3, 5], dtype: 'complex64' })).toThrow('expected 120')
  })
})

describe('[[sim:...]] references', () => {
  it('finds and formats tokens', () => {
    const tokens = findSimReferences('compare [[sim:r3/brainweb-axial]] with [[sim:r4/tubes@mrzero]]; not [[sim:3/tubes]]')
    expect(tokens.map(t => [t.rev, t.phantom, t.engine])).toEqual([[3, 'brainweb-axial', null], [4, 'tubes', 'mrzero']])
    expect(formatSimReference(3, 'tubes')).toBe('[[sim:r3/tubes]]')
    expect(formatSimReference(3, 'tubes', 'koma')).toBe('[[sim:r3/tubes@koma]]')
  })
})

describe('simulation parameters', () => {
  const params = { set: 'brainweb-3t', hash: `sha256:${'b'.repeat(64)}`, tissues: { '*': { id: 'x', yaml: 'water_pool: {f: 1, t1: 1, t2: 0.1}\n' } } }

  it('accepts resolved parameters', () => {
    expect(parseSimParams(params)).toEqual(params)
  })

  it('names the first malformed field', () => {
    expect(() => parseSimParams(undefined)).toThrow('params must be an object')
    expect(() => parseSimParams({ ...params, set: '' })).toThrow('params.set')
    expect(() => parseSimParams({ ...params, hash: 'abc' })).toThrow('params.hash')
    expect(() => parseSimParams({ ...params, tissues: { gm: { id: 'x' } } })).toThrow('params.tissues["gm"]')
  })
})
