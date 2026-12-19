import { expect, test, type Locator, type Page } from '@playwright/test'

// The drawing tools and the price-scale switch are one control in the chart
// header's band, with a toggle that tucks both away, as they start on a first
// visit. What is worth pinning: it sits off the canvas (it covers no candle,
// legend or axis), each
// tool reports its state, the drawing actions still reach the chart, and the
// collapsed state survives a reload and answers its keyboard shortcut —
// collapsing never leaves a tool armed out of sight.
const assets = [
  { assetId: 0, symbol: 'HDX', name: 'Hydration', decimals: 12, isStablecoin: false, isUsdPegged: false, parachainId: null },
  { assetId: 10, symbol: 'USDT', name: 'Tether', decimals: 6, isStablecoin: true, isUsdPegged: true, parachainId: 1000 },
]

// Fixed epoch + arithmetic prices keep the candles identical on every run.
const EPOCH = 1_700_000_000
const candles = Array.from({ length: 48 }, (_, i) => {
  const open = 1 + i * 0.01
  const close = open + (i % 2 === 0 ? 0.004 : -0.004)
  return {
    intervalStart: EPOCH + i * 3600,
    open,
    high: Math.max(open, close) + 0.002,
    low: Math.min(open, close) - 0.002,
    close,
    volumeBuy: 1_000 + i,
    volumeSell: 900 + i,
    volumeTotal: 1_900 + 2 * i,
  }
})

// Opens the chart and, unless told otherwise, the controls, which a first visit
// has tucked away.
async function openChart(page: Page, { expand = true } = {}) {
  await page.route(/^https?:\/\/[^/]+\/api(?:\/|$)/, async route => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api/, '')
    const body = path === '/assets' ? assets : path === '/candles' ? candles : []
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })
  await page.goto('/0-10/1h')
  await expect
    .poll(() => page.locator('.chart-area').evaluate(el => el.style.getPropertyValue('--price-axis-w')))
    .toMatch(/^[1-9]\d*px$/)
  if (expand) {
    await toggle(page).click()
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true')
  }
}

const toggle = (page: Page) => page.getByRole('button', { name: 'Chart tools' })
const tool = (page: Page, name: RegExp) =>
  page.getByRole('group', { name: 'Chart drawing tools' }).getByRole('button', { name })

function overlaps(a: { x: number; y: number; width: number; height: number }, b: typeof a) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

async function box(locator: Locator) {
  const b = await locator.boundingBox()
  expect(b).not.toBeNull()
  return b!
}

test('a first visit starts with the tools and the scale switch tucked away', async ({ page }) => {
  await openChart(page, { expand: false })
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByRole('group', { name: 'Chart drawing tools' })).toBeHidden()
  await expect(page.locator('.sc-segmented button')).toBeHidden()
})

test('the tools and the scale switch sit in the header, off the chart', async ({ page }) => {
  await openChart(page)
  const area = await box(page.locator('.chart-area'))
  const head = await box(page.locator('.chart-head'))

  for (const control of [
    page.getByRole('group', { name: 'Chart drawing tools' }),
    page.locator('.sc-segmented button'),
    toggle(page),
  ]) {
    const b = await box(control)
    expect(overlaps(b, area)).toBe(false)
    // Within the header band, and inside the viewport (no horizontal overflow).
    expect(b.y).toBeGreaterThanOrEqual(head.y - 0.5)
    expect(b.y + b.height).toBeLessThanOrEqual(head.y + head.height + 0.5)
    expect(b.x + b.width).toBeLessThanOrEqual(page.viewportSize()!.width)
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width)
})

test('each tool reports whether it is the active one', async ({ page }) => {
  await openChart(page)
  await expect(tool(page, /^Cursor/)).toHaveAttribute('aria-pressed', 'true')

  await tool(page, /^Channel/).click()
  await expect(tool(page, /^Channel/)).toHaveAttribute('aria-pressed', 'true')
  await expect(tool(page, /^Cursor/)).toHaveAttribute('aria-pressed', 'false')

  // The travelling highlight lands on the pressed tool.
  const pressed = await box(tool(page, /^Channel/))
  await expect.poll(async () => (await box(page.locator('.ct-tool-indicator'))).x).toBeCloseTo(pressed.x, 0)
  expect((await box(page.locator('.ct-tool-indicator'))).y).toBeCloseTo(pressed.y, 0)
})

test('a drawn trendline can be selected and deleted from the toolbar', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'mouse placement; touch uses the crosshair flow')
  await openChart(page)
  const area = await box(page.locator('.chart-area'))
  const a = { x: area.x + area.width * 0.3, y: area.y + area.height * 0.35 }
  const b = { x: area.x + area.width * 0.55, y: area.y + area.height * 0.25 }

  await tool(page, /^Trendline/).click()
  await page.mouse.move(a.x, a.y)
  await page.mouse.down()
  await page.mouse.move(b.x, b.y, { steps: 8 })
  await page.mouse.up()
  // Committing a line returns to the cursor.
  await expect(tool(page, /^Cursor/)).toHaveAttribute('aria-pressed', 'true')

  const remove = page.getByRole('button', { name: 'Delete drawing' })
  await expect(remove).toHaveCount(0)
  await page.mouse.click((a.x + b.x) / 2, (a.y + b.y) / 2)
  await expect(remove).toBeVisible()
  await remove.click()
  await expect(remove).toHaveCount(0)
})

test('collapsing tucks the tools and the scale switch away, disarms the tools, and is remembered', async ({ page }) => {
  await openChart(page)
  const tools = page.getByRole('group', { name: 'Chart drawing tools' })
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true')

  await tool(page, /^Trendline/).click()
  await toggle(page).click()
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false')
  await expect(tools).toBeHidden()
  await expect(page.locator('.sc-segmented button')).toBeHidden()

  await page.reload()
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false')

  await toggle(page).click()
  await expect(tools).toBeVisible()
  // The tool armed before collapsing did not survive it.
  await expect(tool(page, /^Cursor/)).toHaveAttribute('aria-pressed', 'true')
})

test('the period key toggles the tools, but not while typing', async ({ page }) => {
  await openChart(page)
  await page.locator('body').press('.')
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false')
  await page.locator('body').press('.')
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true')

  // The pair picker's search field takes the key as text.
  await page.keyboard.press('/')
  const search = page.getByRole('dialog').locator('input').first()
  await expect(search).toBeFocused()
  await search.press('.')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true')
})
