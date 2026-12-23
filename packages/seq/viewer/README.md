# @pulseos/seq-viewer

The PulseOS sequence viewer for the DSH Web client. DSH's own conversation is the chat on the left; this package adds the waveform viewer on the right and makes `[[element id]]` references clickable on both sides. It follows the M4 UI spec and the accepted mockup on POS-4.

The package has two faces:
- **Host face** (`src/index.ts`): read-only HTTP routes on live sessions.
- **Browser face** (`src/client/`): a DSH client plugin, built with DSH's `clientBundle` preset into `lib/client.js` (`pnpm run build` at the repository root).

## Host routes

Session routes take `sessionId`; `sequence` defaults to the session's active sequence and `rev` to that sequence's latest revision. The browser calls them through the authenticated DSH connection.

| Route | Returns |
|---|---|
| `GET /api/pulseos.state` | the session's sequences and the active one; for the requested sequence its revision records, last failure and whether it is building; the scanner profile |
| `GET /api/pulseos.model?rev=` | the sequence model JSON (rebuilt from the recorded recipe if the store lost it) |
| `GET /api/pulseos.recipe?rev=` | recipe source |
| `GET /api/pulseos.seq?rev=` | the `.seq` file as a download |
| `POST /api/pulseos.build` | the empty state's "Build gre2d with defaults"; refused once the sequence has a revision, because later changes go through chat |
| `POST /api/pulseos.build?template=<name>` | build a template as the active sequence's next revision (allowed at any time; earlier revisions stay in the history) |
| `GET /api/pulseos.templates` | the template catalogue; no `sessionId` |
| `POST /api/pulseos.read?name=<file>` | body: a `.seq` file (at most 64 MiB); returns its model with derived roles, or the read error (422). Nothing is recorded; no `sessionId` |
| `POST /api/pulseos.sequences?op=` | `create` (`title`, `start` = `empty` \| `recipe` \| `copy`), `select`, `rename` (`title`) or `delete` of the sequence named by `sequence`; 409 with a message for an invalid request |
| `POST /api/pulseos.profile?id=` | select the session's scanner profile (shared by all its sequences) and rebuild the active sequence's current revision against it |

`GET /api/pulseos.state` reports the session's selected profile (`profile`) and every valid profile in the profile directory (`profiles`).

## Browser

### Viewer tab

The viewer is a right-sidebar page type, `pulseos-sequence`.

- **Opens by default:** whenever a session comes on screen without a Sequence tab, the viewer opens in the right sidebar, even before any build. A session without a revision therefore shows the empty state right away. DSH creates a session with its first message, so the start page has no viewer yet.
- **Closing is respected:** if the user closes the Sequence tab, it stays closed for that session: on later messages, new revisions and page reloads. The choice is stored per session in `localStorage`. A Sequence tab inside a collapsed sidebar is left collapsed.
- It is also listed in the right sidebar's guide as "Sequence viewer".

