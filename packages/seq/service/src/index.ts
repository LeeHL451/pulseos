/**
 * `ctx.pulseSeq`: builds PulseOS sequences in a confined Python process, records every build in the
 * session log as plugin records, and stores the resulting models by content address.
 *
 * Hierarchy: a DSH workspace (one directory) is one PulseOS project; its sessions are the
 * project's working threads, and each session holds one or more named sequences, each with its own
 * revision history. One sequence is active; builds, tools and the viewer act on it unless a call
 * names another.
 *
 * Session state is a projection over five record types (see `@pulseos/seq-protocol`):
 * `plugin:pulseos/sequence` (create, select, rename, delete a sequence), `plugin:pulseos/recipe` (a
 * recipe version with its full source, shared across sequences by hash), `plugin:pulseos/revision`
 * (one successful build of one sequence), `plugin:pulseos/build-failed` and `plugin:pulseos/profile`
 * (the session's scanner profile, shared by all its sequences). A sequence's current recipe and
 * parameters are those of its latest revision; a failed build changes neither. Records without a
 * `sequence` field (sessions from before multi-sequence support) belong to the default sequence
 * `main`, so old sessions load as a project with one sequence.
 * @module @pulseos/seq-service
 */
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { createTwoFilesPatch } from 'diff'
import { appendPluginRecord, pluginRecordOf, type Session } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-subprocess'
import type { ScannerProfile } from '@pulseos/scanner-profile'
import {
  BUILD_FAILED_RECORD, DEFAULT_SEQUENCE, isName, paramChanges, PROFILE_RECORD, RECIPE_RECORD, REVISION_RECORD, roleDiff, SEQUENCE_RECORD,
  sequenceOf,
  type Author, type BuildError, type BuildFailedRecord, type ProfileRecord, type RecipeRecord, type RevisionKind, type RevisionRecord,
  type SequenceModel, type SequenceRecord,
  type SequenceTemplate,
} from '@pulseos/seq-protocol'
import { runBuild } from './runner.ts'
import { ModelStore, ModelUnavailableError, sha256 } from './store.ts'

export { ModelUnavailableError } from './store.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** A recipe version, with its full source. */
    'plugin:pulseos/recipe': RecipeRecord
    /** One successful sequence build. */
    'plugin:pulseos/revision': RevisionRecord
    /** A build that produced no revision. */
    'plugin:pulseos/build-failed': BuildFailedRecord
    /** The session selected a scanner profile. */
    'plugin:pulseos/profile': ProfileRecord
    /** A sequence was created, selected, renamed or deleted. */
    'plugin:pulseos/sequence': SequenceRecord
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** PulseOS sequence builds and revisions. */
    pulseSeq: PulseSeqService
  }
}

/** State of one sequence: its revisions and last failure, with the session's recipes. */
export interface SequenceState {
  /** Recipes of the whole session by hash (shared by all sequences). */
  recipes: Record<string, RecipeRecord>
  revisions: RevisionRecord[]
  lastFailure: (BuildFailedRecord & { afterRev: number | null }) | null
  /** Scanner profile the session selected; null uses the configured default. */
  profileId: string | null
}

/** One sequence of a session. */
export interface SequenceEntry {
  id: string
  /** Display title; null for the default sequence until renamed (shown by its recipe's sequence name). */
  title: string | null
  revisions: RevisionRecord[]
  lastFailure: (BuildFailedRecord & { afterRev: number | null }) | null
}

/** All sequences of a session, folded from the session log. */
export interface SessionSequences {
  recipes: Record<string, RecipeRecord>
  sequences: Record<string, SequenceEntry>
  /** Listed sequences in creation order; deleted sequences are absent. */
  order: string[]
  /** The active sequence; always an element of {@link order}. */
  active: string
  /** Scanner profile the session selected for all its sequences; null uses the configured default. */
  profileId: string | null
}

/** Summary of a sequence for lists (viewer, tools). */
export interface SequenceSummary {
  id: string
  title: string | null
  /** Sequence name of the latest revision (the recipe's name), or null before the first build. */
  seq: string | null
  latestRev: number | null
  active: boolean
}

