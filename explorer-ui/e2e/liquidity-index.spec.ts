import { expect, test } from './fixtures/test'

// /liquidity ranks every venue by what it holds. A pool is a mixture, so each
// row draws its own composition — that is the page's reason to exist over a
// column of numbers — and most pools hold nothing, so the tail folds behind one
// line rather than burying the twenty that matter.

test('lists every pool that holds something, largest first', async ({ page }) => {
  await page.goto('/liquidity')
  const rows = page.locator('table.liq-tbl tbody tr:not(.sk-tr)')
  await expect(rows.first()).toBeVisible()

  const tvls = await rows.locator('td[data-label="TVL"]').allInnerTexts()
  const nums = tvls.map(t => {
    const m = /\$([\d.]+)([kM]?)/.exec(t.trim())
    return m ? Number(m[1]) * (m[2] === 'M' ? 1e6 : m[2] === 'k' ? 1e3 : 1) : 0
  })
  expect(nums.length).toBeGreaterThan(1)
  for (let i = 1; i < nums.length; i++) expect(nums[i]).toBeLessThanOrEqual(nums[i - 1])
})

test('each row draws the pool it is, not just what it is worth', async ({ page }) => {
  await page.goto('/liquidity')
  const first = page.locator('table.liq-tbl tbody tr:not(.sk-tr)').first()

  // A composition of more than one asset is more than one segment, and the
  // segments are described for a reader who cannot see them.
  const bar = first.locator('.comp-bar')
  await expect(bar).toBeVisible()
  expect(await bar.locator('.comp-seg').count()).toBeGreaterThan(1)
  await expect(bar).toHaveAttribute('aria-label', /%/)
})

test('the long tail is named and unfolds in place', async ({ page }) => {
  await page.goto('/liquidity')
  const rows = page.locator('table.liq-tbl tbody tr:not(.sk-tr)')      // the loaded table, not the skeleton
  await expect(rows.first()).toBeVisible()
  const before = await rows.count()
  const dust = page.locator('.liq-dust')

  // It says what is folded rather than simply hiding it.
  await expect(dust).toContainText(/\d+ pools hold/)
  await dust.getByRole('button', { name: 'show them' }).click()
  expect(await rows.count()).toBeGreaterThan(before)
  await dust.getByRole('button', { name: 'hide them' }).click()
  expect(await rows.count()).toBe(before)
})

test('a row opens the pool it names', async ({ page }) => {
  await page.goto('/liquidity')
  // The pool's name, not the row's middle: a figure there takes the click to copy itself.
  await page.locator('table.liq-tbl tbody tr', { hasText: 'Omnipool' }).first().locator('.liq-title').click()
  await expect(page).toHaveURL(/\/omnipool$/)
})

test('reaches /liquidity from the nav, and the nav says where you are', async ({ page }) => {
  await page.goto('/assets')
  // Liquidity lives under the Assets dropdown at every width (Topbar.tsx), so
  // the trigger has to be opened before its entry can be clicked.
  await page.locator('.nav .nav-unfold-group', { hasText: 'Assets' }).locator('.nav-trigger').hover()
  await page.locator('.nav .nav-unfold-group', { hasText: 'Assets' }).locator('.nav-menu a', { hasText: 'Liquidity' }).click()
  await expect(page).toHaveURL(/\/liquidity$/)
  // A pool route highlights its group, so the trigger is what reads "on".
  await expect(page.locator('.nav .nav-unfold-group', { hasText: 'Assets' }).locator('.nav-trigger')).toHaveClass(/on|active/)
})

test('no horizontal overflow at 390px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/liquidity')
  await expect(page.locator('table.liq-tbl tbody tr:not(.sk-tr)').first()).toBeVisible()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
})
