/**
 * "Start from template": a gallery of the bundled templates with waveform thumbnails, a preview
 * dialog per template, and a "Start from scratch" card that hands a description to the model in chat.
 * Building a template adds the session's next revision; earlier revisions stay in the history.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Channel, SequenceTemplate } from '@pulseos/seq-protocol'
import { CHANNELS, formatDuration } from './geometry.ts'
import { templatePreview, type TemplatePreview } from './previews.ts'
import { SCRATCH_IDEAS, scratchPrompt } from './scratch.ts'
import type { ViewerSnapshot, ViewerStore } from './store.ts'
import type { ViewerActions } from './Viewer.tsx'
import styles from './picker.module.css'

type Filter = 'all' | 'pulseos' | 'pypulseq'
const SCRATCH = '\u0000scratch'

const LANE_LABELS: Record<Channel, string> = { rf: 'RF', gz: 'Gz', gy: 'Gy', gx: 'Gx', adc: 'ADC' }

function originLabel(t: SequenceTemplate): string {
  return t.origin === 'pulseos' ? 'PulseOS' : 'pypulseq example'
}

function matches(t: SequenceTemplate, filter: Filter, query: string): boolean {
  if (filter === 'pulseos' && t.origin !== 'pulseos') return false
  if (filter === 'pypulseq' && t.origin === 'pulseos') return false
  const q = query.trim().toLowerCase()
  return q === '' || `${t.title} ${t.description} ${t.name}`.toLowerCase().includes(q)
}

/** Waveform lanes of a preview as SVG: a thumbnail (no labels) or the large preview. */
export function Waveform({ preview, large = false }: { preview: TemplatePreview; large?: boolean }) {
  const n = preview.tracks.rf.length
  const lane = large ? 34 : 15
  const gap = large ? 6 : 3
  const width = 400
  const height = CHANNELS.length * (lane + gap) - gap
  const x = (i: number) => (i / Math.max(1, n - 1)) * width
  return (
    <svg className={large ? styles.waveLarge : styles.wave} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img"
      aria-label={`${preview.shownRepetitions === 1 ? 'One repetition' : `${preview.shownRepetitions} repetitions`}: RF, gradients and ADC`}>
      {CHANNELS.map((channel, row) => {
        const top = row * (lane + gap)
        const values = preview.tracks[channel]
        if (channel === 'adc') {
          const runs: [number, number][] = []
          values.forEach((v, i) => {
            if (v <= 0) return
            const last = runs.at(-1)
            if (last !== undefined && last[1] === i - 1) last[1] = i
            else runs.push([i, i])
          })
          const mid = top + lane / 2
          return (
            <g key={channel}>
              <line x1={0} x2={width} y1={mid} y2={mid} className={styles.baseline} />
              {runs.map(([a, b]) => <rect key={a} x={x(a)} y={top + lane * 0.2} width={Math.max(1.5, x(b) - x(a) + width / n)} height={lane * 0.6} rx={1} style={{ fill: 'var(--adc)' }} />)}
            </g>
          )
        }
        // RF magnitude grows up from the lane's bottom; gradients swing around its middle.
        const base = channel === 'rf' ? top + lane - 1 : top + lane / 2
        const amp = channel === 'rf' ? lane - 2 : lane / 2 - 1
        const points = values.map((v, i) => `${x(i).toFixed(1)},${(base - (v / 100) * amp).toFixed(1)}`)
        const area = `M0,${base} L${points.join(' L')} L${width},${base} Z`
        return (
          <g key={channel}>
            <line x1={0} x2={width} y1={base} y2={base} className={styles.baseline} />
            <path d={area} style={{ fill: `var(--${channel})`, fillOpacity: 0.22, stroke: `var(--${channel})` }} strokeWidth={1} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
          </g>
        )
      })}
      {preview.breaks.map(b => {
        // An idle stretch cut out of the picture: a gap with two slanted strokes, like an axis break.
        const bx = b.at * width
        const w = large ? 7 : 6
        return (
          <g key={b.at} className={styles.break}>
            <title>{`${formatDuration(b.seconds)} idle, not drawn`}</title>
            <rect x={bx - w / 2} y={-1} width={w} height={height + 2} />
            <line x1={bx - w / 2 - 1.5} x2={bx - w / 2 + 1.5} y1={height + 1} y2={-1} />
            <line x1={bx + w / 2 - 1.5} x2={bx + w / 2 + 1.5} y1={height + 1} y2={-1} />
          </g>
        )
      })}
    </svg>
  )
}

function Thumbnail({ name }: { name: string }) {
  const preview = templatePreview(name)
  return preview === undefined
    ? <div className={styles.noPreview}>No preview</div>
    : <Waveform preview={preview} />
}

