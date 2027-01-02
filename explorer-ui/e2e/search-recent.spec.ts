import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/test'

// The search answers any number with that block, so each test can open what it needs.
async function mockSearch(page: Page, delayMs = 0) {
  await page.route('**/api/explorer/search?*', async route => {
    await new Promise(resolve => setTimeout(resolve, delayMs))
    const q = new URL(route.request().url()).searchParams.get('q') ?? ''
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ type: 'block', value: q }]) })
  })
}
const bar = (page: Page) => page.getByLabel('Search explorer')
const items = (page: Page) => page.locator('.recent .sr-item')
async function open(page: Page, q: string) {
  await bar(page).fill(q)
  await page.locator('.search-results:not(.recent) .sr-item', { hasText: q }).click()
  await expect(page).toHaveURL(new RegExp(`/block/${q}$`))
}

test('the empty search bar offers the items opened from it, newest first', async ({ page }) => {
  await mockSearch(page)
  await page.goto('/activity')
  // Nothing opened yet: the bar stays as plain as it is.
  await bar(page).click()
  await expect(page.locator('.search-results')).toBeHidden()

  await open(page, '101')
  await open(page, '102')
  await open(page, '103')
  await expect(page.locator('.search-results')).toBeHidden()
  await bar(page).click()
  await expect(items(page)).toHaveText([/103/, /102/, /101/])

  // An item opened again moves up instead of appearing twice; a reload keeps the list.
  await items(page).nth(2).click()
  await expect(page).toHaveURL(/\/block\/101$/)
  await page.reload()
  await bar(page).click()
  await expect(items(page)).toHaveText([/101/, /103/, /102/])

  // Typing replaces it with results, emptying the bar brings it back.
  await bar(page).fill('55')
  await expect(page.locator('.search-results:not(.recent) .sr-item')).toHaveText([/55/])
  await bar(page).fill('')
  await expect(items(page)).toHaveCount(3)
})

test('an item is removed by its X, and the list by Clear', async ({ page }) => {
  await mockSearch(page)
  await page.goto('/activity')
  for (const q of ['101', '102', '103']) await open(page, q)
  await bar(page).click()

  const row = page.locator('.recent .sr-row', { hasText: '102' })
  await expect(row.locator('.sr-x')).toHaveCSS('opacity', '0')
  await row.hover()
  await expect(row.locator('.sr-x')).toHaveCSS('opacity', '1')
  await row.locator('.sr-x').click()
  await expect(items(page)).toHaveText([/103/, /101/])
  await expect(page).toHaveURL(/\/block\/103$/)
  await expect(bar(page)).toBeFocused()

  await page.getByRole('button', { name: 'Clear', exact: true }).click()
  await expect(page.locator('.search-results')).toBeHidden()
  await page.reload()
  await bar(page).click()
  await expect(page.locator('.search-results')).toBeHidden()
})

test('Enter right after typing opens the first hit, however slow the answer', async ({ page }) => {
  await mockSearch(page, 500)
  await page.goto('/activity')
  await bar(page).fill('401')
  await bar(page).press('Enter')
  await expect(page).toHaveURL(/\/block\/401$/)
})

test('the keyboard walks, removes and opens items', async ({ page }) => {
  await mockSearch(page)
  await page.goto('/activity')
  await bar(page).fill('201')
  await bar(page).press('Enter')
  await expect(page).toHaveURL(/\/block\/201$/)
  await open(page, '202')
  await open(page, '203')
  await bar(page).click()
  // Nothing is picked until an arrow key does it, so a stray Enter goes nowhere.
  await expect(page.locator('.recent .sr-item.on')).toHaveCount(0)
  await bar(page).press('Enter')
  await expect(page).toHaveURL(/\/block\/203$/)
  await bar(page).press('ArrowDown')
  await bar(page).press('ArrowDown')
  await expect(page.locator('.recent .sr-item.on')).toHaveText(/202/)
  await bar(page).press('Delete')
  await expect(items(page)).toHaveText([/203/, /201/])
  await expect(page.locator('.recent .sr-item.on')).toHaveText(/201/)
  await bar(page).press('Enter')
  await expect(page).toHaveURL(/\/block\/201$/)
  await bar(page).click()
  await bar(page).press('Escape')
  await expect(page.locator('.search-results')).toBeHidden()
})

// The browser's own gestures on a link: a new tab opens there and leaves this page alone.
test('a result opened in a new tab stays put and counts as opened', async ({ page, context }) => {
  await mockSearch(page)
  await page.goto('/activity')
  await bar(page).fill('301')
  const hit = page.locator('.sr-item', { hasText: '301' })
  await hit.click({ button: 'right' })
  await expect(page).toHaveURL(/\/activity$/)
  const [tab] = await Promise.all([context.waitForEvent('page'), hit.click({ modifiers: ['ControlOrMeta'] })])
  await expect(tab).toHaveURL(/\/block\/301$/)
  await expect(page).toHaveURL(/\/activity$/)
  await bar(page).fill('')
  await expect(items(page)).toHaveText([/301/])
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  test('eight items fit without scrolling and each shows its X', async ({ page }) => {
    await mockSearch(page)
    await page.goto('/activity')
    for (let i = 401; i <= 409; i++) await open(page, String(i))
    await bar(page).tap()
    await expect(items(page)).toHaveCount(8)
    const list = page.locator('.search-results')
    const box = (await list.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(390)
    expect(await list.evaluate(e => e.scrollHeight - e.clientHeight)).toBeLessThanOrEqual(0)
    const x = page.locator('.sr-x').first()
    await expect(x).toHaveCSS('opacity', '1')
    await x.tap()
    await expect(items(page)).toHaveCount(7)
    await expect(page).toHaveURL(/\/block\/409$/)
  })
})
