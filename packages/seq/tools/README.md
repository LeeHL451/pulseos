# @pulseos/seq-tools

Model-facing tools for the session's pulse sequence. Every tool acts on the calling agent's session through `ctx.pulseSeq`. Every build becomes a revision.

| Tool | Does |
|---|---|
| `seq_status` | Active sequence (and the session's other sequences when there are several), current revision, parameters (with IDs, units and SI values), roles with their event IDs, markers and a timing summary |
| `seq_build` | Build a bundled recipe (`gre2d` or a `pypulseq_*` example template; the description lists the catalogue) as a new revision, with optional parameter overrides |
| `seq_set_params` | Change parameters (SI units) and rebuild |
| `seq_get_element` | Describe one element at a revision: timing, amplitudes, how it varies across instances, timing errors and the recipe lines that emit it |
| `seq_get_recipe` | Recipe source with line numbers |
| `seq_edit_recipe` | Exact-match text edits (each `old_text` must occur once) or a whole new source, then rebuild |
| `seq_check_timing` | pypulseq timing errors with element IDs |
| `seq_diff` | Parameter changes, role changes and the unified recipe diff between two revisions |
| `seq_restore` | Rebuild an earlier revision as a new one |
| `seq_list_sequences` | The session's sequences with their latest revision; `*` marks the active one |
| `seq_new_sequence` | Add a sequence and make it active: from a bundled recipe, as a copy of the active sequence's latest revision, or empty |
| `seq_switch_sequence` | Make another sequence active |
| `seq_show` | Navigate the user's viewer: select an element and show it, found by element ID, loop indices (`line = 0` is the first line acquired) or k-space line (`ky = 0` is the centre line). Appends a `plugin:pulseos/navigate` record that the Web viewer applies; nothing is rebuilt |

These are expected failures: a failed build (with error kind and recipe line), a missing sequence or revision, and invalid arguments. They are thrown as `HarnessError` subclasses (`PULSEOS_BUILD_FAILED`, `PULSEOS_NO_SEQUENCE`, `INVALID_ARGS`), so the model sees `Error: ...`. After a failed build the current revision is unchanged.

## Model Experience

### Tool schemas

#### What the model sees

Thirteen tool schemas, whose descriptions are written in `src/index.ts`. `seq_status`, `seq_get_element`, `seq_check_timing` and `seq_show` all end with this sentence:

##### Verbatim citation instruction

```markdown
Cite sequence elements in replies as [[<element id>]], e.g. [[gre2d:excitation.rf]], so the user can click them.
```

#### Token effect

The thirteen schemas add a fixed cost to every request: about 1.7–2.2k tokens of descriptions and parameter schemas (estimated from their character count).

#### KV Cache effect

The schemas are part of a stable, repeated prefix. They change only when this plugin is loaded, unloaded or reconfigured.

### Tool results

#### What the model sees

Plain-text results. Every tool acts on the session's active sequence; build results name it (`Sequence Long TE (long_te), duration …`). `apps/pulseos/tests/__snapshots__/headless-tool-results.md` holds one result of each tool, from a scripted run, with hashes normalized.

#### Token effect

Results grow with the sequence:
- `seq_status`: about 30 lines for gre2d.
- `seq_get_recipe`: the whole recipe.
- `seq_check_timing`: at most 20 errors.
- `seq_get_element`: the first instance plus a summary of what varies.
- `seq_show`, `seq_switch_sequence`: one line.
- `seq_list_sequences`: one line per sequence.

#### KV Cache effect

Results are appended to the conversation, so earlier tokens are never replaced.

## Known Limitations and Deferred Work

- **Parameters only on gre2d** — the `pypulseq_*` templates have no declared parameters; `seq_set_params` does not apply to them and changes go through `seq_edit_recipe`.
- **No direct `.seq` download tool** — the file is stored with each revision (`ctx.pulseSeq.seqPath`); the viewer exposes it in M4.
