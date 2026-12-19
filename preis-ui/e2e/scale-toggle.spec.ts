import { expect, test, type Page } from '@playwright/test'

// The price scale is set from one place: the switch in the chart controls
// (where those sit is chart-controls.spec.ts's concern). What is worth pinning:
// either label toggles, the highlight travels between them and covers exactly
// the active label, and the choice survives a reload and a pair change. The
// scale itself is drawn inside the canvas, so the mode is lightweight-charts'
// concern, not this suite's.
const assets = [
  { assetId: 0, symbol: 'HDX', name: 'Hydration', decimals: 12, isStablecoin: false, parachainId: null },
  { assetId: 10, symbol: 'USDT', name: 'Tether', decimals: 6, isStablecoin: true, parachainId: 1000 },
]

// A steep ramp is the shape a log scale exists for. Fixed epoch + arithmetic
// prices keep the candles identical on every run.
const EPOCH = 1_700_000_000
const candles = Array.from({ length: 48 }, (_, i) => {
  const open = 0.5 * 1.2 ** i
  const close = open * 1.05
  return {
    intervalStart: EPOCH + i * 3600,
    open,
    high: Math.max(open, close) * 1.01,
    low: Math.min(open, close) * 0.99,
    close,
    volumeBuy: 1_000 + i,
    volumeSell: 900 + i,
    volumeTotal: 1_900 + 2 * i,
  }
})

const SWITCH = '.sc-segmented button'
const INDICATOR = '.sc-indicator'
const SLIDE_MS = 320

async function openChart(page: Page) {
  await page.route(/^https?:\/\/[^/]+\/api(?:\/|$)/, async route => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api/, '')
    const body = path === '/assets' ? assets : path === '/candles' ? candles : []
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })
  await page.goto('/0-10/1h')
  // The switch lives in the chart controls, which a first visit has tucked away.
  // Measurements wait for the controls' slide-in to settle.
  await page.getByRole('button', { name: 'Chart tools' }).click()
  await expect(page.locator(SWITCH)).toBeVisible()
  await page.locator('.hc-group').evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)))
  // The chart measures and publishes its price-axis width once the series has
  // laid out — the sign that the chart is ready.
  await expect
    .poll(() => page.locator('.chart-area').evaluate(el => el.style.getPropertyValue('--price-axis-w')))
    .toMatch(/^[1-9]\d*px$/)
}

test('either label toggles, and the highlight slides between them', async ({ page }) => {
  await openChart(page)

  const scaleSwitch = page.locator(SWITCH)
  const indicator = page.locator(INDICATOR)
  const lin = page.locator('.sc-cell').first()
  const log = page.locator('.sc-cell').last()

  await expect(scaleSwitch).toHaveAttribute('aria-checked', 'false')
  const atLin = (await indicator.boundingBox())!

  // Clicking the inactive label switches to it and the highlight travels one
  // cell to the right — horizontally only.
  await log.click()
  await expect(scaleSwitch).toHaveAttribute('aria-checked', 'true')
  await page.waitForTimeout(SLIDE_MS)
  const atLog = (await indicator.boundingBox())!
  expect(atLog.x - atLin.x).toBeCloseTo(atLin.width, 0)
  expect(atLog.y).toBeCloseTo(atLin.y, 0)

  // Clicking the *active* label toggles back rather than doing nothing.
  await log.click()
  await expect(scaleSwitch).toHaveAttribute('aria-checked', 'false')
  await page.waitForTimeout(SLIDE_MS)
  expect((await indicator.boundingBox())!.x).toBeCloseTo(atLin.x, 0)

  // The other label behaves the same way.
  await lin.click()
  await expect(scaleSwitch).toHaveAttribute('aria-checked', 'true')
})

test('the chosen scale survives a reload and a pair change', async ({ page }) => {
  await openChart(page)

  await page.locator(SWITCH).click()
  await expect(page.locator(SWITCH)).toHaveAttribute('aria-checked', 'true')

  await page.reload()
  await expect(page.locator(SWITCH)).toHaveAttribute('aria-checked', 'true')

  // The chart remounts per pair, so the new price scale has to be seeded from
  // the preference rather than falling back to linear.
  await page.goto('/10-0/1h')
  await expect(page.locator(SWITCH)).toHaveAttribute('aria-checked', 'true')
})

test('the highlight covers exactly the active label', async ({ page }) => {
  await openChart(page)

  for (const [index, cell] of [[0, page.locator('.sc-cell').first()], [1, page.locator('.sc-cell').last()]] as const) {
    if (index === 1) await page.locator(SWITCH).click()
    await page.waitForTimeout(SLIDE_MS)
    const highlight = (await page.locator(INDICATOR).boundingBox())!
    const label = (await cell.boundingBox())!
    expect(highlight.x).toBeCloseTo(label.x, 0)
    expect(highlight.y).toBeCloseTo(label.y, 0)
    expect(highlight.width).toBeCloseTo(label.width, 0)
    expect(highlight.height).toBeCloseTo(label.height, 0)
  }
})
