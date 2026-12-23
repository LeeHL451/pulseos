/**
 * Host face of the sequence viewer: read-only HTTP routes the browser viewer loads sequences,
 * revisions, models, recipes, templates and `.seq` files from, a build route for the default recipe
 * and the templates, a route that creates, selects, renames and deletes the session's sequences, a
 * route that selects the session's scanner profile, and a route that renders an uploaded `.seq`
 * file without recording it.
 * Routes act on live sessions only (`ctx.sessions.get`); the browser reaches them through the
 * authenticated DSH connection.
 * @module @pulseos/seq-viewer
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SequenceRequestError } from '@pulseos/seq-service'
import {
  BUILD_PATH, MAX_SEQ_FILE_BYTES, MODEL_PATH, PROFILE_PATH, READ_PATH, RECIPE_PATH, SEQ_PATH, SEQUENCES_PATH, STATE_PATH, TEMPLATES_PATH,
  type ReadResult, type SequenceStart, type ViewerState,
} from './routes.ts'

export * from './routes.ts'

export const name = 'pulseos-seq-viewer'
export const inject = ['pulseSeq', 'sessions', 'connection', 'scannerProfile']

interface Route {
  readonly path: string
  readonly methods: readonly ('GET' | 'HEAD' | 'POST')[]
  readonly requestBody: 'buffered'
  readonly fetch: (request: Request) => Promise<Response>
}
interface Connection { readonly fetch: { register(route: Route): () => Promise<void> } }

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
const problem = (status: number, message: string): Response => json({ error: message }, status)
/** The `sequence` query parameter; absent or empty means the session's active sequence. */
const sequenceParam = (url: URL): string | undefined => url.searchParams.get('sequence') || undefined

/**
 * Register the viewer routes.
 * @param ctx - plugin context with `pulseSeq`, `sessions` and `connection`.
 */
