/**
 * Browser test of the k-space trajectory tab on the real composition: `dsh web` with the PulseOS
 * overlay, a scripted keyless model, and Chromium. Covers: a left click on a readout (ADC) in the
 * viewer opens the k-space tab beside it with that readout highlighted; the inspector's "k-space
 * trajectory" action; stepping readouts; 2D pan and zoom; play mode; a 3D stack of spirals that
 * opens in the rotatable 3D view, with rotate, Shift-drag pan and zoom.
 * Set PULSEOS_SCREENSHOTS=<dir> to keep screenshots.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { diagnose, findChromium } from './browser.ts'
import { startScriptedLlm, type ScriptedLlm } from './scripted-llm.ts'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const executablePath = findChromium()
const confine = spawnSync(join(repo, 'python/.venv/bin/python'), ['-c', 'from pulseos_seq.confine import available; print(int(available()))'], { encoding: 'utf8' }).stdout.trim() === '1'
// The spiral test recipe as a 3D stack of spirals: 4 partitions of 8 interleaves.
const spiral3d = readFileSync(join(repo, 'packages/seq/protocol/tests/fixtures/spiral.py'), 'utf8')
  .replace('"Nz": param(1,', '"Nz": param(4,')

/** Camera of the trajectory canvas from its `data-view` attribute: cx, cy, scale, yaw, pitch. */
async function cameraOf(canvas: Locator): Promise<{ cx: number; cy: number; scale: number; yaw: number; pitch: number }> {
  const [cx, cy, scale, yaw, pitch] = ((await canvas.getAttribute('data-view')) ?? '').split(',').map(Number)
  return { cx: cx!, cy: cy!, scale: scale!, yaw: yaw!, pitch: pitch! }
}

