/** ViewerStore: which time window a newly shown revision opens with, against a stubbed host. */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { RevisionRecord, SequenceModel } from '@pulseos/seq-protocol'
import { SequenceIndex } from '../src/client/geometry.ts'
import { defaultView, ViewerStore } from '../src/client/store.ts'

const repo = fileURLToPath(new URL('../../../../', import.meta.url))
const python = `${repo}python/.venv/bin/python`
const SCRIPT = `
import json, warnings
warnings.simplefilter("ignore")
from pulseos_seq.recipe import load_recipe, build_sequence, bundled_recipe
from pulseos_seq.scanner import load_profile
gre = lambda params: build_sequence(load_recipe(*bundled_recipe("gre2d")), load_profile(), params)
epi = build_sequence(load_recipe(*bundled_recipe("pypulseq_epi")), load_profile())
print("\\n" + json.dumps([gre({"Ny": 8}), gre({"Ny": 8, "flip_angle": 30.0}), epi]))
`

function revision(rev: number): RevisionRecord {
  return { rev, parent: rev === 1 ? null : rev - 1, kind: 'init', cause: `r${rev}`, author: 'model', at: '' } as unknown as RevisionRecord
}

/** A host serving `models` as revisions r1..rN; `upTo` limits how many exist so far. */
function host(models: SequenceModel[]) {
  let upTo = 1
  const fetchMock = vi.fn(async (url: string) => {
    const { pathname, searchParams } = new URL(url)
    const body = pathname.endsWith('pulseos.state')
      ? { revisions: models.slice(0, upTo).map((_, i) => revision(i + 1)), lastFailure: null, building: false, profile: { limits: {} } }
      : models[Number(searchParams.get('rev')) - 1]
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('document', { baseURI: 'http://viewer.test/' })
  return { publish(n: number) { upTo = n } }
}

describe.skipIf(!existsSync(python))('ViewerStore time window across revisions', () => {
  let gre: SequenceModel
  let greFlip: SequenceModel
  let epi: SequenceModel

  beforeAll(() => {
    const out = spawnSync(python, ['-c', SCRIPT], { encoding: 'utf8', cwd: repo, maxBuffer: 256 * 1024 * 1024 })
    if (out.status !== 0) throw new Error(out.stderr)
    // pypulseq examples print a timing report first; the models are the last line.
    ;[gre, greFlip, epi] = JSON.parse(out.stdout.trim().split('\n').at(-1)!) as [SequenceModel, SequenceModel, SequenceModel]
  }, 120_000)

  afterEach(() => { vi.unstubAllGlobals() })

  it('keeps the user\'s window when a new revision of the same sequence lands', async () => {
    const h = host([gre, greFlip])
    const store = new ViewerStore('s')
    await store.refresh()
    store.setView({ t0: 0.011, t1: 0.013 })
    h.publish(2)
    await store.refresh()
    expect(store.getSnapshot().shownRev).toBe(2)
    const view = store.getSnapshot().view!
    expect(view.t0).toBeCloseTo(0.011, 9)
    expect(view.t1).toBeCloseTo(0.013, 9)
  })

  it('opens a different sequence (a new template) at its own default window, not the previous one\'s', async () => {
    expect(gre.seq).not.toBe(epi.seq)
    const h = host([gre, epi])
    const store = new ViewerStore('s')
    await store.refresh()
    const greView = store.getSnapshot().view!
    expect(greView).toEqual(defaultView(gre, new SequenceIndex(gre)))
    h.publish(2)
    await store.refresh()
    const snap = store.getSnapshot()
    expect(snap.shownRev).toBe(2)
    expect(snap.model?.seq).toBe(epi.seq)
    const epiView = defaultView(epi, new SequenceIndex(epi))
    expect(snap.view).toEqual(epiView)
    // The GRE's two-TR window is far shorter than two EPI repetitions: carrying it over showed a fragment of the first one.
    expect(epiView.t1 - epiView.t0).toBeGreaterThan(2 * (greView.t1 - greView.t0))
  })
})