- **Sequence tabs:** one tab per sequence in the session, with its latest revision; the active one is selected. Click a tab to switch (the chat's `seq_*` tools follow), "＋ New" to add one (copy of the current sequence, the gre2d defaults, or empty), Rename (or double-click the active tab) and Delete (with a confirmation; a session keeps at least one sequence). The viewer follows the active sequence wherever it is changed, resetting the shown revision, selection and view.
- **Toolbar:**
  - sequence name (the recipe's name used in element IDs);
  - revision picker (newest first, with kind, cause and timing); an older revision is shown read-only with a "Back to latest" banner;
  - Fit all, 1 TR, 2 TR, Selected;
  - TR stepping;
  - scanner-profile drop-down: lists every profile in `profiles/scanner/` (id and B0). Choosing one records it for the session and rebuilds the current revision against it as a new `profile` revision; before the first build it sets the scanner that build uses. The limits are in its tooltip. When the shown revision was built for another profile, the control gets an amber border and the tooltip names that profile. It is disabled while a build runs;
  - timing counter, which cycles through violations;
  - `.seq` export;
  - "New…": opens the "Start from template" page (below);
  - "Open .seq…": renders a `.seq` file read-only (see below).
- **"Start from template" page:** replaces the viewer body while open; it is the empty state of a session with no revision, and "New…" opens it over an existing sequence ("Back to rN" returns).
  - A grid of the template catalogue (`gre2d` and pypulseq's example sequences: GRE, radial GRE, UTE, EPI, spin-echo EPI, TSE, HASTE, MPRAGE), filterable by source (PulseOS / pypulseq examples) and by search. Each card has a waveform thumbnail, the repetition count and the duration.
  - Clicking a card opens its preview: larger waveforms with RF/Gz/Gy/Gx/ADC lanes, the description, roles, and duration, repetitions, blocks, RF pulses, peak gradient, parameters and timing-check result. `←`/`→` step through the shown templates; "Use this template" (or double-clicking a card) builds it as the next revision through `POST /api/pulseos.build?template=`.
  - Previews are bundled data, not builds: `src/client/template-previews.json` holds each template's first repetitions with a readout (dummy scans are skipped), sampled to 200 points per track, with idle stretches longer than a fifth of the window cut and drawn as axis breaks. Regenerate it after adding or changing a template with `dsh/node_modules/.bin/tsx packages/seq/viewer/scripts/template-previews.ts`; a unit test fails when a catalogue template has no preview.
  - "Start from scratch": a description (with a few ideas to start from) is sent to the session's model as a user message, asking it to write a new recipe with the existing sequence tools (`seq_build`, then `seq_edit_recipe` with a whole new source). The page closes, and the model's build arrives as the next revision.
  - A new revision from any source closes the page.
- **Overview strip:** the whole sequence with alternating repetition shading, RF positions and a draggable viewport brush.
- **Tracks** in the default order RF |B1|, RF phase (collapsed, expandable), Gz, Gy, Gx, ADC, under a time ruler and a lane of pulseq blocks labelled by role.
  - The three gradient tracks share one scale, with dashed lines at ±max gradient of the profile the shown revision was built for.
  - TE and TR markers are drawn and can be selected (`gre2d:param.TE`).
  - Tracks can be hidden.
  - A cursor readout shows t and every channel's value.
- **Navigation:**
  - Ctrl/⌘ + wheel zooms around the cursor; the wheel or a drag pans; dragging on the ruler zooms to that range; double-click zooms to an element.
  - Keys: `+`/`−` zoom, `←`/`→` pan, `[`/`]` previous/next TR.
- **Navigation from chat:** the model calls `seq_show` (for example on "go to ky = 0 block"). The tool resolves the place on the host with `findNavigation` from `@pulseos/seq-protocol` and appends a `plugin:pulseos/navigate` record `{ rev, select, view, label }`. When that record arrives live, the viewer opens (even if it was closed for the session, since this is an explicit request), switches to the record's revision, selects `select` and shows `view`. Records replayed when a session is loaded or reloaded are ignored, so history never moves the view.
  - Targets: an element ID; loop indices; or `ky`/`kz`, the k-space line from the phase-encode/partition gradient area between the excitation centre and the ADC centre, in units of the smallest spacing between lines (0 = centre).
  - By default the block holding the ADC is selected and its whole repetition is shown; `role` and `frame: "block"` change that.
- **Selection:**
  - Click selects an element at role level, so all of its instances are highlighted and everything else is dimmed. Shift- or Alt-click selects one instance.
  - Clicking a block label selects the role.
  - `Esc` clears the selection; `R` references it in chat.
- **Inspector** (read-only):
  - The header shows the element ID with a copy button, the revision, the number of instances in view, and the actions Zoom to, All instances and Reference in chat.
  - Tabs: Properties (values, and what varies across instances), Changes (parameter delta, role diff and recipe diff against the parent revision) and Timing.
  - It shows the fingerprint status against the parent revision.
  - It shows the recipe lines that emit the element, with a "Discuss in chat" action.
- **Read-only `.seq` files:** "Open .seq…" sends the file to the host, which reads it with pypulseq in the confined runner and derives roles from block contents (`rep` per excitation, inner loop `n` for repeats within a repetition). The viewer shows it in place of the session's sequence with a "Read-only render of <file>" banner and "Close file". The file adds no revision and nothing reaches the model: the revision picker, `.seq` export, "Reference in chat" and `R` are hidden, and the inspector has no recipe or change history. A chat navigation or chip click closes the file first. A file pypulseq cannot read shows a toast and leaves the session's sequence shown.
- **States:**
  - empty: the "Start from template" page, saying "No sequence built yet", with "Build gre2d with defaults" and "Open .seq…" in its header;
  - building: a spinner on the revision control;
  - build failed: a banner with the error and recipe line, the traceback, and "Reference error in chat", while the last good revision stays shown;
  - backend unavailable: a banner with Retry;
  - timing violations.
- **Theme:** the viewer follows DSH's active theme. It reads the color scheme from DSH's theme service (`ctx.theme`, `@deepseek-ai/dsh-client-ui-theme`) and repaints in place on `theme/change`, so switching Appearance in DSH settings, or the OS scheme while DSH follows the system, re-themes the waveforms, overview and panels without a reload. A registered DSH theme uses the light or dark palette its `colorScheme` builds on. There is no separate viewer switch.
- **Live update:** a new revision re-renders in place, keeping zoom and selection; it reopens the viewer unless the user closed it for that session. A selection that no longer resolves is cleared with a toast. Changed events flash amber for 1.5 s.

### k-space trajectory tab

A second right-sidebar page type, `pulseos-trajectory` ("k-space"), plots the readouts of the revision the viewer shows in k-space (`computeTrajectory` from `@pulseos/seq-protocol`).

- **Opening:** a left click on an ADC event in the waveform viewer opens the tab with that readout instance highlighted; the inspector's "k-space trajectory" action does the same for a selected ADC event, block or role (role-level IDs highlight every instance). The tab opens in a new pane beside the viewer when the sidebar can split, and an open tab is revealed where it is. It is also in the sidebar guide as "k-space trajectory".
- **Highlight:** the focused readouts are drawn in the accent colour with their samples and a ring at the first sample; every other readout is greyed out. Without a focus all readouts are drawn alike. ‹ › (or `[` `]`) step to the previous or next readout; clicking a trajectory in the plot focuses it; "Show in sequence" selects and frames it in the viewer.
- **2D and 3D:** a trajectory whose kz extent exceeds 1% of the in-plane extent opens in 3D, otherwise in 2D; the 2D / 3D switch changes it.
  - 2D plots kx against ky with a grid in 1/m. Drag pans, the wheel zooms around the pointer.
  - 3D is an orthographic view with the kx, ky and kz axes and the covered k-space box. Drag rotates, Shift-drag (or a right-button drag) pans, the wheel zooms.
  - Keys: `+`/`−` zoom, arrows pan (2D) or rotate (3D; Shift pans), `0` or double-click resets the view, `Esc` clears the focus.
- **Play mode:** ▶ (or space) animates how the trajectory is traversed: the readouts in scope are revealed sample by sample in acquisition order, with a marker on the current sample and its sample number and time within the readout. The scope is the selected readout(s) or all readouts; the speed is 0.25× to 16×, where 1× plays an average readout in 2 s. The slider scrubs.

### References in chat

- **Composer:** "Reference in chat" (or `R`) inserts a chip for `[[<id>|r<rev>]]`. Typing `@` offers a "Sequence" group of elements to insert the same way. The model receives the token text, and `@pulseos/seq-refs` adds the element's description.
- **Sent user messages:** tokens render as chips through a user-text rule.
  - A chip shows a channel dot, a short label and the revision badge.
  - States: current; changed (amber `r1→r2`); gone (struck through); unresolved (red).
  - Chip and assistant-reference colors switch with DSH's palette selector, `body[data-ds-dark-theme]`.
  - Hovering highlights the element in the viewer. Clicking opens the viewer and selects the element, switching to the chip's revision when the element is gone now.
- **Assistant text:** DSH has no inline-token seam for assistant markdown, and rewriting React-owned DOM would break re-renders. Tokens are therefore styled with the CSS Custom Highlight API (red wavy for unknown IDs), and clicks and hovers are resolved by hit-testing the caret position.

## Model Experience

### Reference tokens the viewer inserts into user messages

#### What the model sees

Indirectly, through user text. "Reference in chat" and the `@` source insert `[[<element id>|r<rev>]]` into the user's message, and `@pulseos/seq-refs` adds the context for each token. The viewer itself sends nothing to the model.

#### Token effect

Indirectly, through user text: one short token per inserted reference, plus the context that `@pulseos/seq-refs` adds for it.

#### KV Cache effect

Indirectly, through user text, which is appended to the conversation.

## Known Limitations and Deferred Work

Deferred to M5:
- **Compare mode** (overlay and stacked) and the inspector's change list across arbitrary revisions. Today Changes compares with the parent revision only.
- **Revision cards in chat** at the end of a turn.
- **Restore from the revision picker.** Restore today goes through chat (`seq_restore`).

Not yet built:
- **References across sequences** — `[[id]]` chips and assistant references resolve against the active sequence. Two sequences from the same recipe share element IDs (`gre2d:…`), so a reference made while another sequence was active resolves against the one active now.
- **Parameters for pypulseq templates** — the vendored examples have no `PARAMS`; their values live in the recipe's `main()` and change through `seq_edit_recipe`. Their derived roles have no recipe source lines.
- **Uploading sequence generation code** — only `.seq` files are rendered (POS-43).
- **k-space lines for non-Cartesian or blipped readouts** — `ky`/`kz` count gradient area that ends before the first ADC's centre in each repetition, so they suit Cartesian phase/partition encoding; a gradient played during the ADC is not counted, and later ADCs in the same repetition are not addressable by k-space line (use loop indices or an element ID).
- **Narrow-screen layouts** — below 900 px only the recipe pane is hidden; the tab and bottom-sheet layouts are not built.
- **Measure tool, phase-encode ladder overlay, URL-hash view state, drag-to-composer and `[[` autocomplete.** The `@` source replaces `[[`, because DSH trigger characters are only `/` and `@`.
- **Property source tags** (param, derived, code) in the inspector.
- **Resizable inspector and per-track scale toggle** — fixed height and a shared gradient scale only.
- **Envelope decimation** — events narrower than 2 px are drawn as peak bars, not min/max envelopes; large sequences have not been profiled for 60 fps.
- **k-space trajectory** — the tab plots ADC samples only, not the path between readouts (prephasers, rewinders); the 3D view is orthographic without depth cues; readouts cannot be referenced in chat from the tab. See `@pulseos/seq-protocol` for the approximations of the trajectory itself.
- **Theme tokens** — the viewer follows DSH's light/dark scheme but keeps its own palette per scheme; DSH token overrides (`--dsw-*`) from a custom theme do not recolor the waveforms.
