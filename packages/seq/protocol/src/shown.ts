/**
 * The sequence the Sequence viewer is showing, published to other client plugins. The sequence
 * viewer owns the state and is the only writer; readers (the Simulation panel) subscribe.
 */

/** Name of the client cordis service the sequence viewer provides. */
export const SHOWN_SEQUENCE_SERVICE = 'pulseosSeqShown'

/** The revision a session's Sequence viewer shows. */
export interface ShownSequence {
  /** ID of the session sequence shown (the active one). */
  sequence: string
  rev: number
  /** Sequence name of that revision. */
  seq: string
}

/** Read side of the channel. */
export interface ShownSequenceChannel {
  /** What the viewer shows for a session; undefined until it has shown something. */
  get(sessionId: string): ShownSequence | undefined
  /**
   * Call back when a session's shown sequence changes.
   * @param listener - receives the session ID.
   * @returns unsubscribe.
   */
  subscribe(listener: (sessionId: string) => void): () => void
}
