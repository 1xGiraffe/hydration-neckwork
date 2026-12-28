import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'

// The dev server sends an empty #root, so the page the head renderer fills is stood in for
// here: its wrapper and the real stylesheet, with no app to replace it.
const css = readFileSync(new URL('../src/styles/global.css', import.meta.url), 'utf8')
const serverPage = `<!doctype html><style>${css}</style><div id="root"><div class="ssr"><h1>Heading</h1></div></div>`

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`the server-written text waits for the app (motion: ${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion })
    await page.setContent(serverPage)
    const heading = page.getByText('Heading')
    await expect(heading).toBeHidden()
    await page.waitForTimeout(1500)
    await expect(heading).toBeHidden()
    // The app never came: the text takes its place.
    await page.evaluate(() => document.getAnimations().forEach(a => { a.currentTime = 9000 }))
    await expect(heading).toBeVisible()
    await expect(page.locator('.ssr')).toHaveCSS('opacity', '1')
  })
}

test.describe('without scripts', () => {
  test.use({ javaScriptEnabled: false })
  test('the server-written text shows soon', async ({ page }) => {
    await page.setContent(serverPage)
    await expect(page.getByText('Heading')).toBeVisible({ timeout: 3000 })
  })
})
