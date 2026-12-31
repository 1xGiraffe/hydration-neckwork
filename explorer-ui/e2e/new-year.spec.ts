import { expect, test } from './fixtures/test'

// The New Year set lights up the year wherever it stands on a page. It draws on its
// own canvas and leaves the page's elements as they are.
test.describe('the New Year numbers', () => {
  const plant = () => {
    const p = document.createElement('p')
    p.id = 'planted'
    p.textContent = `Happy ${new Date().getFullYear() + (new Date().getMonth() ? 1 : 0)}`
    p.style.cssText = 'position:fixed;left:40px;top:300px;font-size:40px;z-index:5'
    document.body.append(p)
  }
  const painted = () => {
    const canvas = document.querySelector<HTMLCanvasElement>('.season-numbers')
    if (!canvas?.width) return false
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height)
    return data.some(v => v > 0)
  }

  test('draws over a number that appears, and stops with the decorations', async ({ page }) => {
    await page.goto('/security?season=newyear')
    await expect(page.locator('.season-numbers')).toBeAttached()
    await page.evaluate(plant)
    const before = await page.locator('#planted').innerHTML()
    await expect.poll(() => page.evaluate(painted), { timeout: 10_000 }).toBe(true)
    expect(await page.locator('#planted').innerHTML()).toBe(before)
    await page.evaluate(() => localStorage.setItem('explorer-season-decor', 'off'))
    await page.reload()
    await expect(page.locator('.sec-title').first()).toBeVisible()
    await expect(page.locator('.season-numbers')).toHaveCount(0)
  })

  test('is not there for a reader who asked for less motion', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/security?season=newyear')
    await expect(page.locator('.season-hat-newyear')).toBeAttached()
    await expect(page.locator('.season-numbers')).toHaveCount(0)
  })
})