describe.skipIf(executablePath === undefined)('k-space trajectory tab in dsh web', () => {
  let llm: ScriptedLlm
  let scratch: string
  let child: ChildProcess
  let browser: Browser
  let page: Page
  let log = ''
  const shots = process.env.PULSEOS_SCREENSHOTS
  const shot = async (name: string, target?: Locator) => {
    if (!shots) return
    if (target === undefined) await page.screenshot({ path: join(shots, `${name}.png`) })
    else await target.screenshot({ path: join(shots, `${name}.png`) })
  }
  const trajectory = () => page.locator('[data-pulseos-trajectory]')
  const plot = () => page.locator('[data-pulseos-trajectory] canvas[role="img"]')
  const focusLabel = () => page.getByTestId('trajectory-focus')

  /** Left-click the viewer's ADC track at a time (ms) of the 0-20 ms view. */
  async function clickAdc(ms: number): Promise<void> {
    const canvas = page.locator('[data-pulseos-viewer] canvas[role="img"]')
    const box = (await canvas.boundingBox())!
    // The ADC row's gutter cell spans the row; aim a little above its centre, where the ADC bar is drawn.
    const row = (await page.locator('[data-pulseos-viewer]').getByText('ADC', { exact: true }).first().locator('..').boundingBox())!
    await page.mouse.click(box.x + box.width * (ms / 20), row.y + row.height / 2)
  }

  async function drag(target: Locator, dx: number, dy: number, shift = false): Promise<void> {
    const box = (await target.boundingBox())!
    const x = box.x + box.width * 0.3
    const y = box.y + box.height * 0.3
    if (shift) await page.keyboard.down('Shift')
    await page.mouse.move(x, y)
    await page.mouse.down()
    for (let i = 1; i <= 5; i++) await page.mouse.move(x + (dx * i) / 5, y + (dy * i) / 5)
    await page.mouse.up()
    if (shift) await page.keyboard.up('Shift')
  }

  async function send(text: string): Promise<void> {
    const composer = page.locator('[contenteditable="true"]').last()
    await composer.click()
    await page.keyboard.type(text)
    await page.keyboard.press('Enter')
  }

  beforeAll(async () => {
    if (shots) mkdirSync(shots, { recursive: true })
    llm = await startScriptedLlm([
      { tool: 'seq_build', input: { cause: 'initial 2D GRE build' } },
      { text: 'Built r1.' },
      { tool: 'seq_edit_recipe', input: { source: spiral3d, cause: 'stack of spirals' } },
      { text: 'Rebuilt as a 3D stack of spirals.' },
    ])
    scratch = mkdtempSync(join(tmpdir(), 'pulseos-traj-'))
    const overlay = join(scratch, 'test.patch.yml')
    writeFileSync(overlay, `- id: pulseos-seq-service\n  config:\n    dataDir: ${JSON.stringify(join(scratch, 'data'))}\n    confine: ${confine}\n`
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
    await page.goto(url)
    await page.getByRole('button', { name: 'Continue' }).click({ timeout: 30_000 }).catch(() => undefined)
  }, 240_000)

  afterEach(async (context) => {
    if (context.task.result?.state === 'fail' && page !== undefined) await diagnose(page, `traj-${context.task.name.replace(/\W+/g, '-')}`, log)
  })

  afterAll(async () => {
    await browser?.close()
    child?.kill('SIGTERM')
    await llm?.close()
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  })

  it('opens the k-space tab beside the viewer when a readout is clicked, highlighting that readout', async () => {
    await send('Build the 2D GRE')
    await page.locator('[data-pulseos-viewer] canvas[role="img"]').waitFor({ timeout: 60_000 })
    await expect.poll(async () => (await page.locator('[data-pulseos-viewer] select option').first().textContent()) ?? '', { timeout: 30_000 }).toBe('latest (r1)')
    // The first readout's ADC runs from about 3.3 to 6.4 ms.
    await clickAdc(4.8)
    await plot().waitFor({ timeout: 15_000 })
    await expect.poll(() => focusLabel().textContent(), { timeout: 10_000 }).toBe('readout.adc · slice=0, line=0')
    expect(await plot().getAttribute('aria-label')).toBe('k-space trajectory, 2D, 64 readouts, 1 highlighted')
    expect(await plot().getAttribute('data-mode')).toBe('2d')
    // The viewer stays visible next to it.
    expect(await page.locator('[data-pulseos-viewer] canvas[role="img"]').isVisible()).toBe(true)
    await page.waitForTimeout(200)
    await shot('t1-open-from-readout')
  }, 120_000)

  it('steps to the next readout and highlights every readout from the inspector', async () => {
    await trajectory().getByRole('button', { name: 'Next readout' }).click()
    await expect.poll(() => focusLabel().textContent()).toBe('readout.adc · slice=0, line=1')
    await page.getByRole('region', { name: 'Inspector' }).getByRole('button', { name: 'k-space trajectory' }).click()
    await expect.poll(() => focusLabel().textContent()).toBe('readout.adc · 64 readouts')
    // Back to one readout for the rest of the 2D checks: the centre line (the first step lands on line 0).
    for (let i = 0; i < 32; i++) await trajectory().getByRole('button', { name: 'Next readout' }).click()
    await expect.poll(() => focusLabel().textContent()).toBe('readout.adc · slice=0, line=31')
  }, 60_000)

  it('zooms with the wheel around the pointer and pans by dragging in 2D', async () => {
    const before = await cameraOf(plot())
    const box = (await plot().boundingBox())!
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5)
    await page.mouse.wheel(0, -400)
    await expect.poll(async () => (await cameraOf(plot())).scale).toBeGreaterThan(before.scale * 1.5)
    const zoomed = await cameraOf(plot())
    await drag(plot(), 120, 60)
    const panned = await cameraOf(plot())
    expect(panned.cx).toBeLessThan(zoomed.cx)
    expect(panned.cy).toBeGreaterThan(zoomed.cy)
    expect(panned.scale).toBe(zoomed.scale)
    await shot('t2-2d-zoom-pan', trajectory())
    await trajectory().getByRole('button', { name: 'Reset view' }).click()
    await expect.poll(async () => (await cameraOf(plot())).scale).toBe(before.scale)
  }, 60_000)

  it('plays the selected readout sample by sample', async () => {
    await trajectory().getByRole('button', { name: 'Play' }).click()
    await expect.poll(async () => (await page.getByTestId('trajectory-play-label').textContent()) ?? '', { timeout: 5_000 }).toMatch(/^sample \d+\/64/)
    await page.waitForTimeout(900)
    await trajectory().getByRole('button', { name: 'Pause' }).click()
    const label = (await page.getByTestId('trajectory-play-label').textContent()) ?? ''
    const sample = Number(/^sample (\d+)\/64/.exec(label)?.[1])
    expect(sample).toBeGreaterThan(1)
    expect(sample).toBeLessThan(64)
    await shot('t3-2d-play', trajectory())
    // Scrubbing to the end shows the whole readout again.
    await trajectory().getByRole('slider', { name: 'Play position' }).fill('64')
    await expect.poll(async () => (await page.getByTestId('trajectory-play-label').textContent()) ?? '').toMatch(/^sample 64\/64/)
  }, 60_000)

  it('opens a 3D stack of spirals in the rotatable 3D view', async () => {
    await send('Make it a 3D stack of spirals')
    await page.getByText('Rebuilt as a 3D stack of spirals.').waitFor({ timeout: 120_000 })
    await expect.poll(() => plot().getAttribute('data-mode'), { timeout: 30_000 }).toBe('3d')
    // The old focus names a gre2d readout, which r2 does not have.
    await expect.poll(() => focusLabel().textContent()).toContain('not in r2')
    // The viewer's toast about the cleared r1 selection covers the ADC track until it times out.
    await page.locator('[data-pulseos-viewer] [role="status"]').waitFor({ state: 'detached', timeout: 10_000 })
    // A spiral interleave's ADC runs from about 2 to 12 ms of the first TR.
    await clickAdc(6)
    await expect.poll(() => focusLabel().textContent(), { timeout: 10_000 }).toBe('readout.adc · partition=0, arm=0')
    expect(await plot().getAttribute('aria-label')).toBe('k-space trajectory, 3D, 32 readouts, 1 highlighted')
    await page.waitForTimeout(200)
    await shot('t4-3d-open')
    await shot('t4-3d-tab', trajectory())
  }, 180_000)

  it('rotates by dragging, pans with Shift-drag and zooms with the wheel in 3D', async () => {
    const before = await cameraOf(plot())
    await drag(plot(), 80, -40)
    const turned = await cameraOf(plot())
    expect(turned.yaw).toBeCloseTo(before.yaw + 0.8, 3)
    expect(turned.pitch).toBeCloseTo(before.pitch - 0.4, 3)
    expect([turned.cx, turned.cy]).toEqual([before.cx, before.cy])
    await shot('t5-3d-rotated', trajectory())
    await drag(plot(), 60, 0, true)
    const panned = await cameraOf(plot())
    expect(panned.yaw).toBe(turned.yaw)
    expect(panned.cx).toBeLessThan(turned.cx)
    const box = (await plot().boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.wheel(0, 300)
    await expect.poll(async () => (await cameraOf(plot())).scale).toBeLessThan(panned.scale)
    await trajectory().getByRole('button', { name: '2D' }).click()
    expect(await plot().getAttribute('data-mode')).toBe('2d')
    await trajectory().getByRole('button', { name: '3D' }).click()
    expect(await plot().getAttribute('data-mode')).toBe('3d')
  }, 60_000)

  it('plays a spiral interleave in 3D', async () => {
    await trajectory().getByRole('combobox', { name: 'Play speed' }).selectOption('0.25')
    await trajectory().getByRole('button', { name: 'Play' }).click()
    // With PULSEOS_SCREENSHOTS, keep frames of the animation; otherwise let it run for a moment.
    if (shots) {
      for (let i = 0; i < 24; i++) {
        await page.waitForTimeout(80)
        await shot(`t6-3d-play-${String(i).padStart(2, '0')}`, trajectory())
      }
    } else await page.waitForTimeout(1500)
    await trajectory().getByRole('button', { name: 'Pause' }).click()
    expect((await page.getByTestId('trajectory-play-label').textContent()) ?? '').toMatch(/^sample \d+\/\d+ · t = /)
  }, 60_000)
})
