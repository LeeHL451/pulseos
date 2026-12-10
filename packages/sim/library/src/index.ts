/**
 * Simulation parameter library: pulseq-cest YAML entries with JSON sidecars, named parameter sets,
 * and their resolution to the `SimParams` of the pulseos.sim/1 contract.
 * @module @pulseos/sim-library
 */
export { BUNDLED_LIBRARY_DIRECTORY, loadLibrary, syncedYamlPath, type LibraryDirs } from './load.ts'
export { ParamSetError, hashParams, listSets, resolveParams, type ParamSetErrorKind } from './resolve.ts'
export type { EntryMeta, EntrySource, Library, LibraryEntry, ParamSet, ParamSetFile, ParamSetInfo, Reference } from './types.ts'