export interface TemplatePageProps {
  snap: ViewerSnapshot
  store: ViewerStore
  actions: ViewerActions
  /** A sequence exists, so the page can close back to it. */
  closable: boolean
  /** More header actions (the empty session's quick build and "Open .seq…"). */
  extra?: ReactNode
}

export function TemplatePage({ snap, store, actions, closable, extra }: TemplatePageProps) {
  const templates = useMemo(() => snap.templates ?? [], [snap.templates])
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const shown = templates.filter(t => matches(t, filter, query))
  const busy = snap.state?.building === true || snap.status !== 'ready'
  const nextRev = (snap.state?.revisions.at(-1)?.rev ?? 0) + 1
  const counts = { all: templates.length, pulseos: templates.filter(t => t.origin === 'pulseos').length, pypulseq: templates.filter(t => t.origin !== 'pulseos').length }
  const returnFocus = useRef<HTMLElement | null>(null)

  const show = (name: string | null) => {
    if (name !== null && open === null) returnFocus.current = document.activeElement as HTMLElement | null
    setOpen(name)
    if (name === null) setTimeout(() => { returnFocus.current?.focus() }, 0)
  }
  const use = (name: string) => { void store.buildTemplate(name) }

  return (
    <div className={styles.page} aria-label="Start from template">
      <header className={styles.head}>
        <div className={styles.headText}>
          <h2 className={styles.title}>Start from template</h2>
          <p className={styles.sub}>
            {nextRev === 1
              ? 'No sequence built yet. Pick a template to build the first revision, start from scratch, or ask in chat.'
              : `A template builds as r${nextRev}; earlier revisions stay in the history.`}
          </p>
        </div>
        {extra}
        {closable && (
          <button type="button" className={styles.back} onClick={() => { store.setPicker(false) }}>
            ← Back to r{snap.state?.revisions.at(-1)?.rev}
          </button>
        )}
      </header>
      <div className={styles.controls}>
        <div className={styles.filters} role="radiogroup" aria-label="Template source">
          {(['all', 'pulseos', 'pypulseq'] as const).map(f => (
            <button key={f} type="button" role="radio" aria-checked={filter === f} className={filter === f ? styles.filterOn : styles.filter} onClick={() => { setFilter(f) }}>
              {f === 'all' ? 'All' : f === 'pulseos' ? 'PulseOS' : 'pypulseq examples'} <span className={styles.count}>{counts[f]}</span>
            </button>
          ))}
        </div>
        <input className={styles.search} type="search" placeholder="Search templates" aria-label="Search templates" value={query} onChange={(e) => { setQuery(e.target.value) }} />
      </div>
      <div className={styles.scroll}>
        <ul className={styles.grid} aria-label="Templates">
          <li>
            <button type="button" className={`${styles.card} ${styles.scratch}`} onClick={() => { show(SCRATCH) }} aria-haspopup="dialog">
              <span className={styles.scratchArt} aria-hidden="true"><span>+</span></span>
              <span className={styles.cardTitle}>Start from scratch</span>
              <span className={styles.cardMeta}>Describe a sequence; the model writes the recipe in chat</span>
            </button>
          </li>
          {snap.templates === null && <li className={styles.loading}>Loading templates…</li>}
          {shown.map(t => {
            const preview = templatePreview(t.name)
            return (
              <li key={t.name}>
                <button
                  type="button"
                  className={styles.card}
                  aria-haspopup="dialog"
                  data-template={t.name}
                  title={`${t.title}: ${t.description}`}
                  onClick={() => { show(t.name) }}
                  onDoubleClick={() => { if (!busy) use(t.name) }}
                >
                  <span className={styles.thumb}><Thumbnail name={t.name} /></span>
                  <span className={styles.cardTitle}>{t.title}</span>
                  <span className={styles.cardMeta}>
                    <span className={t.origin === 'pulseos' ? styles.tagOwn : styles.tag}>{t.origin === 'pulseos' ? 'PulseOS' : 'pypulseq'}</span>
                    {preview !== undefined && <span>{preview.stats.repetitions} rep · {formatDuration(preview.stats.duration)}</span>}
                  </span>
                </button>
              </li>
            )
          })}
          {snap.templates !== null && shown.length === 0 && (
            <li className={styles.noMatch}>
              No template matches “{query}”.
              <button type="button" className={styles.linkish} onClick={() => { setQuery(''); setFilter('all') }}>Clear search</button>
            </li>
          )}
        </ul>
      </div>
      {open === SCRATCH && <ScratchDialog actions={actions} busy={snap.state?.building === true} onClose={() => { show(null) }} onSent={() => { show(null); store.setPicker(false) }} />}
      {open !== null && open !== SCRATCH && (() => {
        const index = shown.findIndex(t => t.name === open)
        const template = templates.find(t => t.name === open)
        if (template === undefined) return null
        const step = (delta: number) => {
          if (shown.length === 0) return
          const next = shown[(Math.max(0, index) + delta + shown.length) % shown.length]!
          setOpen(next.name)
        }
        return <PreviewDialog template={template} nextRev={nextRev} busy={busy} building={snap.state?.building === true} onUse={() => { use(template.name) }} onClose={() => { show(null) }} onStep={shown.length > 1 ? step : null} position={index < 0 ? null : [index + 1, shown.length]} />
      })()}
    </div>
  )
}

