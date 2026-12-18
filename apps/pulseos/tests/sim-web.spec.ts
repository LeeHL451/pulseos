/**
 * Browser test of the Simulation page on the real composition: `dsh web` with the PulseOS overlay,
 * the fake engine (a real MCP server over stdio), a scripted keyless model and Chromium. Covers the
 * page's states (empty, running, result, stale, failed, engine unavailable), its three views, ADC
 * names on hover, and `[[sim:...]]` references from the page into chat and back to the model.
 * Set PULSEOS_SCREENSHOTS=<dir> to keep screenshots.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { diagnose, findChromium } from './browser.ts'
import { startScriptedLlm, type ScriptedLlm } from './scripted-llm.ts'
import { makeFakeProject, type FakeProject } from '../../../packages/sim/service/tests/fake-uv.ts'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const executablePath = findChromium()
const landlockAbi = Number(spawnSync(join(repo, 'python/.venv/bin/python'), ['-c', 'from pulseos_seq.confine import abi_version; print(abi_version())'], { encoding: 'utf8' }).stdout.trim() || 0)

/** Overlay lines of a managed local engine on a fake uv project; the fake `uv` of each project is `uv` on its own PATH entry. */
const managedEngine = (id: string, fake: FakeProject) =>
  `      ${id}:\n        launcher: local\n        project: ${JSON.stringify(fake.project)}\n        script: ${fake.script}\n        defaultPhantom: tubes\n        env: { FAKE_PHANTOMS: ${JSON.stringify(fake.phantomDir)} }\n`

const INLINE_POOLS = 'water_pool: {f: 1, t1: 1, t2: 0.1}\nmt_pool: {f: 0.1, t1: 1, t2: 1e-5, k: 20, dw: 0}\ncest_pool:\n  amide: {f: 0.001, t1: 1, t2: 0.1, k: 30, dw: 3.5}\nb0: 3\n'

