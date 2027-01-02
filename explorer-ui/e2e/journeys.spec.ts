import { expect, test } from './fixtures/test'
import { MOCK_DIGEST, MOCK_JOURNEY_ID, MOCK_XCSWAP } from '../tests/fixtures/mockApi'

test('a transfer on its way leads the cross-chain list and opens its timeline', async ({ page }) => {
  await page.goto('/activity?tab=xcm')
  const group = page.locator('.in-flight-group')
  await expect(group).toContainText('In flight · 1')
  await expect(group.locator('tbody tr.in-flight')).toHaveCount(1)
  await expect(group.locator('tbody')).not.toContainText(/8\/13|Signing/)
  await group.locator('tbody tr').first().locator('td').last().click()
  await expect(page).toHaveURL(new RegExp(`/cross-chain/${MOCK_JOURNEY_ID}$`))
  await expect(page.locator('.journey-line')).toContainText('Waiting for 5 more signatures')
  await expect(page.locator('.jl-signers')).toHaveCount(0)
  await page.getByRole('button', { name: 'Show signers' }).click()
  await expect(page.locator('.jl-signers li')).toHaveCount(8)
})

test('the group is the cross-chain tab’s alone, and steps aside for a filter', async ({ page }) => {
  await page.goto('/activity')
  await expect(page.locator('.tbl tbody tr:not(.sk-tr)').first()).toBeVisible()
  await expect(page.locator('.in-flight-group')).toHaveCount(0)
  await page.goto('/activity?tab=xcm&action=out')
  await expect(page.locator('.tbl tbody tr:not(.sk-tr)').first()).toBeVisible()
  await expect(page.locator('.in-flight-group')).toHaveCount(0)
})

test('a digest opens the transfer under its message id', async ({ page }) => {
  await page.goto(`/cross-chain/${MOCK_DIGEST}`)
  await expect(page).toHaveURL(new RegExp(`/cross-chain/${MOCK_JOURNEY_ID}$`))
  await expect(page.locator('.journey-line')).toContainText('Waiting for 5 more signatures')
})

test('a transfer is found in the search by its Wormhole message id and by its digest', async ({ page }) => {
  for (const id of [MOCK_JOURNEY_ID, MOCK_DIGEST]) {
    await page.goto('/activity')
    await page.locator('#topbarSearchInput').fill(id)
    const hit = page.locator('.search-results [role=option]')
    await expect(hit).toHaveCount(1)
    await expect(hit).toContainText('Ethereum → Hydration')
    await hit.click()
    await expect(page).toHaveURL(new RegExp(`/cross-chain/${MOCK_JOURNEY_ID}$`))
  }
})

test('a message id whose transfer is here opens the activity', async ({ page }) => {
  await page.goto(`/cross-chain/${MOCK_XCSWAP.journeyId}`)
  await expect(page).toHaveURL(new RegExp(`/cross-chain-swap/${MOCK_XCSWAP.height}-e${MOCK_XCSWAP.eventIndex}$`))
})

test('a cross-chain swap has a page with its whole route', async ({ page }) => {
  await page.goto(`/cross-chain-swap/${MOCK_XCSWAP.height}-e${MOCK_XCSWAP.eventIndex}`)
  await expect(page.locator('.detail-card').first()).toContainText('Delivered')
  const steps = page.locator('.jl-step')
  await expect(steps).toHaveCount(4)
  await expect(steps.nth(1)).toContainText('13/13')
  await expect(steps.nth(3)).toContainText('Paid out on')
})

for (const path of [`/cross-chain/${MOCK_JOURNEY_ID}`, `/cross-chain-swap/${MOCK_XCSWAP.height}-e${MOCK_XCSWAP.eventIndex}`, '/activity?tab=xcm']) {
  test(`${path.split('/')[1].split('?')[0]} fits a phone`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(path)
    await expect(page.locator('.detail-card, .tbl').first()).toBeVisible()
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
  })
}

test('the signers of a transfer stay inside its card on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/cross-chain/${MOCK_JOURNEY_ID}`)
  await page.getByRole('button', { name: 'Show signers' }).click()
  await expect(page.locator('.jl-signers li').first()).toBeVisible()
  // The card clips what sticks out, so the page's own width would not show it.
  expect(await page.locator('.jl-signers').evaluate(list => {
    const edge = list.closest('.jl-body')!.getBoundingClientRect().right
    return [...list.querySelectorAll('li > *')].every(cell => cell.getBoundingClientRect().right <= edge + 0.5)
  })).toBe(true)
})
