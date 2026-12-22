import { expect, test } from './fixtures/test'

// One page per asset: a token, the pool whose share it wraps and the product it belongs
// to are views of it, and each entry's own URL leads there.

const nav = '.fam-nav .tabs a'

test('a pool URL lands on its asset\'s page, and the tabs move between its views', async ({ page }) => {
  await page.goto('/pool/690')
  await expect(page).toHaveURL(/\/asset\/1001\?view=pool$/)
  await expect(page.locator('.page-title')).toContainText('2-Pool-GDOT')
  await expect(page.locator(`${nav}.active`)).toHaveText('Pool')

  await page.locator(nav, { hasText: 'Token' }).click()
  await expect(page).toHaveURL(/\/asset\/1001$/)
  await expect(page.locator('.notify-actions')).toBeVisible()

  // The open tab carries over to the share, and back returns to the token.
  await page.locator('.tabs button', { hasText: 'Holders' }).click()
  await page.locator(nav, { hasText: 'Pool share' }).click()
  await expect(page).toHaveURL(/\/asset\/1001\?asset=690&tab=holders$/)
  await expect(page.locator('.page-title')).toContainText('#690')
  await page.goBack()
  await expect(page.locator('.page-title')).toContainText('#1001')
})

test('HDX opens on its dashboard and keeps the token\'s own tabs', async ({ page }) => {
  await page.goto('/asset/0')
  await expect(page).toHaveURL(/\/hdx$/)
  await expect(page.locator(`${nav}.active`)).toHaveText('Overview')

  await page.locator(nav, { hasText: 'Token' }).click()
  await expect(page).toHaveURL(/\/hdx\?view=token$/)
  await page.locator('.tabs button', { hasText: 'Holders' }).click()
  await page.locator('.tabs button', { hasText: 'Activities' }).click()
  // Still the token: a missing tab would be the dashboard.
  await expect(page.locator('.page-title')).toContainText('#0')
})

test('a redirect leaves no step behind in the history', async ({ page }) => {
  await page.goto('/assets')
  await page.goto('/holders/690')
  await expect(page).toHaveURL(/\/asset\/1001\?asset=690&tab=holders$/)
  await page.goBack()
  await expect(page).toHaveURL(/\/assets$/)
})

test.describe('mobile', () => {
  test.use({ viewport: { width: 390, height: 844 } })
  for (const path of ['/pool/690', '/asset/1001', '/hdx', '/hdx?view=token']) {
    test(`every view is reachable at 390px on ${path}`, async ({ page }) => {
      await page.goto(path)
      await expect(page.locator(nav).first()).toBeVisible()
      const right = await page.locator(nav).evaluateAll(els => Math.max(...els.map(e => e.getBoundingClientRect().right)))
      expect(right).toBeLessThanOrEqual(390)
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
    })
  }
})
