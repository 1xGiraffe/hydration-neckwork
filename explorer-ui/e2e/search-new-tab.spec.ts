import { expect, test } from './fixtures/test'

// The browser's own gestures on a link: a new tab opens there and leaves this page alone.
test('a search result opens in a new tab without leaving the page', async ({ page, context }) => {
  await page.route('**/api/explorer/search?*', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify([{ type: 'block', value: '301' }]),
  }))
  await page.goto('/activity')
  await page.getByLabel('Search explorer').fill('301')
  const hit = page.locator('.sr-item', { hasText: '301' })
  await hit.click({ button: 'right' })
  await expect(page).toHaveURL(/\/activity$/)
  for (const how of [{ modifiers: ['ControlOrMeta' as const] }, { button: 'middle' as const }]) {
    const [tab] = await Promise.all([context.waitForEvent('page'), hit.click(how)])
    await expect(tab).toHaveURL(/\/block\/301$/)
    await expect(page).toHaveURL(/\/activity$/)
  }
  await hit.click()
  await expect(page).toHaveURL(/\/block\/301$/)
})
