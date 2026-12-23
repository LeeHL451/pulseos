# @pulseos/seq-service

`ctx.pulseSeq` builds PulseOS sequences and keeps their history. It runs each build in a separate, confined Python process, records every build in the session log, and stores the resulting models by content address.

## Workspaces, sessions and sequences

| Level | What it is | Where it lives |
|---|---|---|
| Project | A DSH workspace: one directory and the sessions that ran in it (`ctx.workspaceRegistry`) | DSH workspace registry |
| Session | One chat thread on the project | DSH session log |
| Sequence | A named sequence with its own revision history (`r1`, `r2`, … per sequence); a session holds one or more, one of them active | `plugin:pulseos/*` records in the session log |

Every session starts with one sequence, `main`. Creating a sequence makes it active; builds, the `seq_*` tools and the viewer act on the active sequence unless a call names another. Sessions recorded before sessions held several sequences have no sequence IDs in their records; they load as a session whose only sequence is `main`, with their full history. Nothing in an old log is rewritten.

## Service

| Method | Purpose |
|---|---|
| `build(session, request, signal?)` | Build one revision. `request` gives `cause`, `author`, optionally `sequence` (default: the active one), and any of: `params` (strict overrides), `recipeSource` (code edit), `bundled` (start from a bundled recipe), `restore` (rebuild an earlier revision), `copyFrom` (start from another sequence's revision). Builds of one session run one at a time; the target sequence is fixed when `build` is called. |
| `sequences(session)` / `list(session)` / `active(session)` | All sequences (with recipes and the active ID), list summaries, the active sequence ID. |
| `createSequence(session, { title, author })` | Add an empty sequence and make it active; the ID is derived from the title (`Long TE` → `long_te`, `long_te_2`, …). |
| `selectSequence` / `renameSequence` / `deleteSequence` | Switch, retitle, or remove a sequence from the list. The last sequence and a sequence with a pending build cannot be deleted; deleting the active one activates the first remaining. Invalid requests throw `SequenceRequestError`. |
| `state(session, sequence?)` | Recipes, revisions and the last failure of one sequence (default: the active one). |
| `current(session, sequence?)` / `revision(session, rev, sequence?)` | Revision records. |
| `recipe(session, rev?, sequence?)` | Recipe source of a revision, or of the next build. Before a sequence's first build this is the default bundled recipe. |
| `model(hash)` / `modelOf(session, revision)` | Load a stored model. `modelOf` rebuilds it from the recorded recipe and parameters when the store no longer has it, for example after moving machines. |
| `seqPath(revision)` | Path of the revision's `.seq` file. |
| `profileId(session)` | Scanner profile the session (all its sequences)'s next build uses: its selection, or the configured default. |
| `selectProfile(session, id, author)` | Record the session's scanner profile and rebuild the active sequence's current revision against it; other sequences pick it up on their next build (kind `profile`). Before the first build only the selection is recorded. |
| `templates()` | The template catalogue (`templates.json` in `recipeDirectory`): `gre2d` and pypulseq's example sequences. Build one with `build(session, { bundled: name })`. |
| `readSeq(bytes, fileName, signal?)` | Render a `.seq` file as a model in the same confined runner. Nothing is recorded in a session. |

### Session records

Every build appends DSH plugin records (`ignorable`, so a DSH without this plugin can still read the session). Recipe, revision and build-failed records carry `sequence`; a record without it belongs to `main`.

- `plugin:pulseos/sequence`: `create` (ID, title), `select`, `rename` or `delete` of a sequence. Deleted sequences keep their records; their IDs are not reused.

- `plugin:pulseos/recipe`: the full source of each new recipe version, its parent, a unified diff and the cause.
- `plugin:pulseos/revision`: revision number, parent, kind (`init` | `param` | `code` | `restore` | `profile`), cause, author, recipe and parameter hashes, the parameter values, the scanner profile, the pypulseq version, the model hash, a timing summary, the parameter delta, the role diff and the recipe diff.
- `plugin:pulseos/build-failed`: a build that produced no revision, with the error and the recipe line.
- `plugin:pulseos/profile`: the session selected a scanner profile `{ id, author }`. Every later build of the session, including chat-driven ones, uses it. Rebuilding a stored model that went missing uses the profile recorded on that revision.

Recipes are shared across sequences by content hash. A sequence's current recipe and parameters are always those of its latest revision. A failed build changes neither. The scanner profile is per session: a profile selection applies to every sequence and stays in force even when the rebuild against it fails (for example because the recipe exceeds the new gradient limits). The next change through chat then builds against the selected scanner. Revisions are never rewritten; restoring an old revision creates a new one.

### Builds and confinement

Each build follows these steps:

1. Write the recipe to a fresh `mkdtemp` directory with mode `0700`.
2. Run `python -I -B -m pulseos_seq.run` there through `ctx.subprocess`, with a scrubbed environment, a wall-clock deadline (`timeoutMs`) and a bounded output (`maxOutputBytes`).
3. Remove the directory.

With `confine: true` (the default), the runner reads its inputs and then confines itself before any recipe code runs — with Landlock on Linux and with Seatbelt (`sandbox_init`, the kernel sandbox behind App Sandbox) on macOS. After that it can:

- read only the Python installation (on macOS also the system library directories the dynamic loader needs),
- write only its build directory,
- not open TCP connections or listening sockets (on macOS no network access at all, and no spawning of other programs).

If no backend is available — Linux with a Landlock ABI older than 4, or another platform — the build fails with kind `sandbox` rather than running unconfined. The recipe check (an import allowlist and forbidden names) runs as well, as defence in depth.

## Config

| Key | Default | Meaning |
|---|---|---|
| `python` | `python/.venv/bin/python` in this repository | Interpreter with `pulseos-seq` installed. |
| `recipeDirectory` | `python/pulseos_seq/recipes` | Bundled recipes and the template catalogue `templates.json`. |
| `dataDir` | `.pulseos-data` | Model store (`models/<hex>.json`, `seq/<hex>.seq`). |
| `timeoutMs` | `120000` | Build deadline. |
| `graceMs` | `2000` | Terminate-to-kill grace period. |
| `maxOutputBytes` | 256 MiB | Largest accepted model JSON. |
| `confine` | `true` | Landlock (Linux) or Seatbelt (macOS) confinement; fails closed. |
| `defaultRecipe` | `gre2d` | Recipe of the first build. |
| `modelCacheSize` | `16` | Parsed models kept in memory. |

Paths must be absolute. The service injects `scannerProfile`, `subprocess` and `sessionProjections`.

## Model Experience

### No direct model-visible surface

#### What the model sees

Indirectly, through the tools of `@pulseos/seq-tools`. The session records are plugin records, which DSH never sends to the model.

#### Token effect

None directly.

#### KV Cache effect

None directly.

## Known Limitations and Deferred Work

- **Linux and macOS only** — on other platforms set `confine: false`, which runs builds unconfined; only the recipe check remains.
- **UDP is not confined on Linux** — Landlock ABI 4 rules cover TCP only. The recipe check is what blocks socket imports.
- **`sandbox_init` is deprecated API on macOS** — it still works and is what Chromium and other sandboxed tools use, but Apple could remove it; the build would then fail closed with kind `sandbox`.
- **Sequences belong to a session, not to the whole project** — a new session in the same workspace starts with an empty `main`; sequences are not yet shared across a workspace's sessions.
- **The store is never pruned** — models and `.seq` files accumulate in `dataDir`.