const emptyEntry = (id: string, title: string | null): SequenceEntry => ({ id, title, revisions: [], lastFailure: null })
const EMPTY: SessionSequences = {
  recipes: {}, sequences: { [DEFAULT_SEQUENCE]: emptyEntry(DEFAULT_SEQUENCE, null) }, order: [DEFAULT_SEQUENCE], active: DEFAULT_SEQUENCE,
  profileId: null,
}
const PROJECTION_KEY = 'pulseosSequence'

/** A sequence operation is not valid in the session's current state (unknown or duplicate ID, last sequence). */
export class SequenceRequestError extends Error {
  override name = 'SequenceRequestError'
}

/** Longest sequence title accepted. */
const MAX_TITLE = 80

/** What a build should use. Unset fields come from the current revision. */
export interface BuildRequest {
  /** Sequence to build; default the active sequence. */
  sequence?: string
  /** Why this build happens, in the requester's words; shown in revision lists. */
  cause: string
  author: Author
  /** Strict parameter overrides; unknown names fail the build. */
  params?: Record<string, number>
  /** New recipe source (a code edit). */
  recipeSource?: string
  /** Start from a bundled recipe instead of the current one. */
  bundled?: string
  /** Rebuild this earlier revision's recipe and parameters as a new revision. */
  restore?: number
  /** Start from another sequence's revision (recipe and parameters); used to duplicate a sequence. */
  copyFrom?: { sequence: string; rev?: number }
}

/** What {@link PulseSeqService.createSequence} should create. */
export interface CreateSequenceRequest {
  /** Display title; the ID is derived from it. */
  title: string
  author: Author
}

/** Outcome of reading a `.seq` file: its model, or why it could not be read. */
export type ReadOutcome = { ok: true; model: SequenceModel } | { ok: false; error: BuildError }

export type BuildOutcome =
  | { ok: true; revision: RevisionRecord; model: SequenceModel }
  | { ok: false; error: BuildError; failure: BuildFailedRecord }

/** Service configuration. */
export interface Config {
  /** Python interpreter of the `pulseos-seq` environment. */
  python: string
  /** Directory holding the bundled recipes (`<name>.py`) and the template catalogue `templates.json`. */
  recipeDirectory: string
  /** Directory for stored models and `.seq` files. */
  dataDir: string
  /** Wall-clock limit of one build. */
  timeoutMs: number
  /** Grace period between terminate and kill when a build is stopped. */
  graceMs: number
  /** Largest accepted runner output (model JSON). */
  maxOutputBytes: number
  /** Confine each build (Landlock on Linux, Seatbelt on macOS); when unavailable the build fails instead of running unconfined. */
  confine: boolean
  /** Bundled recipe used by the first build of a session. */
  defaultRecipe: string
  /** Number of parsed models kept in memory. */
  modelCacheSize: number
}

const REPO = fileURLToPath(new URL('../../../../', import.meta.url))

/** Sequence service; see the module documentation. */
export class PulseSeqService extends Service {
  static inject = ['scannerProfile', 'subprocess', 'sessionProjections']

  static Config: z<Partial<Config>, Config> = z.object({
    python: z.string().default(join(REPO, 'python/.venv/bin/python')).description('Python interpreter of the pulseos-seq environment.'),
    recipeDirectory: z.string().default(join(REPO, 'python/pulseos_seq/recipes')).description('Directory of bundled recipes.'),
    dataDir: z.string().default(join(REPO, '.pulseos-data')).description('Directory for stored models and .seq files.'),
    timeoutMs: z.natural().min(1).max(2_147_483_647).default(120_000).description('Wall-clock limit of one build.'),
    graceMs: z.natural().min(1).max(60_000).default(2_000).description('Grace period before a stopped build is killed.'),
    maxOutputBytes: z.natural().min(1024).default(256 << 20).description('Largest accepted model JSON.'),
    confine: z.boolean().default(true).description('Confine builds (Landlock on Linux, Seatbelt on macOS) and fail closed when unavailable.'),
    defaultRecipe: z.string().default('gre2d').description('Bundled recipe for the first build of a session.'),
    modelCacheSize: z.natural().min(1).default(16).description('Parsed models kept in memory.'),
  })

