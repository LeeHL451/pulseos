/** "Start from scratch": the description goes to the model in chat, which writes and builds a new recipe. */

/** Ideas offered on the "Start from scratch" card; each fills the description. */
export const SCRATCH_IDEAS: readonly string[] = [
  '2D balanced SSFP, 128 × 128, TR as short as the gradients allow',
  'Multi-echo 2D GRE with 4 echoes for T2* mapping',
  'Inversion-recovery spin echo with TI = 500 ms',
  '3D stack-of-stars radial GRE, 32 partitions',
]

/**
 * The prompt sent to the model for a sequence started from scratch.
 * @param description - what the user asked for.
 * @returns the chat message text.
 */
export function scratchPrompt(description: string): string {
  return `Start a new sequence from scratch: ${description.trim()}\n\n`
    + 'Write a new recipe for it. If this session has no sequence yet, build gre2d first, then replace the whole recipe source '
    + 'with seq_edit_recipe. Keep the timing check clean and tell me which parameters to adjust next.'
}