/** Modal shell: Escape and the backdrop close it, focus moves in and stays in. */
function Dialog({ label, onClose, onKey, children }: { label: string; onClose: () => void; onKey?: (event: React.KeyboardEvent) => void; children: React.ReactNode }) {
  const box = useRef<HTMLDivElement | null>(null)
  useEffect(() => { box.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus() }, [label])
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') { event.stopPropagation(); onClose(); return }
    if (event.key === 'Tab' && box.current !== null) {
      const items = [...box.current.querySelectorAll<HTMLElement>('button:not(:disabled), textarea, input, [tabindex="0"]')]
      const first = items[0]
      const last = items.at(-1)
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
      return
    }
    onKey?.(event)
  }
  return (
    <div className={styles.backdrop} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div ref={box} className={styles.dialog} role="dialog" aria-modal="true" aria-label={label} onKeyDown={onKeyDown}>
        {children}
      </div>
    </div>
  )
}

interface PreviewDialogProps {
  template: SequenceTemplate
  nextRev: number
  busy: boolean
  building: boolean
  onUse: () => void
  onClose: () => void
  onStep: ((delta: number) => void) | null
  position: [number, number] | null
}

function PreviewDialog({ template, nextRev, busy, building, onUse, onClose, onStep, position }: PreviewDialogProps) {
  const preview = templatePreview(template.name)
  const onKey = (event: React.KeyboardEvent) => {
    if ((event.target as HTMLElement).closest('textarea, input')) return
    if (onStep !== null && event.key === 'ArrowRight') { event.preventDefault(); onStep(1) }
    if (onStep !== null && event.key === 'ArrowLeft') { event.preventDefault(); onStep(-1) }
  }
  const stats: [string, string][] = preview === undefined ? [] : [
    ['Duration', formatDuration(preview.stats.duration)],
    ['Repetitions', String(preview.stats.repetitions)],
    ['Repetition span', formatDuration(preview.stats.repetitionTime)],
    ['Blocks', preview.stats.blocks.toLocaleString('en-US')],
    ['RF pulses', preview.stats.rfPulses.toLocaleString('en-US')],
    ['Peak gradient', `${preview.stats.peakGradient.toFixed(1)} mT/m`],
    ['Parameters', preview.stats.params === 0 ? 'none · edit the recipe' : String(preview.stats.params)],
    ['Timing check', preview.stats.timingErrors === 0 ? 'clean' : `${preview.stats.timingErrors} errors`],
  ]
  return (
    <Dialog label={`Preview: ${template.title}`} onClose={onClose} onKey={onKey}>
      <div className={styles.dialogHead}>
        <div>
          <div className={styles.dialogTitle}>{template.title}</div>
          <div className={styles.dialogSub}><span className={template.origin === 'pulseos' ? styles.tagOwn : styles.tag}>{originLabel(template)}</span> <code>{template.name}</code></div>
        </div>
        <span className={styles.spacer} />
        {onStep !== null && (
          <span className={styles.stepper}>
            <button type="button" className={styles.iconButton} aria-label="Previous template" title="Previous template (←)" onClick={() => { onStep(-1) }}>‹</button>
            {position !== null && <span className={styles.position}>{position[0]} / {position[1]}</span>}
            <button type="button" className={styles.iconButton} aria-label="Next template" title="Next template (→)" onClick={() => { onStep(1) }}>›</button>
          </span>
        )}
        <button type="button" className={styles.iconButton} aria-label="Close preview" onClick={onClose}>✕</button>
      </div>
      <div className={styles.dialogBody}>
        {preview === undefined
          ? <div className={`${styles.previewBox} ${styles.noPreview}`}>No preview for this template yet. Build it to see the waveforms.</div>
          : (
            <figure className={styles.previewBox}>
              <div className={styles.previewPlot}>
                <div className={styles.laneLabels} aria-hidden="true">{CHANNELS.map(c => <span key={c} style={{ color: `var(--${c})` }}>{LANE_LABELS[c]}</span>)}</div>
                <Waveform preview={preview} large />
              </div>
              <figcaption className={styles.caption}>
                <span>0</span>
                <span>
                  {preview.firstRepetition === 0
                    ? preview.shownRepetitions === 1 ? 'First repetition' : `First ${preview.shownRepetitions} repetitions`
                    : `Repetitions ${preview.firstRepetition + 1}–${preview.firstRepetition + preview.shownRepetitions}, after ${preview.firstRepetition} without readout`}
                  {preview.breaks.length > 0 && ` · ${preview.breaks.length === 1 ? 'one idle stretch' : `${preview.breaks.length} idle stretches`} (${formatDuration(preview.breaks.reduce((sum, b) => sum + b.seconds, 0))}) cut`}
                </span>
                <span>{formatDuration(preview.window.t1 - preview.window.t0)}</span>
              </figcaption>
            </figure>
          )}
        <div className={styles.details}>
          <p className={styles.description}>{template.description}</p>
          {preview !== undefined && preview.roles.length > 0 && (
            <div className={styles.roles} aria-label="Roles">
              {preview.roles.slice(0, 10).map(r => <span key={r} className={styles.role}>{r}</span>)}
              {preview.roles.length > 10 && <span className={styles.faint}>+{preview.roles.length - 10} more</span>}
            </div>
          )}
          {stats.length > 0 && (
            <dl className={styles.stats}>
              {stats.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
            </dl>
          )}
          <p className={styles.origin}>Source: {template.origin}</p>
        </div>
      </div>
      <div className={styles.dialogFoot}>
        <span className={styles.footNote}>Builds as <b>r{nextRev}</b>{nextRev > 1 ? '; earlier revisions stay in the history.' : '.'}</span>
        <span className={styles.spacer} />
        <button type="button" className={styles.secondary} onClick={onClose}>Cancel</button>
        <button type="button" className={styles.cta} data-autofocus disabled={busy} onClick={onUse}>{building ? 'Building…' : 'Use this template'}</button>
      </div>
    </Dialog>
  )
}

function ScratchDialog({ actions, busy, onClose, onSent }: { actions: ViewerActions; busy: boolean; onClose: () => void; onSent: () => void }) {
  const [text, setText] = useState('')
  const [status, setStatus] = useState<'idle' | 'sending' | 'failed'>('idle')
  const field = useId()
  const submit = async () => {
    if (text.trim() === '' || status === 'sending') return
    setStatus('sending')
    const ok = await actions.send(scratchPrompt(text))
    if (ok) onSent()
    else setStatus('failed')
  }
  return (
    <Dialog label="Start from scratch" onClose={onClose}>
      <div className={styles.dialogHead}>
        <div>
          <div className={styles.dialogTitle}>Start from scratch</div>
          <div className={styles.dialogSub}>Describe the sequence. The model writes a new recipe in chat and builds it as the next revision.</div>
        </div>
        <span className={styles.spacer} />
        <button type="button" className={styles.iconButton} aria-label="Close" onClick={onClose}>✕</button>
      </div>
      <div className={styles.scratchBody}>
        <label className={styles.fieldLabel} htmlFor={field}>What should the sequence do?</label>
        <textarea
          id={field}
          className={styles.textarea}
          data-autofocus
          rows={4}
          placeholder="e.g. 2D spin echo, 256 × 256, TE 15 ms, TR 500 ms, 5 slices"
          value={text}
          onChange={(e) => { setText(e.target.value); if (status === 'failed') setStatus('idle') }}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void submit() } }}
        />
        <div className={styles.ideas}>
          <span className={styles.faint}>Ideas</span>
          {SCRATCH_IDEAS.map(idea => <button key={idea} type="button" className={styles.idea} onClick={() => { setText(idea) }}>{idea}</button>)}
        </div>
        <ol className={styles.howto}>
          <li>Your description is sent to the chat as a message.</li>
          <li>The model drafts a pypulseq recipe and builds it with the sequence tools.</li>
          <li>The new revision opens here; refine it by chatting or by referencing elements.</li>
        </ol>
        {status === 'failed' && <div className={styles.error} role="alert">Could not send to the chat. Check that the session is open and try again.</div>}
      </div>
      <div className={styles.dialogFoot}>
        <span className={styles.footNote}>{busy ? 'A build is running; the message queues behind it.' : <><kbd>⌘</kbd> <kbd>Enter</kbd> to send</>}</span>
        <span className={styles.spacer} />
        <button type="button" className={styles.secondary} onClick={onClose}>Cancel</button>
        <button type="button" className={styles.cta} disabled={text.trim() === '' || status === 'sending'} onClick={() => { void submit() }}>
          {status === 'sending' ? 'Sending…' : 'Generate in chat'}
        </button>
      </div>
    </Dialog>
  )
}