  private readonly store: ModelStore
  private catalogue: SequenceTemplate[] | undefined
  private projection: ProjectionHandle<SessionSequences> | undefined
  private readonly queues = new Map<string, Promise<unknown>>()
  /** Per session: number of queued or running builds by sequence ID. */
  private readonly building = new Map<string, Map<string, number>>()

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'pulseSeq')
    for (const key of ['python', 'recipeDirectory', 'dataDir'] as const) {
      if (!isAbsolute(config[key])) throw new Error(`pulseSeq: ${key} must be an absolute path, got "${config[key]}"`)
    }
    if (!isName(config.defaultRecipe)) throw new Error(`pulseSeq: defaultRecipe "${config.defaultRecipe}" is not a recipe name`)
    this.store = new ModelStore(config.dataDir, config.modelCacheSize)
  }

  protected async [Service.init](): Promise<void> {
    this.projection = await this.ctx.sessionProjections.register<typeof PROJECTION_KEY, SessionSequences>({
      key: PROJECTION_KEY,
      stateSchema: zod.custom<SessionSequences>(value => typeof value === 'object' && value !== null && 'sequences' in value && 'active' in value),
      init: () => EMPTY,
      apply: applyRecord,
      stateVersion: 2,
    })
  }

  /**
   * All sequences of a session.
   * @param session - the session.
   * @returns the folded sequence list, recipes and the active sequence.
   */
  sequences(session: Session): SessionSequences {
    if (this.projection === undefined) throw new Error('pulseSeq: the session projection is not registered yet')
    return this.projection.stateOf(session)
  }

  /**
   * Id of the scanner profile the session's next build uses.
   * @param session - the session.
   * @returns the selected profile id, or the configured default.
   */
  profileId(session: Session): string {
    return this.sequences(session).profileId ?? this.ctx.scannerProfile.profile.id
  }

  /**
   * Select the scanner profile of a session and rebuild the active sequence's current revision
   * against it. The profile applies to every sequence of the session: the others are rebuilt with
   * it on their next build. Before the first build only the selection is recorded.
   * @param session - the session.
   * @param id - profile id; must name a valid profile in the profile directory.
   * @param author - who selected it.
   * @param signal - cancellation of the rebuild.
   * @returns the rebuild outcome, or null when nothing was rebuilt.
   */
  async selectProfile(session: Session, id: string, author: Author, signal?: AbortSignal): Promise<BuildOutcome | null> {
    // Validates the id and the file before anything is recorded.
    this.ctx.scannerProfile.get(id)
    if (id !== this.profileId(session)) appendPluginRecord(session, PROFILE_RECORD, { id, author })
    const current = this.current(session)
    if (current === undefined || current.profile.id === id) return null
    return await this.build(session, { cause: `scanner profile ${id}`, author }, signal)
  }

  /**
   * The listed sequences of a session, in creation order.
   * @param session - the session.
   * @returns one summary per sequence.
   */
  list(session: Session): SequenceSummary[] {
    const all = this.sequences(session)
    return all.order.map(id => {
      const entry = all.sequences[id]!
      const latest = entry.revisions.at(-1)
      return { id, title: entry.title, seq: latest?.seq ?? null, latestRev: latest?.rev ?? null, active: id === all.active }
    })
  }

  /**
   * ID of the active sequence.
   * @param session - the session.
   * @returns the sequence ID.
   */
  active(session: Session): string {
    return this.sequences(session).active
  }

  /**
   * State of one sequence.
   * @param session - the session.
   * @param sequence - sequence ID; default the active sequence.
   * @returns recipes, the sequence's revisions and its last failure.
   */
  state(session: Session, sequence?: string): SequenceState {
    const all = this.sequences(session)
    const entry = this.entry(all, sequence)
    return { recipes: all.recipes, revisions: entry.revisions, lastFailure: entry.lastFailure, profileId: all.profileId }
  }

  /**
   * The latest revision of a sequence.
   * @param session - the session.
   * @param sequence - sequence ID; default the active sequence.
   * @returns the revision record, or undefined before the sequence's first build.
   */
  current(session: Session, sequence?: string): RevisionRecord | undefined {
    return this.state(session, sequence).revisions.at(-1)
  }

  /**
   * A revision by number.
   * @param session - the session.
   * @param rev - revision number.
   * @param sequence - sequence ID; default the active sequence.
   * @returns the revision record, or undefined.
   */
  revision(session: Session, rev: number, sequence?: string): RevisionRecord | undefined {
    return this.state(session, sequence).revisions.find(r => r.rev === rev)
  }

  /**
   * Add a sequence to the session and make it active. It starts empty; build it next.
   * @param session - the session.
   * @param request - title and author.
   * @returns the new sequence's ID.
   */
  createSequence(session: Session, request: CreateSequenceRequest): string {
    const title = checkTitle(request.title)
    const all = this.sequences(session)
    const id = uniqueId(slug(title), new Set(Object.keys(all.sequences)))
    appendPluginRecord(session, SEQUENCE_RECORD, { op: 'create', id, title, author: request.author })
    return id
  }

  /**
   * Make a sequence active.
   * @param session - the session.
   * @param id - a listed sequence ID.
   * @param author - who switched.
   */
  selectSequence(session: Session, id: string, author: Author): void {
    const all = this.sequences(session)
    this.entry(all, id)
    if (all.active !== id) appendPluginRecord(session, SEQUENCE_RECORD, { op: 'select', id, author })
  }

  /**
   * Change a sequence's title (its ID stays).
   * @param session - the session.
   * @param id - a listed sequence ID.
   * @param title - new title.
   * @param author - who renamed.
   */
  renameSequence(session: Session, id: string, title: string, author: Author): void {
    const checked = checkTitle(title)
    this.entry(this.sequences(session), id)
    appendPluginRecord(session, SEQUENCE_RECORD, { op: 'rename', id, title: checked, author })
  }

  /**
   * Remove a sequence from the list; its records stay in the log. The last sequence cannot be
   * removed, and a sequence with a queued or running build cannot either. Removing the active
   * sequence activates the first remaining one.
   * @param session - the session.
   * @param id - a listed sequence ID.
   * @param author - who removed it.
   */
  deleteSequence(session: Session, id: string, author: Author): void {
    const all = this.sequences(session)
    this.entry(all, id)
    if (all.order.length === 1) throw new SequenceRequestError('the last sequence of a session cannot be deleted')
    if (this.building.get(String(session.id))?.has(id)) throw new SequenceRequestError(`sequence "${id}" is building; wait for the build to finish`)
    appendPluginRecord(session, SEQUENCE_RECORD, { op: 'delete', id, author })
  }

  private entry(all: SessionSequences, sequence: string | undefined): SequenceEntry {
    const id = sequence ?? all.active
    const entry = all.order.includes(id) ? all.sequences[id] : undefined
    if (entry === undefined) throw new SequenceRequestError(`there is no sequence "${id}" in this session`)
    return entry
  }

  /**
   * Recipe source for a revision, or the source the next build would use.
   * @param session - the session.
   * @param rev - revision number; omitted for the current recipe.
   * @param sequence - sequence ID; default the active sequence.
   * @returns the recipe source and its hash.
   */
  async recipe(session: Session, rev?: number, sequence?: string): Promise<{ source: string; hash: string; bundled: string | null }> {
    const state = this.state(session, sequence)
    const revision = rev === undefined ? state.revisions.at(-1) : state.revisions.find(r => r.rev === rev)
    if (revision === undefined) {
      if (rev !== undefined) throw new Error(`there is no revision r${rev}`)
      const source = await this.bundledSource(this.config.defaultRecipe)
      return { source, hash: sha256(source), bundled: this.config.defaultRecipe }
    }
    const record = state.recipes[revision.recipeHash]
    if (record === undefined) throw new Error(`the session log has no recipe ${revision.recipeHash}`)
    return { source: record.source, hash: record.recipeHash, bundled: record.bundled }
  }

  /**
   * Templates a session can start from: bundled recipes listed in `templates.json` in the recipe
   * directory (the native gre2d recipe and pypulseq's example sequences). Build one with
   * `build(session, { bundled: name })`.
   * @returns the catalogue; empty when the directory has none.
   */
  templates(): SequenceTemplate[] {
    if (this.catalogue === undefined) {
      let text: string
      try {
        text = readFileSync(join(this.config.recipeDirectory, 'templates.json'), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        text = '[]'
      }
      this.catalogue = (JSON.parse(text) as SequenceTemplate[]).filter(t => isName(t.name))
    }
    return this.catalogue
  }

  /**
   * Read a `.seq` file and render it as a sequence model, with roles derived from its block
   * contents. Nothing is recorded in a session: the result is a read-only view.
   * @param bytes - the file contents.
   * @param fileName - the file's name, shown in the model.
   * @param signal - cancellation.
   * @returns the model, or why the file could not be read.
   */
  async readSeq(bytes: Uint8Array, fileName: string, signal?: AbortSignal): Promise<ReadOutcome> {
    const result = await runBuild(this.ctx, this.runnerSpec(), { seqFile: bytes, fileName, profile: this.profileInput(this.ctx.scannerProfile.profile.id) }, signal)
    return result.ok ? { ok: true, model: result.model } : { ok: false, error: result.error }
  }

  /**
   * Model of a stored build. Revisions record their model's hash; when the store no longer has it
   * (another machine, cleaned data), use {@link modelOf}.
   * @param hash - model content address.
   * @returns the model.
   */
  model(hash: string): Promise<SequenceModel> {
    return this.store.get(hash)
  }

  /**
   * Model of a revision, rebuilt from the recorded recipe and parameters when the store lacks it.
   * @param session - the session.
   * @param revision - the revision record.
   * @param signal - cancellation.
   * @returns the model.
   */
  async modelOf(session: Session, revision: RevisionRecord, signal?: AbortSignal): Promise<SequenceModel> {
    try {
      return await this.store.get(revision.modelHash)
    } catch (error) {
      if (!(error instanceof ModelUnavailableError)) throw error
    }
    const record = this.sequences(session).recipes[revision.recipeHash]
    if (record === undefined) throw new Error(`the session log has no recipe ${revision.recipeHash}`)
    const source = record.source
    const result = await runBuild(this.ctx, this.runnerSpec(), {
      recipeSource: source, params: revision.params, baseParams: {}, profile: this.profileInput(revision.profile.id),
    }, signal)
    if (!result.ok) throw new Error(`rebuilding r${revision.rev} failed: ${result.error.message}`)
    await this.store.put(result.model, result.seqFile)
    return result.model
  }

  /**
   * Path of a revision's `.seq` file (absent when the build wrote none or the store was cleaned).
   * @param revision - the revision record.
   * @returns absolute path.
   */
  seqPath(revision: RevisionRecord): string {
    return this.store.seqPath(revision.modelHash)
  }

  /**
   * Whether a build of this session is queued or running.
   * @param session - the session.
   * @param sequence - only builds of this sequence; omitted for any sequence.
   * @returns true while a build is pending.
   */
  isBuilding(session: Session, sequence?: string): boolean {
    const pending = this.building.get(String(session.id))
    return pending !== undefined && (sequence === undefined || pending.has(sequence))
  }

  /**
   * Build and record one revision. Builds of one session run one at a time. The target sequence is
   * fixed when this is called (the active one unless `request.sequence` names another), so switching
   * sequences while a build is queued does not move it.
   * @param session - the session that owns the revision.
   * @param request - what to build.
   * @param signal - cancellation.
   * @returns the new revision and model, or the recorded failure.
   */
  build(session: Session, request: BuildRequest, signal?: AbortSignal): Promise<BuildOutcome> {
    const sequence = this.entry(this.sequences(session), request.sequence).id
    const key = String(session.id)
    const pending = this.building.get(key) ?? new Map<string, number>()
    pending.set(sequence, (pending.get(sequence) ?? 0) + 1)
    this.building.set(key, pending)
    const previous = this.queues.get(key) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(() => this.buildNow(session, { ...request, sequence }, signal))
    this.queues.set(key, next)
    void next.finally(() => {
      if (this.queues.get(key) === next) this.queues.delete(key)
      const count = (pending.get(sequence) ?? 1) - 1
      if (count > 0) pending.set(sequence, count)
      else pending.delete(sequence)
      if (pending.size === 0 && this.building.get(key) === pending) this.building.delete(key)
    }).catch(() => undefined)
    return next
  }

  private async buildNow(session: Session, request: BuildRequest & { sequence: string }, signal?: AbortSignal): Promise<BuildOutcome> {
    const sequence = request.sequence
    // deleteSequence refuses a sequence with a pending build, so the entry still exists here.
    const all = this.sequences(session)
    const state = this.state(session, sequence)
    const current = state.revisions.at(-1)
    let recipeSource: string
    let bundled: string | null = null
    let baseParams: Record<string, number> = current?.params ?? {}
    let kind: RevisionKind
    if (request.restore !== undefined) {
      const target = state.revisions.find(r => r.rev === request.restore)
      if (target === undefined) throw new Error(`there is no revision r${request.restore}`)
      recipeSource = (await this.recipe(session, target.rev, sequence)).source
      baseParams = target.params
      kind = 'restore'
    } else if (request.copyFrom !== undefined) {
      const from = this.state(session, request.copyFrom.sequence).revisions
      const target = request.copyFrom.rev === undefined ? from.at(-1) : from.find(r => r.rev === request.copyFrom!.rev)
      if (target === undefined) throw new SequenceRequestError(`sequence "${request.copyFrom.sequence}" has no revision${request.copyFrom.rev === undefined ? ' yet' : ` r${request.copyFrom.rev}`}`)
      const record = all.recipes[target.recipeHash]
      if (record === undefined) throw new Error(`the session log has no recipe ${target.recipeHash}`)
      recipeSource = record.source
      baseParams = target.params
      kind = current === undefined ? 'init' : 'code'
    } else if (request.bundled !== undefined) {
      if (!isName(request.bundled)) throw new Error(`"${request.bundled}" is not a recipe name`)
      recipeSource = await this.bundledSource(request.bundled)
      bundled = request.bundled
      baseParams = {}
      kind = current === undefined ? 'init' : 'code'
    } else if (request.recipeSource !== undefined) {
      recipeSource = request.recipeSource
      kind = current === undefined ? 'init' : 'code'
    } else {
      const recipe = await this.recipe(session, undefined, sequence)
      recipeSource = recipe.source
      bundled = current === undefined ? recipe.bundled : null
      kind = current === undefined ? 'init' : 'param'
    }
    const recipeHash = sha256(recipeSource)
    const params = request.params ?? {}
    const fail = (error: BuildError): BuildOutcome => {
      const failure: BuildFailedRecord = { sequence, cause: request.cause, kind, author: request.author, recipeHash, params, error }
      appendPluginRecord(session, BUILD_FAILED_RECORD, failure)
      return { ok: false, error, failure }
    }
    const profileId = this.profileId(session)
    let profile: ScannerProfile
    try {
      profile = this.ctx.scannerProfile.get(profileId)
    } catch (error) {
      // The selected file was removed or broken after it was selected.
      return fail({ kind: 'profile', message: error instanceof Error ? error.message : String(error), line: null })
    }
    if (kind === 'param' && current !== undefined && current.profile.id !== profileId && Object.keys(params).length === 0) kind = 'profile'
    const result = await runBuild(this.ctx, this.runnerSpec(), { recipeSource, params, baseParams, profile: this.profileInput(profileId) }, signal)
    if (!result.ok) return fail(result.error)
    const model = result.model
    const modelHash = await this.store.put(model, result.seqFile)
    const parentModel = current === undefined ? null : await this.modelOf(session, current, signal).catch(() => null)
    const parentRecipe = current === undefined ? null : state.recipes[current.recipeHash] ?? null
    const recipeDiff = parentRecipe !== null && parentRecipe.recipeHash !== recipeHash
      ? createTwoFilesPatch('recipe.py', 'recipe.py', parentRecipe.source, recipeSource, `r${current!.rev}`, `r${(current?.rev ?? 0) + 1}`)
      : null
    if (kind === 'param' && recipeDiff !== null) kind = 'code'
    if (state.recipes[recipeHash] === undefined) {
      appendPluginRecord(session, RECIPE_RECORD, {
        sequence, recipeHash, seq: model.seq, source: recipeSource, origin: bundled === null ? 'edit' : 'bundled', bundled,
        parentHash: parentRecipe?.recipeHash ?? null, diff: recipeDiff, cause: request.cause, author: request.author,
      })
    }
    const values = Object.fromEntries(Object.entries(model.params).map(([name, p]) => [name, p.value]))
    const revision: RevisionRecord = {
      sequence,
      rev: (current?.rev ?? 0) + 1,
      parent: current?.rev ?? null,
      kind,
      cause: request.cause,
      author: request.author,
      seq: model.seq,
      recipeHash,
      params: values,
      paramsHash: sha256(JSON.stringify(values)),
      profile: { id: profile.id, hash: sha256(JSON.stringify(profile)) },
      pypulseqVersion: model.pypulseqVersion,
      modelHash,
      timing: { ok: model.timing.ok, errors: model.timing.errors.length },
      duration: model.duration,
      paramDelta: parentModel === null ? [] : paramChanges(parentModel, model),
      roleDiff: parentModel === null || recipeDiff === null ? null : roleDiff(parentModel, model),
      recipeDiff,
    }
    appendPluginRecord(session, REVISION_RECORD, revision)
    return { ok: true, revision, model }
  }

  private runnerSpec() {
    const { python, timeoutMs, graceMs, maxOutputBytes, confine } = this.config
    return { python, timeoutMs, graceMs, maxOutputBytes, confine }
  }

  private profileInput(id: string) {
    return { id, directory: this.ctx.scannerProfile.directory }
  }

  private async bundledSource(name: string): Promise<string> {
    try {
      return await readFile(join(this.config.recipeDirectory, `${name}.py`), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`there is no bundled recipe "${name}"`, { cause: error })
      throw error
    }
  }
}

