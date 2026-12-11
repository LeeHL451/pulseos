/** HTTP paths served by the viewer's host face; all take `sessionId`, most take `rev`. */
export const STATE_PATH = '/api/pulseos.state'
export const MODEL_PATH = '/api/pulseos.model'
export const RECIPE_PATH = '/api/pulseos.recipe'
export const SEQ_PATH = '/api/pulseos.seq'
export const BUILD_PATH = '/api/pulseos.build'
/** POST `?sessionId=&id=`: select the session's scanner profile and rebuild against it. */
export const PROFILE_PATH = '/api/pulseos.profile'

/** One entry of the scanner-profile drop-down. */
export interface ProfileOption { id: string; title: string; b0_T: number }

/** Response of {@link STATE_PATH}. */
export interface ViewerState {
  revisions: import('@pulseos/seq-protocol').RevisionRecord[]
  lastFailure: (import('@pulseos/seq-protocol').BuildFailedRecord & { afterRev: number | null }) | null
  building: boolean
  /** The session's scanner profile: what its next build uses. Limits are empty when the file is missing or invalid. */
  profile: { id: string; title: string; limits: Record<string, number> }
  /** Valid profiles in the profile directory, sorted by id. */
  profiles: ProfileOption[]
}