export function apply(ctx: Context): void {
  const connection = Reflect.get(ctx, 'connection') as Connection
  const seq = ctx.pulseSeq

  function sessionOf(url: URL): Session | Response {
    const id = url.searchParams.get('sessionId')
    if (id === null || id === '') return problem(400, 'sessionId is required')
    const session = ctx.sessions.get(id as SessionId)
    return session ?? problem(404, 'the session is not open on the host')
  }
  function revisionOf(session: Session, url: URL) {
    const text = url.searchParams.get('rev')
    const sequence = sequenceParam(url)
    const revision = text === null ? seq.current(session, sequence) : seq.revision(session, Number(text), sequence)
    return revision ?? problem(404, text === null ? 'no sequence has been built yet' : `there is no revision r${text}`)
  }
  // fetch.register is an effect of the calling plugin: unloading the plugin removes the route.
  const route = (path: string, handler: (url: URL, request: Request) => Promise<Response>, methods: Route['methods'] = ['GET']) => {
    connection.fetch.register({
      path, methods, requestBody: 'buffered',
      fetch: async (request) => {
        try {
          return await handler(new URL(request.url), request)
        } catch (error) {
          if (error instanceof SequenceRequestError) return problem(409, error.message)
          return problem(500, error instanceof Error ? error.message : String(error))
        }
      },
    })
  }

  route(STATE_PATH, async (url) => {
    const session = sessionOf(url)
    if (session instanceof Response) return session
    const sequence = sequenceParam(url) ?? seq.active(session)
    const state = seq.state(session, sequence)
    const id = seq.profileId(session)
    let profile: ViewerState['profile']
    try {
      const loaded = ctx.scannerProfile.get(id)
      profile = { id, title: loaded.title, limits: { ...loaded.limits } }
    } catch {
      // The selected file was removed or broken; the next build reports the error.
      profile = { id, title: `${id} (unavailable)`, limits: {} }
    }
    const profiles = ctx.scannerProfile.list().map(p => ({ id: p.id, title: p.title, b0_T: p.limits.b0_T }))
    const body: ViewerState = {
      sequences: seq.list(session).map(s => ({ id: s.id, title: s.title, seq: s.seq, latestRev: s.latestRev, building: seq.isBuilding(session, s.id) })),
      sequence, active: seq.active(session),
      revisions: state.revisions, lastFailure: state.lastFailure, building: seq.isBuilding(session, sequence), profile, profiles,
    }
    return json(body)
  })

  route(MODEL_PATH, async (url, request) => {
    const session = sessionOf(url)
    if (session instanceof Response) return session
    const revision = revisionOf(session, url)
    if (revision instanceof Response) return revision
    const model = await seq.modelOf(session, revision, request.signal)
    return new Response(JSON.stringify(model), { headers: { 'content-type': 'application/json', 'cache-control': 'private, max-age=31536000, immutable' } })
  })

  route(RECIPE_PATH, async (url) => {
    const session = sessionOf(url)
    if (session instanceof Response) return session
    const revision = revisionOf(session, url)
    if (revision instanceof Response) return revision
    const recipe = await seq.recipe(session, revision.rev, sequenceParam(url))
    return json({ rev: revision.rev, source: recipe.source, hash: recipe.hash })
  })

  route(SEQ_PATH, async (url) => {
    const session = sessionOf(url)
    if (session instanceof Response) return session
    const revision = revisionOf(session, url)
    if (revision instanceof Response) return revision
    const { readFile } = await import('node:fs/promises')
    let bytes: Uint8Array
    try {
      bytes = await readFile(seq.seqPath(revision))
    } catch {
      // Missing from the store: the model can be rebuilt but the .seq file is only written by builds.
      return problem(404, `the .seq file of r${revision.rev} is not in the store; rebuild it to export`)
    }
    return new Response(bytes, { headers: { 'content-type': 'text/plain; charset=utf-8', 'content-disposition': `attachment; filename="${revision.seq}-r${revision.rev}.seq"` } })
  })

  route(BUILD_PATH, async (url) => {
    const session = sessionOf(url)
    if (session instanceof Response) return session
    const sequence = sequenceParam(url) ?? seq.active(session)
    const templateName = url.searchParams.get('template')
    let outcome
    if (templateName === null) {
      if (seq.current(session, sequence) !== undefined) return problem(409, 'this sequence is already built; change it through chat')
      outcome = await seq.build(session, { sequence, cause: 'initial build from the viewer', author: 'user' })
    } else {
      // A template starts the sequence over as a new revision; earlier revisions stay in the history.
      const template = seq.templates().find(t => t.name === templateName)
      if (template === undefined) return problem(404, `there is no template "${templateName}"`)
      outcome = await seq.build(session, { sequence, cause: `template: ${template.title}`, author: 'user', bundled: template.name })
    }
    return outcome.ok ? json({ ok: true, rev: outcome.revision.rev }) : json({ ok: false, error: outcome.error }, 422)
  }, ['POST'])

  route(PROFILE_PATH, async (url) => {
    const session = sessionOf(url)
    if (session instanceof Response) return session
    const id = url.searchParams.get('id')
    if (id === null || id === '') return problem(400, 'id is required')
    try {
      ctx.scannerProfile.get(id)
    } catch (error) {
      return problem(404, error instanceof Error ? error.message : String(error))
    }
    const outcome = await seq.selectProfile(session, id, 'user')
    if (outcome === null) return json({ ok: true, rev: null })
    return outcome.ok ? json({ ok: true, rev: outcome.revision.rev }) : json({ ok: false, error: outcome.error }, 422)
  }, ['POST'])

  route(SEQUENCES_PATH, async (url) => {
    const session = sessionOf(url)
    if (session instanceof Response) return session
    const op = url.searchParams.get('op')
    const target = url.searchParams.get('sequence') ?? ''
    const title = url.searchParams.get('title') ?? ''
    switch (op) {
      case 'create': {
        const start = (url.searchParams.get('start') ?? 'empty') as SequenceStart
        if (!['empty', 'recipe', 'copy'].includes(start)) return problem(400, 'start must be empty, recipe or copy')
        const from = seq.active(session)
        if (start === 'copy' && seq.current(session, from) === undefined) return problem(409, 'the active sequence has not been built yet; there is nothing to copy')
        const id = seq.createSequence(session, { title, author: 'user' })
        if (start === 'empty') return json({ ok: true, sequence: id })
        const outcome = await seq.build(session, {
          sequence: id, author: 'user',
          ...(start === 'copy' ? { cause: `copied from ${from}`, copyFrom: { sequence: from } } : { cause: 'new sequence from the viewer' }),
        })
        return outcome.ok ? json({ ok: true, sequence: id, rev: outcome.revision.rev }) : json({ ok: false, sequence: id, error: outcome.error }, 422)
      }
      case 'select':
        seq.selectSequence(session, target, 'user')
        return json({ ok: true, sequence: target })
      case 'rename':
        seq.renameSequence(session, target, title, 'user')
        return json({ ok: true, sequence: target })
      case 'delete':
        seq.deleteSequence(session, target, 'user')
        return json({ ok: true, active: seq.active(session) })
      default:
        return problem(400, 'op must be create, select, rename or delete')
    }
  }, ['POST'])

  route(TEMPLATES_PATH, async () => json(seq.templates()))

  route(READ_PATH, async (url, request) => {
    const bytes = new Uint8Array(await request.arrayBuffer())
    if (bytes.byteLength === 0) return problem(400, 'the request body must be a .seq file')
    if (bytes.byteLength > MAX_SEQ_FILE_BYTES) return problem(413, `the file is larger than ${MAX_SEQ_FILE_BYTES >> 20} MiB`)
    const fileName = (url.searchParams.get('name') ?? 'upload.seq').replace(/^.*[\\/]/, '').slice(0, 200) || 'upload.seq'
    const outcome = await seq.readSeq(bytes, fileName, request.signal)
    const body: ReadResult = outcome.ok ? { ok: true, name: fileName, model: outcome.model } : { ok: false, error: outcome.error }
    return json(body, outcome.ok ? 200 : 422)
  }, ['POST'])
}