const MAX_SLUG = 32

function checkTitle(title: string): string {
  const trimmed = title.trim()
  if (trimmed === '') throw new SequenceRequestError('a sequence title must not be empty')
  if (trimmed.length > MAX_TITLE) throw new SequenceRequestError(`a sequence title has at most ${MAX_TITLE} characters`)
  return trimmed
}

/**
 * Sequence ID for a title: lowercase letters, digits and underscores, starting with a letter.
 * @param title - display title.
 * @returns a name-grammar ID (`seq` when the title has no usable characters).
 */
export function slug(title: string): string {
  const base = title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+/, '').replace(/_+$/, '').slice(0, MAX_SLUG).replace(/_+$/, '')
  return base === '' ? 'seq' : base
}

function uniqueId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) if (!taken.has(`${base}_${n}`)) return `${base}_${n}`
}

function withEntry(state: SessionSequences, id: string, update: (entry: SequenceEntry) => SequenceEntry): SessionSequences {
  const entry = state.sequences[id] ?? emptyEntry(id, null)
  const order = state.order.includes(id) ? state.order : [...state.order, id]
  return { ...state, order, sequences: { ...state.sequences, [id]: update(entry) } }
}

/**
 * Fold one session event into the session's sequences; unrelated events return the same state.
 * Records of a sequence that was never created (legacy records, which carry no sequence ID and
 * belong to `main`) add that sequence to the list.
 * @param state - state before the event.
 * @param event - session event.
 * @returns state after the event.
 */
