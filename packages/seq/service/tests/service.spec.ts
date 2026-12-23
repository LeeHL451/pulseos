/** Model store addressing and the session-record fold. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Sequence-list methods append plugin records; route them to the stub session below.
vi.mock('@deepseek-ai/dsh-session', async (importOriginal) => ({
  ...await importOriginal<typeof import('@deepseek-ai/dsh-session')>(),
  appendPluginRecord: (session: { append(event: { type: string; data: unknown }): void }, type: string, data: unknown) => { session.append({ type, data }) },
}))
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { RevisionRecord, SequenceModel } from '@pulseos/seq-protocol'
import { applyRecord, ModelUnavailableError, PulseSeqService, slug, type SessionSequences } from '../src/index.ts'
import { ModelStore, sha256 } from '../src/store.ts'

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true }))) })

const model = { schema: 'pulseos.sequence/1', seq: 'gre2d', duration: 1 } as unknown as SequenceModel

describe('ModelStore', () => {
  it('stores by content address and reads back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulseos-store-'))
    dirs.push(dir)
    const store = new ModelStore(dir, 2)
    const hash = await store.put(model, new Uint8Array([1, 2, 3]))
    expect(hash).toBe(sha256(JSON.stringify(model)))
    expect(await new ModelStore(dir, 2).get(hash)).toEqual(model)
    await expect(store.get(sha256('other'))).rejects.toBeInstanceOf(ModelUnavailableError)
    await expect(store.get('not-a-hash')).rejects.toBeInstanceOf(ModelUnavailableError)
  })

  it('rejects a stored model whose content does not match its address', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulseos-store-'))
    dirs.push(dir)
    const hash = await new ModelStore(dir, 2).put(model, null)
    await writeFile(join(dir, 'models', `${hash.slice(7)}.json`), '{"tampered":true}')
    await expect(new ModelStore(dir, 2).get(hash)).rejects.toThrow('does not match')
  })
})

const record = (type: string, data: unknown, seq: number) => ({ type, data, seq, time: 0, ignorable: true }) as unknown as SessionEvent

const fold = (records: [string, unknown][]) => records.reduce((state, [type, data], i) => applyRecord(state, record(type, data, i + 1)), empty)
const empty: SessionSequences = { recipes: {}, sequences: { main: { id: 'main', title: null, revisions: [], lastFailure: null } }, order: ['main'], active: 'main', profileId: null }

describe('applyRecord', () => {
  it('folds recipe, revision and failure records and ignores other events', () => {
    let state = applyRecord(empty, record('plugin:pulseos/recipe', { recipeHash: 'h1', source: 'x' }, 1))
    state = applyRecord(state, record('plugin:pulseos/revision', { rev: 1 } as RevisionRecord, 2))
    state = applyRecord(state, record('plugin:pulseos/build-failed', { cause: 'c', error: { kind: 'build', message: 'm', line: 3 } }, 3))
    expect(Object.keys(state.recipes)).toEqual(['h1'])
    expect(state.sequences.main!.revisions.map(r => r.rev)).toEqual([1])
    expect(state.sequences.main!.lastFailure).toMatchObject({ afterRev: 1, error: { line: 3 } })
    const unrelated = { type: 'turn/start', data: {}, seq: 4, time: 0 } as unknown as SessionEvent
    expect(applyRecord(state, unrelated)).toBe(state)
    expect(applyRecord(state, { ...record('plugin:other/x', {}, 5) })).toBe(state)
  })

  it('folds profile selections; the latest one wins', () => {
    let state = applyRecord(empty, record('plugin:pulseos/profile', { id: 'Prisma-XR_128Rx_MNO', author: 'user' }, 1))
    expect(state.profileId).toBe('Prisma-XR_128Rx_MNO')
    state = applyRecord(state, record('plugin:pulseos/revision', { rev: 1 } as RevisionRecord, 2))
    state = applyRecord(state, record('plugin:pulseos/profile', { id: 'generic', author: 'user' }, 3))
    expect(state.profileId).toBe('generic')
    expect(state.sequences.main!.revisions.map(r => r.rev)).toEqual([1])
  })

  it('loads a log written before multi-sequence sessions as the default sequence', () => {
    const state = fold([
      ['plugin:pulseos/recipe', { recipeHash: 'h1', source: 'x' }],
      ['plugin:pulseos/revision', { rev: 1, seq: 'gre2d' }],
      ['plugin:pulseos/revision', { rev: 2, seq: 'gre2d' }],
    ])
    expect(state.order).toEqual(['main'])
    expect(state.active).toBe('main')
    expect(state.sequences.main!.revisions.map(r => r.rev)).toEqual([1, 2])
  })

  it('keeps one revision history per sequence and follows create, select, rename and delete', () => {
    let state = fold([
      ['plugin:pulseos/revision', { rev: 1, seq: 'gre2d' }],
      ['plugin:pulseos/sequence', { op: 'create', id: 'fast', title: 'Fast', author: 'user' }],
      ['plugin:pulseos/revision', { sequence: 'fast', rev: 1, seq: 'gre2d' }],
      ['plugin:pulseos/build-failed', { sequence: 'fast', cause: 'c', error: { kind: 'build', message: 'm', line: null } }],
    ])
    expect(state.order).toEqual(['main', 'fast'])
    expect(state.active).toBe('fast')
    expect(state.sequences.fast).toMatchObject({ title: 'Fast', lastFailure: { afterRev: 1 } })
    expect(state.sequences.main!.lastFailure).toBeNull()
    state = applyRecord(state, record('plugin:pulseos/sequence', { op: 'select', id: 'main', author: 'model' }, 9))
    expect(state.active).toBe('main')
    state = applyRecord(state, record('plugin:pulseos/sequence', { op: 'rename', id: 'main', title: 'Baseline', author: 'user' }, 10))
    expect(state.sequences.main!.title).toBe('Baseline')
    state = applyRecord(state, record('plugin:pulseos/sequence', { op: 'delete', id: 'main', author: 'user' }, 11))
    expect(state.order).toEqual(['fast'])
    expect(state.active).toBe('fast')
    // The last sequence stays; selecting a deleted one is ignored.
    expect(applyRecord(state, record('plugin:pulseos/sequence', { op: 'delete', id: 'fast', author: 'user' }, 12)).order).toEqual(['fast'])
    expect(applyRecord(state, record('plugin:pulseos/sequence', { op: 'select', id: 'main', author: 'user' }, 13)).active).toBe('fast')
  })
})

describe('slug', () => {
  it('derives a name-grammar ID from a title', () => {
    expect(slug('GRE TE sweep')).toBe('gre_te_sweep')
    expect(slug('  3D variant!')).toBe('d_variant')
    expect(slug('—')).toBe('seq')
  })
})

describe('PulseSeqService sequences', () => {
  // The sequence-list methods only read the projection and append records, so a stub session,
  // projection and record writer exercise them without a DSH host.
  function service() {
    const events: SessionEvent[] = []
    let state = empty
    const svc = Object.create(PulseSeqService.prototype) as PulseSeqService
    Object.assign(svc, { projection: { stateOf: () => state }, building: new Map(), queues: new Map() })
    const session = {
      id: 's1',
      append(event: { type: string; data: unknown }) {
        const full = { ...event, seq: events.length + 1, time: 0, ignorable: true } as unknown as SessionEvent
        events.push(full)
        state = applyRecord(state, full)
      },
    }
    return { svc, session: session as unknown as Parameters<PulseSeqService['list']>[0], events }
  }

  it('creates unique IDs, switches, renames and refuses to delete the last sequence', async () => {
    const { svc, session } = service()
    const a = svc.createSequence(session, { title: 'Variant', author: 'user' })
    const b = svc.createSequence(session, { title: 'Variant', author: 'user' })
    expect([a, b]).toEqual(['variant', 'variant_2'])
    expect(svc.active(session)).toBe('variant_2')
    svc.selectSequence(session, 'main', 'user')
    expect(svc.list(session).map(s => [s.id, s.active])).toEqual([['main', true], ['variant', false], ['variant_2', false]])
    svc.renameSequence(session, 'variant', 'Long TE', 'user')
    expect(svc.list(session)[1]!.title).toBe('Long TE')
    svc.deleteSequence(session, 'variant', 'user')
    svc.deleteSequence(session, 'variant_2', 'user')
    expect(() => { svc.deleteSequence(session, 'main', 'user') }).toThrow('last sequence')
    expect(() => { svc.selectSequence(session, 'variant', 'user') }).toThrow('no sequence "variant"')
    expect(() => svc.createSequence(session, { title: '  ', author: 'user' })).toThrow('must not be empty')
    expect(svc.state(session).revisions).toEqual([])
  })
})
