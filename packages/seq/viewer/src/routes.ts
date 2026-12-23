/**
 * HTTP paths served by the viewer's host face; session routes take `sessionId`, most take `rev` and an
 * optional `sequence` (default: the session's active sequence).
 */
export const STATE_PATH = '/api/pulseos.state'
export const MODEL_PATH = '/api/pulseos.model'
export const RECIPE_PATH = '/api/pulseos.recipe'
export const SEQ_PATH = '/api/pulseos.seq'
export const BUILD_PATH = '/api/pulseos.build'
/** POST: `op` = create (`title`, optional `start` = empty | recipe | copy), select, rename (`title`) or delete, with `sequence` naming the target. */
export const SEQUENCES_PATH = '/api/pulseos.sequences'

/** How a sequence created from the viewer starts. */
export type SequenceStart = 'empty' | 'recipe' | 'copy'

/** One sequence in {@link ViewerState.sequences}. */
export interface ViewerSequence {
  id: string
  title: string | null
  /** Sequence name of the latest revision, or null before the first build. */
  seq: string | null
  latestRev: number | null
  building: boolean
}
/** GET: the template catalogue (`SequenceTemplate[]`); takes no `sessionId`. */
export const TEMPLATES_PATH = '/api/pulseos.templates'
/** POST a `.seq` file as the body with `name=<file name>`: returns {@link ReadResult}; takes no `sessionId`. */
export const READ_PATH = '/api/pulseos.read'
/** Largest `.seq` file the viewer reads. */
export const MAX_SEQ_FILE_BYTES = 64 * 1024 * 1024

/** Response of {@link READ_PATH}. */
export type ReadResult =
  | { ok: true; name: string; model: import('@pulseos/seq-protocol').SequenceModel }
  | { ok: false; error: import('@pulseos/seq-protocol').BuildError }
/** POST `?sessionId=&id=`: select the session's scanner profile and rebuild the active sequence against it. */
export const PROFILE_PATH = '/api/pulseos.profile'

/** One entry of the scanner-profile drop-down. */
export interface ProfileOption { id: string; title: string; b0_T: number }

/** Response of {@link STATE_PATH}. */
export interface ViewerState {
  /** Sequences of the session in creation order. */
  sequences: ViewerSequence[]
  /** The sequence the other fields describe: the active one, or the one the request named. */
  sequence: string
  /** The session's active sequence. */
  active: string
  revisions: import('@pulseos/seq-protocol').RevisionRecord[]
  lastFailure: (import('@pulseos/seq-protocol').BuildFailedRecord & { afterRev: number | null }) | null
  building: boolean
  /** The session's scanner profile: what its next build uses. Limits are empty when the file is missing or invalid. */
  profile: { id: string; title: string; limits: Record<string, number> }
  /** Valid profiles in the profile directory, sorted by id. */
  profiles: ProfileOption[]
}