export function applyRecord(state: SessionSequences, event: SessionEvent): SessionSequences {
  const record = pluginRecordOf(event)
  if (record === undefined) return state
  switch (record.type) {
    case RECIPE_RECORD: {
      const data = record.data as RecipeRecord
      return { ...state, recipes: { ...state.recipes, [data.recipeHash]: data } }
    }
    case REVISION_RECORD: {
      const data = record.data as RevisionRecord
      return withEntry(state, sequenceOf(data), entry => ({ ...entry, revisions: [...entry.revisions, data] }))
    }
    case BUILD_FAILED_RECORD: {
      const data = record.data as BuildFailedRecord
      return withEntry(state, sequenceOf(data), entry => ({ ...entry, lastFailure: { ...data, afterRev: entry.revisions.at(-1)?.rev ?? null } }))
    }
    case PROFILE_RECORD:
      return { ...state, profileId: (record.data as ProfileRecord).id }
    case SEQUENCE_RECORD: {
      const data = record.data as SequenceRecord
      switch (data.op) {
        case 'create':
          return { ...withEntry(state, data.id, () => emptyEntry(data.id, data.title)), active: data.id }
        case 'select':
          return state.order.includes(data.id) ? { ...state, active: data.id } : state
        case 'rename':
          return state.order.includes(data.id) ? withEntry(state, data.id, entry => ({ ...entry, title: data.title })) : state
        case 'delete': {
          if (!state.order.includes(data.id) || state.order.length === 1) return state
          const order = state.order.filter(id => id !== data.id)
          return { ...state, order, active: state.active === data.id ? order[0]! : state.active }
        }
        default:
          // A newer writer's operation: keep the state rather than guess.
          return state
      }
    }
    default:
      return state
  }
}

export default PulseSeqService