describe.skipIf(executablePath === undefined)('simulation page in dsh web', () => {
  let llm: ScriptedLlm
  let scratch: string
  let child: ChildProcess
  let browser: Browser
  let page: Page
  let log = ''
  let quick: FakeProject
  let slow: FakeProject
  const shots = process.env.PULSEOS_SCREENSHOTS
  const shot = async (name: string) => { if (shots) await page.screenshot({ path: join(shots, `sim-${name}.png`) }) }
  const panel = () => page.locator('[data-pulseos-sim]')
  /** Engine states as the panel's state route reports them (for failure diagnostics). */
  const engineStates = async (): Promise<string> => String(await page.evaluate(`(async () => {
    const id = document.querySelector('[data-pulseos-sim]')?.getAttribute('data-pulseos-sim')
    const state = await (await fetch('/api/pulseos.sim.state?sessionId=' + id)).json()
    return JSON.stringify({ engines: state.engines.map(e => e.id + ':' + e.status), jobs: state.jobs })
  })()`).catch(() => '(state route unreachable)'))
  const say = async (text: string) => {
    const composer = page.locator('[contenteditable="true"]').last()
    await composer.click()
    await page.keyboard.type(text)
    await page.keyboard.press('Enter')
  }

  beforeAll(async () => {
    if (shots) mkdirSync(shots, { recursive: true })
    llm = await startScriptedLlm([
      { tool: 'sim_run', input: { cause: 'simulate before building' } },
      { text: 'Build the sequence first.' },
      { tool: 'seq_build', input: { cause: 'initial 2D GRE build' } },
      { text: 'Built r1.' },
      { tool: 'sim_run', input: { phantom: 'tubes', cause: 'baseline contrast' } },
      { text: 'Simulated [[sim:r1/tubes]].' },
      { text: 'The short-T1 vial is brightest.' },
      { tool: 'seq_set_params', input: { params: [{ name: 'flip_angle', value: 30 }], cause: 'flip 15 -> 30 deg' } },
      { text: 'Raised the flip angle.' },
      { tool: 'sim_run', input: { phantom: 'broken', params: 'brainweb-3t-gm', cause: 'a phantom that fails' } },
      { text: 'That simulation failed.' },
      { tool: 'sim_run', input: { phantom: 'tubes', params_yaml: INLINE_POOLS, params_name: 'inline-pools', cause: 'a set with exchange pools' } },
      { text: 'Simulated with exchange pools.' },
    ])
    scratch = mkdtempSync(join(tmpdir(), 'pulseos-sim-web-'))
    // Two managed local engines on fake uv projects: `managed` sets up in about 2.5 s, `slowly` takes a minute (to cancel).
    mkdirSync(join(scratch, 'managed'))
    mkdirSync(join(scratch, 'slowly'))
    quick = await makeFakeProject(join(scratch, 'managed'))
    slow = await makeFakeProject(join(scratch, 'slowly'))
    await quick.mark('uv-delay', '8')
    await slow.mark('uv-delay', '60')
    const overlay = join(scratch, 'test.patch.yml')
    writeFileSync(overlay, `- id: pulseos-seq-service\n  config:\n    dataDir: ${JSON.stringify(join(scratch, 'data'))}\n    confine: ${landlockAbi >= 4}\n`
      + `- id: pulseos-sim-service\n  config:\n    dataDir: ${JSON.stringify(join(scratch, 'data'))}\n    defaultEngine: fake\n    defaultPhantom: tubes\n    uv: ${JSON.stringify(quick.uv)}\n    libraryBaseUrl: http://127.0.0.1:1\n    defaultParams: { brainweb-axial: brainweb-3t, tubes: tubes-3t, voxel: brainweb-3t-wm, brain-cest: brainweb-3t }\n    engines:\n`
      + `      fake:\n        launcher: fake\n        fakeDelayMs: 40\n      exchanging:\n        launcher: fake\n        fakeDelayMs: 40\n        exchange: true\n${managedEngine('managed', quick)}${managedEngine('slowly', slow)}      down:\n        launcher: local\n        command: [${JSON.stringify(join(scratch, 'no-such-engine'))}]\n`
      + `- id: workspace-controller\n  config:\n    documentsDirectory: ${JSON.stringify(join(scratch, 'Documents'))}\n`)
    child = spawn(process.execPath, [join(repo, 'scripts/dsh.mjs'), 'web', '--patch', overlay, '--no-open', '--host', '127.0.0.1', '--port', '0'], {
      env: { ...process.env, DSH_HOME: join(scratch, 'home'), DEEPSEEK_BASE_URL: llm.url, DEEPSEEK_API_KEY: 'mock-key' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout!.on('data', (c: Buffer) => { log += c.toString() })
    child.stderr!.on('data', (c: Buffer) => { log += c.toString() })
    let url: string | undefined
    for (let i = 0; i < 360 && url === undefined; i++) {
      await new Promise(resolve => setTimeout(resolve, 500))
      url = /dsh web: (http\S+)/.exec(log)?.[1]
      if (child.exitCode !== null) throw new Error(`dsh web exited:\n${log}`)
    }
    if (url === undefined) throw new Error(`dsh web did not start:\n${log}`)
    browser = await chromium.launch({ executablePath: executablePath! })
    page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.goto(url)
    await page.getByRole('button', { name: 'Continue' }).click({ timeout: 30_000 }).catch(() => undefined)
  }, 240_000)

  afterEach(async (context) => {
    if (context.task.result?.state === 'fail' && page !== undefined) await diagnose(page, `sim-web-${context.task.name.replace(/\W+/g, '-')}`, log)
  })

  afterAll(async () => {
    await browser?.close()
    child?.kill('SIGTERM')
    await llm?.close()
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  })

  it('opens beside the Sequence tab when the model simulates, empty before a build', async () => {
    await say('Simulate the sequence')
    await page.getByText('Build the sequence first.').waitFor({ timeout: 60_000 })
    await panel().locator('[data-pulseos-sim-empty="no-sequence"]').waitFor({ timeout: 30_000 })
    await expect.poll(() => page.getByRole('tab', { name: /Simulation/ }).count(), { timeout: 10_000 }).toBeGreaterThan(0)
    await shot('1-empty')
  }, 90_000)

  it('shows progress while running, then the simulated image and tissue means', async () => {
    await say('Build the 2D GRE')
    await page.getByText('Built r1.').waitFor({ timeout: 60_000 })
    await page.getByRole('tab', { name: /Simulation/ }).first().click()
    await panel().locator('[data-pulseos-sim-empty="no-run"]').waitFor({ timeout: 30_000 })
    await panel().getByRole('button', { name: 'Load phantoms' }).click()
    await expect.poll(() => panel().getByRole('combobox', { name: 'Phantom' }).locator('option').count(), { timeout: 15_000 }).toBeGreaterThan(1)
    await say('Simulate it on the tubes')
    await panel().getByRole('status', { name: 'Simulation progress' }).waitFor({ timeout: 30_000 })
    await expect.poll(async () => (await panel().getByRole('status', { name: 'Simulation progress' }).textContent({ timeout: 2000 }).catch(() => '')) ?? '', { timeout: 15_000 }).toMatch(/line \d+\/64/)
    await shot('2-running')
    const image = panel().locator('canvas[role="img"]')
    await expect.poll(() => image.getAttribute('data-loaded'), { timeout: 30_000 }).toBe('true')
    expect(await image.getAttribute('aria-label')).toBe('Simulated image magnitude, r1, tubes')
    await expect.poll(() => panel().getByRole('table', { name: 'Mean signal per tissue' }).locator('tr').count(), { timeout: 10_000 }).toBe(6)
    // Non-black pixels: the vials are drawn.
    const lit = await page.evaluate(`(() => {
      const c = document.querySelector('[data-pulseos-sim] canvas[role="img"]'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
      let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 60) n++; return n
    })()`)
    expect(lit).toBeGreaterThan(100)
    await shot('3-image')
    const box = (await image.boundingBox())!
    await page.mouse.move(box.x + 40, box.y + 40)
    await page.mouse.down({ button: 'right' })
    await page.mouse.move(box.x + 80, box.y + 80)
    await page.mouse.up({ button: 'right' })
    await panel().getByRole('button', { name: 'Reset window' }).click()
  }, 120_000)

  it('switches to k-space and to the signal, naming the hovered ADC event', async () => {
    await panel().getByRole('tab', { name: 'k-space' }).click()
    await expect.poll(() => panel().locator('canvas[role="img"]').getAttribute('aria-label')).toBe('Simulated k-space (log magnitude), r1, tubes')
    await shot('4-kspace')
    await panel().getByRole('tab', { name: 'Signal' }).click()
    const canvas = panel().locator('canvas[role="img"]')
    await expect.poll(() => canvas.getAttribute('data-loaded'), { timeout: 15_000 }).toBe('true')
    const box = (await canvas.boundingBox())!
    await page.mouse.move(box.x + box.width * (32.5 / 64), box.y + box.height / 2)
    const tip = panel().locator('[data-pulseos-sim-adc]')
    await expect.poll(() => tip.getAttribute('data-pulseos-sim-adc'), { timeout: 10_000 }).toBe('gre2d:readout.adc@slice=0,line=32')
    expect(await tip.textContent()).toContain('k-space centre')
    await shot('5-signal')
    await panel().getByRole('tab', { name: 'Image' }).click()
  }, 60_000)

  it('references the run in chat; the model receives the run summary', async () => {
    await panel().getByRole('button', { name: /Reference in chat/ }).click()
    await page.keyboard.type(' which vial is brightest?')
    await page.keyboard.press('Enter')
    const chip = page.locator('[data-pulseos-sim-chip="r1/tubes"]').first()
    await chip.waitFor({ timeout: 30_000 })
    expect(await chip.getAttribute('aria-label')).toBe('Simulation: r1 on tubes')
    const sent = () => JSON.stringify(llm.requests.find(r => JSON.stringify(r.messages).includes('which vial is brightest'))?.messages ?? '')
    await expect.poll(sent, { timeout: 30_000 }).toContain('[[sim:r1/tubes]]')
    expect(sent()).toContain('<simulation-references>')
    expect(sent()).toContain('Mean signal per tissue')
    await page.getByText('The short-T1 vial is brightest.').waitFor({ timeout: 30_000 })
    await shot('6-chip')
  }, 90_000)

  it('marks the run stale after a new revision and simulates the new one from the page', async () => {
    await say('Raise the flip angle to 30 degrees')
    await page.getByText('Raised the flip angle.').waitFor({ timeout: 60_000 })
    const stale = panel().locator('[data-pulseos-sim-stale]')
    await stale.waitFor({ timeout: 30_000 })
    expect(await stale.textContent()).toContain('r1 → r2')
    await shot('7-stale')
    await stale.getByRole('button', { name: 'Simulate r2' }).click()
    await expect.poll(() => panel().locator('canvas[role="img"]').getAttribute('aria-label'), { timeout: 30_000 }).toBe('Simulated image magnitude, r2, tubes')
    expect(await stale.count()).toBe(0)
  }, 120_000)

  it('shows a failed simulation with Retry', async () => {
    await say('Simulate the broken phantom')
    await page.getByText('That simulation failed.').waitFor({ timeout: 60_000 })
    const failed = panel().locator('[data-pulseos-sim-failed]')
    await failed.waitFor({ timeout: 30_000 })
    expect(await failed.textContent()).toContain('the fake engine failed on purpose')
    expect(await failed.getByRole('button', { name: 'Retry' }).count()).toBe(1)
    await shot('8-failed')
  }, 90_000)

  it('lists the parameter sets of the phantom, shows a run with a non-default set', async () => {
    const picker = panel().getByRole('combobox', { name: 'Parameter set' })
    expect(await picker.inputValue()).toBe('tubes-3t')
    const options = await picker.locator('option').evaluateAll(nodes => nodes.map(n => ({ value: n.getAttribute('value'), text: n.textContent, disabled: n.hasAttribute('disabled'), title: n.getAttribute('title') })))
    expect(options[0]).toMatchObject({ value: 'tubes-3t', text: 'Relaxation tubes at 3 T (default)', disabled: false })
    expect(options.some(o => o.value === 'brainweb-3t')).toBe(false)
    const implicit = options.findIndex(o => o.value === 'tubes-3t-wm-like')
    expect(implicit).toBeGreaterThan(0)
    expect(options.some(o => o.value === 'Wang_3T--GM_3T_001_bmsim')).toBe(false)
    await panel().getByRole('button', { name: /MT\/CEST sets/ }).click()
    const wang = picker.locator('option[value="Wang_3T--GM_3T_001_bmsim"]')
    expect(await wang.isDisabled()).toBe(false)
    expect(await wang.getAttribute('title')).toContain('the first simulation with it downloads it')
    await panel().getByRole('button', { name: /MT\/CEST sets/ }).click()
    await shot('9a-params')
    await picker.selectOption('tubes-3t-wm-like')
    await panel().getByRole('button', { name: /Simulate/ }).first().click()
    await expect.poll(() => panel().getByText('params tubes-3t-wm-like').count(), { timeout: 30_000 }).toBeGreaterThan(0)
    expect(await panel().getByRole('combobox', { name: 'Run' }).locator('option').nth(1).textContent()).toContain('r2 · tubes · tubes-3t-wm-like')
    await panel().getByRole('combobox', { name: 'Phantom' }).selectOption('brainweb-axial')
    expect(await picker.inputValue()).toBe('brainweb-3t')
    await panel().getByRole('combobox', { name: 'Phantom' }).selectOption('tubes')
    expect(await picker.inputValue()).toBe('tubes-3t')
  }, 60_000)

  it('simulates the revision the Sequence tab shows, and marks the run stale when the Sequence tab moves on', async () => {
    const viewer = () => page.locator('[data-pulseos-viewer]')
    await page.getByRole('tab', { name: /Sequence/ }).first().click()
    await viewer().getByRole('combobox', { name: 'Revision' }).selectOption('1')
    await page.getByRole('tab', { name: /Simulation/ }).first().click()
    await expect.poll(() => panel().getByRole('combobox', { name: 'Revision' }).locator('option').first().textContent(), { timeout: 15_000 }).toBe('viewer (r1)')
    await panel().getByRole('combobox', { name: 'Parameter set' }).selectOption('tubes-3t')
    await panel().getByRole('button', { name: /Simulate/ }).first().click()
    await expect.poll(() => panel().locator('canvas[role="img"]').getAttribute('aria-label'), { timeout: 30_000 }).toBe('Simulated image magnitude, r1, tubes')
    expect(await panel().locator('[data-pulseos-sim-stale]').count()).toBe(0)
    await shot('9b-viewer-r1')
    await page.getByRole('tab', { name: /Sequence/ }).first().click()
    await viewer().getByRole('combobox', { name: 'Revision' }).selectOption('latest')
    await page.getByRole('tab', { name: /Simulation/ }).first().click()
    const stale = panel().locator('[data-pulseos-sim-stale]')
    await stale.waitFor({ timeout: 15_000 })
    expect(await stale.textContent()).toContain('r1 → r2')
    await shot('9c-viewer-stale')
    await stale.getByRole('button', { name: 'Simulate r2' }).click()
    await expect.poll(() => panel().locator('canvas[role="img"]').getAttribute('aria-label'), { timeout: 30_000 }).toBe('Simulated image magnitude, r2, tubes')
    expect(await stale.count()).toBe(0)
  }, 90_000)

  it('shows an engine that cannot start as unavailable', async () => {
    await panel().getByRole('combobox', { name: 'Engine' }).selectOption('down')
    await panel().getByRole('button', { name: /Simulate/ }).first().click()
    const banner = panel().locator('[data-pulseos-sim-unavailable]')
    await banner.waitFor({ timeout: 30_000 })
    expect(await banner.textContent()).toContain('could not start the down engine')
    expect(await banner.textContent()).toContain('The down engine is unavailable.')
    await shot('9-unavailable')
    await panel().getByRole('combobox', { name: 'Engine' }).selectOption('fake')
  }, 60_000)

  it('sets a managed engine up on its first simulation, showing the step and its output, then simulates', async () => {
    await panel().getByRole('combobox', { name: 'Engine' }).selectOption('managed')
    await panel().getByRole('button', { name: /Simulate/ }).first().click()
    const setup = panel().locator('[data-pulseos-sim-setup]')
    await setup.waitFor({ timeout: 30_000 }).catch(async (error: Error) => { throw new Error(`${error.message}\n${await engineStates()}`) })
    await expect.poll(async () => (await setup.textContent({ timeout: 2000 }).catch(() => '')) ?? '', { timeout: 15_000 }).toContain('Setting up the managed engine (first run)')
    await expect.poll(async () => (await setup.locator('pre').textContent({ timeout: 2000 }).catch(() => '')) ?? '', { timeout: 15_000 }).toContain('downloading torch (fake)')
    expect(await setup.textContent({ timeout: 2000 })).toContain('Installing the Python environment')
    expect(await setup.getByRole('button', { name: 'Cancel' }).count()).toBe(1)
    expect(await panel().locator('[data-pulseos-sim-unavailable]').count()).toBe(0)
    await shot('9d-setup')
    await expect.poll(() => setup.count(), { timeout: 30_000 }).toBe(0)
    await expect.poll(async () => (await panel().textContent()) ?? '', { timeout: 30_000 }).toMatch(/managed \S+ · /)
    expect(await panel().locator('[data-pulseos-sim-unavailable]').count()).toBe(0)
    await expect.poll(() => panel().locator('[aria-label="engine ready"]').count(), { timeout: 10_000 }).toBe(1)
    expect((await quick.calls()).map(c => c.split(' ')[0])).toEqual(['uv', 'prepare', 'serve'])
  }, 90_000)

  it('cancels a first-run setup from the panel: the download stops and the engine is stopped, not unavailable', async () => {
    await panel().getByRole('combobox', { name: 'Engine' }).selectOption('slowly')
    await panel().getByRole('button', { name: /Simulate/ }).first().click()
    const setup = panel().locator('[data-pulseos-sim-setup]')
    await setup.waitFor({ timeout: 30_000 }).catch(async (error: Error) => { throw new Error(`${error.message}\n${await engineStates()}`) })
    await expect.poll(async () => (await setup.locator('pre').textContent({ timeout: 2000 }).catch(() => '')) ?? '', { timeout: 15_000 }).toContain('downloading torch (fake)')
    const pid = await slow.uvPid()
    await setup.getByRole('button', { name: 'Cancel' }).click()
    await expect.poll(() => setup.count(), { timeout: 15_000 }).toBe(0)
    const failed = panel().locator('[data-pulseos-sim-failed]')
    await failed.waitFor({ timeout: 15_000 })
    expect(await failed.textContent()).toContain('was cancelled')
    expect(await panel().locator('[data-pulseos-sim-unavailable]').count()).toBe(0)
    expect(await panel().locator('[aria-label="engine stopped"]').count()).toBe(1)
    expect(() => process.kill(pid, 0)).toThrow()
    await shot('9e-setup-cancelled')
    await panel().getByRole('combobox', { name: 'Engine' }).selectOption('fake')
  }, 90_000)

  it('shows a spectral result as a Z-spectrum with its named points, and MTRasym', async () => {
    await panel().getByRole('combobox', { name: 'Phantom' }).selectOption('voxel')
    await panel().getByRole('button', { name: /Simulate/ }).first().click()
    const canvas = panel().locator('canvas[role="img"]')
    await expect.poll(() => canvas.getAttribute('aria-label'), { timeout: 30_000 }).toBe('Simulated Z-spectrum, r2, voxel')
    await expect.poll(() => canvas.getAttribute('data-loaded'), { timeout: 15_000 }).toBe('true')
    const rows = panel().getByRole('table', { name: 'Z-spectrum points' }).locator('tr')
    await expect.poll(() => rows.count(), { timeout: 10_000 }).toBe(3)
    expect(await rows.nth(0).textContent()).toContain('0 ppm')
    expect(await rows.nth(1).textContent()).toMatch(/APT.*3\.5 ppm.*MTRasym/)
    expect(await panel().getByRole('tab').allTextContents()).toEqual(['Z-spectrum', 'MTRasym'])
    expect(await panel().textContent()).toContain('17 offsets · -4 to 4 ppm · 3 T')
    expect(await panel().textContent()).toContain('params brainweb-3t-wm')
    // The highest offset is on the left: hovering the left edge names +4 ppm.
    const box = (await canvas.boundingBox())!
    await page.mouse.move(box.x + 46, box.y + box.height / 2)
    await expect.poll(() => panel().locator('[data-pulseos-sim-offset]').getAttribute('data-pulseos-sim-offset'), { timeout: 10_000 }).toBe('4')
    await shot('10-zspectrum')
    await panel().getByRole('tab', { name: 'MTRasym' }).click()
    await expect.poll(() => canvas.getAttribute('aria-label')).toBe('Simulated MTRasym, r2, voxel')
    await shot('11-mtrasym')
    await panel().getByRole('tab', { name: 'Z-spectrum' }).click()
  }, 90_000)

  it('shows the slice controls for a 3D phantom only', async () => {
    const orientation = () => panel().getByRole('combobox', { name: 'Slice orientation' })
    await panel().getByRole('combobox', { name: 'Phantom' }).selectOption('tubes')
    expect(await orientation().count()).toBe(0)
    await panel().getByRole('combobox', { name: 'Phantom' }).selectOption('voxel')
    expect(await orientation().count()).toBe(0)
    await panel().getByRole('combobox', { name: 'Phantom' }).selectOption('brain-cest')
    expect(await orientation().inputValue()).toBe('axial')
    const position = panel().getByRole('spinbutton', { name: 'Slice position (mm)' })
    const fov = panel().getByRole('spinbutton', { name: 'FOV along u (mm)' })
    const slices = panel().getByRole('spinbutton', { name: 'Slices', exact: true })
    // Empty reads as the engine's default (the FOV placeholder is the phantom's extent); the position ranges over half the phantom's extent along the normal (80 mm axial, 200 mm coronal).
    expect([await position.getAttribute('placeholder'), await fov.getAttribute('placeholder'), await slices.getAttribute('placeholder')]).toEqual(['mid-brain', '200', '1'])
    // The spacing input appears for more than one slice.
    expect(await panel().getByRole('spinbutton', { name: 'Slice spacing (mm)' }).count()).toBe(0)
    await slices.fill('3')
    expect(await panel().getByRole('spinbutton', { name: 'Slice spacing (mm)' }).getAttribute('placeholder')).toBe('20')
    await slices.fill('')
    expect([await position.getAttribute('min'), await position.getAttribute('max')]).toEqual(['-40', '40'])
    await orientation().selectOption('coronal')
    expect([await position.getAttribute('min'), await position.getAttribute('max')]).toEqual(['-100', '100'])
    await position.fill('-30')
    await fov.fill('100')
    // Changing the phantom resets the picks.
    await panel().getByRole('combobox', { name: 'Phantom' }).selectOption('tubes')
    await panel().getByRole('combobox', { name: 'Phantom' }).selectOption('brain-cest')
    expect([await orientation().inputValue(), await position.inputValue(), await fov.inputValue()]).toEqual(['axial', '', ''])
    await shot('12a-slice-controls')
  }, 60_000)

  it('simulates one axial slice of a 3D phantom by default and states it, with no slice slider', async () => {
    const sent = page.waitForRequest(request => request.url().includes('/api/pulseos.sim.run'))
    await panel().getByRole('button', { name: /Simulate/ }).first().click()
    const query = new URL((await sent).url()).searchParams
    expect(['slice', 'orientation', 'fov'].filter(key => query.has(key))).toEqual([])
    const map = panel().locator('canvas[aria-label^="Simulated Z map"]')
    await expect.poll(() => map.getAttribute('data-loaded'), { timeout: 30_000 }).toBe('true')
    expect(await map.getAttribute('aria-label')).toBe('Simulated Z map at 3.5 ppm, axial slice, r2, brain-cest')
    expect(await panel().locator('[data-pulseos-sim-slice]').textContent()).toBe('axial · +10 mm · FOV 200 × 200 mm')
    expect(await panel().getByRole('slider', { name: 'Slice' }).count()).toBe(0)
    const plot = panel().locator('canvas[aria-label^="Simulated Z-spectrum"]')
    expect(await plot.getAttribute('aria-label')).toBe('Simulated Z-spectrum, r2, brain-cest')
    // The fake brain is wm in the middle, gm around it, csf outside.
    const box = (await map.boundingBox())!
    await page.mouse.move(box.x + box.width / 2 + 1, box.y + box.height / 2 + 1)
    await expect.poll(() => plot.getAttribute('aria-label'), { timeout: 10_000 }).toMatch(/^Simulated Z-spectrum, r2, brain-cest, voxel 6,5,0 · wm 100%$/)
    await shot('12-voxel-wm')
    await page.mouse.move(box.x + box.width * 11.5 / 12, box.y + box.height / 2 + 1)
    await expect.poll(() => plot.getAttribute('aria-label'), { timeout: 10_000 }).toMatch(/· csf 100%$/)
    expect(await panel().locator('[data-pulseos-sim-voxel]').textContent()).toContain('csf 100%')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height + 40)
    await expect.poll(() => plot.getAttribute('aria-label')).toBe('Simulated Z-spectrum, r2, brain-cest')
  }, 90_000)

  it('simulates the coronal slice that was picked, drawn at its aspect ratio with the right voxel under the pointer', async () => {
    await panel().getByRole('combobox', { name: 'Slice orientation' }).selectOption('coronal')
    await panel().getByRole('spinbutton', { name: 'Slice position (mm)' }).fill('-30')
    await panel().getByRole('spinbutton', { name: 'FOV along u (mm)' }).fill('100')
    const sent = page.waitForRequest(request => request.url().includes('/api/pulseos.sim.run'))
    await panel().getByRole('button', { name: /Simulate/ }).first().click()
    const query = Object.fromEntries(new URL((await sent).url()).searchParams)
    // v keeps the whole phantom (80 mm along z).
    expect(query).toMatchObject({ phantom: 'brain-cest', orientation: 'coronal', slice: '-30', fov: '100,80' })
    const map = panel().locator('canvas[aria-label^="Simulated Z map"]')
    await expect.poll(() => panel().locator('[data-pulseos-sim-slice]').textContent(), { timeout: 30_000 }).toBe('coronal · -25 mm · FOV 100 × 80 mm')
    await expect.poll(() => map.getAttribute('data-loaded'), { timeout: 30_000 }).toBe('true')
    expect(await map.getAttribute('aria-label')).toBe('Simulated Z map at 3.5 ppm, coronal slice, r2, brain-cest')
    expect(await panel().getByRole('slider', { name: 'Slice' }).count()).toBe(0)
    const box = (await map.boundingBox())!
    expect(box.width / box.height).toBeCloseTo(100 / 80, 1)
    // The slice is 6 x 4 voxels (u = x, v = z); the top-left voxel is u 0, v 3, and the pointer's row counts up from the bottom.
    const plot = panel().locator('canvas[aria-label^="Simulated Z-spectrum"]')
    await page.mouse.move(box.x + 2, box.y + 2)
    await expect.poll(() => plot.getAttribute('aria-label'), { timeout: 10_000 }).toBe('Simulated Z-spectrum, r2, brain-cest, voxel 0,3,0 · wm 100%')
    await page.mouse.move(box.x + box.width - 2, box.y + box.height - 2)
    await expect.poll(() => plot.getAttribute('aria-label'), { timeout: 10_000 }).toMatch(/voxel 5,0,0 · /)
    await shot('12b-coronal')
  }, 90_000)

  it('plans a stack on the phantom scout by dragging, and shows the result of several slices', async () => {
    await panel().getByRole('combobox', { name: 'Slice orientation' }).selectOption('axial')
    await panel().getByRole('spinbutton', { name: 'Slice position (mm)' }).fill('')
    await panel().getByRole('tab', { name: 'Plan' }).click()
    const ortho = panel().locator('[data-pulseos-sim-ortho]')
    await ortho.waitFor({ timeout: 30_000 })
    expect(await ortho.locator('[data-pulseos-sim-pane]').count()).toBe(3)
    const summary = panel().locator('[data-pulseos-sim-prescription]')
    // The fake engine's centres are 0 mm; the coronal pick's FOV went back to the whole phantom with the orientation.
    await expect.poll(() => summary.getAttribute('data-pulseos-sim-prescription')).toBe('axial · +10 mm · FOV 200 × 200 mm')
    await panel().getByRole('spinbutton', { name: 'Slices', exact: true }).fill('3')
    await panel().getByRole('spinbutton', { name: 'FOV along u (mm)' }).fill('100')
    await panel().getByRole('spinbutton', { name: 'FOV along v (mm)' }).fill('100')
    await expect.poll(() => summary.getAttribute('data-pulseos-sim-prescription')).toBe('axial · 3 slices × 20 mm at -10 … +30 mm · FOV 100 × 100 mm')
    await ortho.getByRole('button', { name: 'Zoom in axial' }).click()
    const fit = ortho.getByRole('button', { name: 'Fit axial' })
    await expect.poll(() => fit.textContent()).toBe('2×')
    await fit.click()
    await expect.poll(() => fit.textContent()).toBe('1×')
    // Drag the box 50 mm to the right in the axial pane (200 mm across).
    const axial = (await ortho.locator('[data-pulseos-sim-pane="axial"] canvas').boundingBox())!
    const scale = Math.min(axial.width, axial.height) / 200
    const [cx, cy] = [axial.x + axial.width / 2, axial.y + axial.height / 2]
    await page.mouse.move(cx, cy)
    await page.mouse.down()
    await page.mouse.move(cx + 25 * scale, cy, { steps: 3 })
    await page.mouse.move(cx + 50 * scale, cy, { steps: 3 })
    await page.mouse.up()
    await expect.poll(() => summary.getAttribute('data-pulseos-sim-prescription')).toBe('axial · 3 slices × 20 mm at -10 … +30 mm · FOV 100 × 100 mm at +50, 0 mm')
    // Clicking outside the box moves the crosshair, and the other panes follow.
    await page.mouse.click(axial.x + axial.width / 2 - 80 * scale, axial.y + axial.height / 2)
    await expect.poll(async () => Number((await ortho.locator('[data-pulseos-sim-cursor]').getAttribute('data-pulseos-sim-cursor'))!.split(',')[0])).toBeCloseTo(-80, 0)
    await shot('12c-plan')
    const sent = page.waitForRequest(request => request.url().includes('/api/pulseos.sim.run'))
    await panel().getByRole('button', { name: /Simulate/ }).first().click()
    expect(Object.fromEntries(new URL((await sent).url()).searchParams)).toMatchObject({ fov: '100', offset: '50,0', slices: '3' })
    await expect.poll(() => panel().locator('[data-pulseos-sim-slice]').textContent(), { timeout: 30_000 }).toBe('axial · 3 slices × 20 mm at -10 … +30 mm · FOV 100 × 100 mm at +50, 0 mm')
    // A spectral run of several slices has one map plane per slice, named by its position.
    const slider = panel().getByRole('slider', { name: 'Slice' })
    await expect.poll(() => slider.getAttribute('max'), { timeout: 10_000 }).toBe('2')
    await shot('12d-stack-result')
    await panel().getByRole('combobox', { name: 'Phantom' }).selectOption('tubes')
    await panel().getByRole('combobox', { name: 'Phantom' }).selectOption('brain-cest')
  }, 90_000)

  it('retries a failed slice request with the settings it had', async () => {
    await panel().getByRole('combobox', { name: 'Slice orientation' }).selectOption('axial')
    await panel().getByRole('spinbutton', { name: 'Slice position (mm)' }).fill('95')
    const first = page.waitForRequest(request => request.url().includes('/api/pulseos.sim.run'))
    await panel().getByRole('button', { name: /Simulate/ }).first().click()
    const sentFirst = new URL((await first).url()).searchParams
    const failed = panel().locator('[data-pulseos-sim-failed]')
    await failed.waitFor({ timeout: 30_000 })
    expect(await failed.textContent()).toContain('outside the phantom')
    // The picks change before the retry; the retry still sends the failed request's own settings.
    await panel().getByRole('spinbutton', { name: 'Slice position (mm)' }).fill('10')
    const second = page.waitForRequest(request => request.url().includes('/api/pulseos.sim.run'))
    await failed.getByRole('button', { name: 'Retry' }).click()
    const sentSecond = new URL((await second).url()).searchParams
    expect(sentFirst.get('slice')).toBe('95')
    expect(sentSecond.get('slice')).toBe('95')
    expect(sentSecond.get('orientation')).toBe(sentFirst.get('orientation'))
    await failed.waitFor({ timeout: 30_000 })
    await panel().getByRole('combobox', { name: 'Phantom' }).selectOption('tubes')
  }, 90_000)

  it('hides MT/CEST sets under an engine that simulates the water pool only, and says what a run ignored', async () => {
    const picker = panel().getByRole('combobox', { name: 'Parameter set' })
    const toggle = panel().getByRole('button', { name: /MT\/CEST sets \(\d+\)/ })
    const wang = picker.locator('option[value="Wang_3T--GM_3T_001_bmsim"]')
    const plain = await picker.locator('option').count()
    const hidden = Number(/\((\d+)\)/.exec((await toggle.textContent())!)![1])
    expect(hidden).toBeGreaterThan(0)
    expect(await toggle.getAttribute('aria-pressed')).toBe('false')
    expect(await wang.count()).toBe(0)
    await toggle.click()
    expect(await toggle.getAttribute('aria-pressed')).toBe('true')
    expect(await picker.locator('option').count()).toBe(plain + hidden)
    expect(await picker.locator('optgroup').getAttribute('label')).toBe('fake uses their water pool only')
    expect(await picker.locator('optgroup option[value="Wang_3T--GM_3T_001_bmsim"]').count()).toBe(1)
    expect(await panel().textContent()).not.toMatch(/water pool only · \d/)
    await picker.selectOption('Wang_3T--GM_3T_001_bmsim')
    await panel().getByText(/^water pool only · \d+ MT\/CEST pools? ignored$/).waitFor({ timeout: 10_000 })
    expect(await panel().getByRole('button', { name: /Simulate/ }).first().isEnabled()).toBe(true)
    await shot('14-exchange-note')
    await toggle.click()
    expect(await picker.inputValue()).toBe('Wang_3T--GM_3T_001_bmsim')
    expect(await picker.locator('option').count()).toBe(plain + 1)
    await panel().getByRole('combobox', { name: 'Engine' }).selectOption('exchanging')
    expect(await panel().getByRole('button', { name: /MT\/CEST sets/ }).count()).toBe(0)
    expect(await panel().locator('optgroup').count()).toBe(0)
    expect(await picker.locator('option[value="Wang_3T--GM_3T_001_bmsim"]').count()).toBe(1)
    expect(await panel().textContent()).not.toMatch(/water pool only · \d/)
    await panel().getByRole('combobox', { name: 'Engine' }).selectOption('fake')
    await picker.selectOption('tubes-3t')
    await say('Simulate with exchange pools')
    const ignored = panel().getByText('2 MT/CEST pools ignored (water pool only)')
    await ignored.waitFor({ timeout: 30_000 })
    expect(await ignored.getAttribute('title')).toContain('bmc engine for exchange effects')
    expect(await panel().textContent()).toContain('params inline-pools (inline)')
    expect(await panel().textContent()).not.toContain('⚠')
    await shot('15-ignored-pools')
  }, 90_000)

  it('follows DSH switching to light mode', async () => {
    await page.emulateMedia({ colorScheme: 'light' })
    await expect.poll(() => panel().getAttribute('data-theme'), { timeout: 10_000 }).toBe('light')
    await shot('13-light')
  })
})
