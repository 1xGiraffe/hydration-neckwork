import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- a plain build script, no declarations
import { KEEP_DAYS, MAX_BUILDS, planRetention } from '../scripts/retain-assets.mjs'

// A UI deploy keeps the recent builds' chunks (Dockerfile → scripts/retain-assets.mjs),
// so a page fetched before it — by a crawler rendering later, or a tab left open —
// still finds every chunk it names.
const NOW = '2026-12-10T00:00:00.000Z'
const daysAgo = (d: number) => new Date(Date.parse(NOW) - d * 86_400_000).toISOString()
const build = (seq: number, bundle: string, files: string[], retiredAt: string | null) => ({ seq, bundle, builtAt: daysAgo(30), retiredAt, files })

describe('asset retention across UI deploys', () => {
  it('carries the live build forward when it is replaced, and retires it now', () => {
    const { manifests, carried } = planRetention({ previous: [build(3, 'old', ['index-old.js', 'shared.js'], null)], current: { bundle: 'new', files: ['index-new.js', 'shared.js'] }, now: NOW })
    expect(carried).toEqual(['index-old.js'])
    expect(manifests.find((m: { bundle: string }) => m.bundle === 'old').retiredAt).toBe(NOW)
    expect(manifests.at(-1)).toMatchObject({ seq: 4, bundle: 'new', retiredAt: null })
  })

  it('drops builds retired longer ago than the window, and keeps no more than the cap', () => {
    const old = build(1, 'a', ['a.js'], daysAgo(KEEP_DAYS + 1))
    const recent = build(2, 'b', ['b.js'], daysAgo(1))
    expect(planRetention({ previous: [old, recent], current: { bundle: 'c', files: ['c.js'] }, now: NOW }).carried).toEqual(['b.js'])
    const many = Array.from({ length: MAX_BUILDS + 5 }, (_, i) => build(i + 1, `x${i}`, [`x${i}.js`], daysAgo(0.5)))
    expect(planRetention({ previous: many, current: { bundle: 'n', files: [] }, now: NOW }).manifests).toHaveLength(MAX_BUILDS + 1)
  })

  it('treats a rebuild of the same bundle as itself, not a predecessor', () => {
    const { manifests, carried } = planRetention({ previous: [build(5, 'same', ['gone.js'], null)], current: { bundle: 'same', files: ['index-same.js'] }, now: NOW })
    expect(carried).toEqual([])
    expect(manifests).toHaveLength(1)
  })

  it('is wired into the image: a neutral default, the manifests outside the web root', () => {
    const docker = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8')
    const base = /^FROM (nginx:\S+@sha256:[0-9a-f]{64})$/m.exec(docker)?.[1]
    expect(base).toBeTruthy()
    // The default previous image is the pinned base itself (no assets), so a fresh clone builds.
    expect(docker).toContain(`ARG PREVIOUS_ASSETS_FROM=${base}`)
    expect(docker).toMatch(/node scripts\/retain-assets\.mjs \/prev\/html\/assets \/prev\/asset-builds dist\/assets \/app\/asset-builds "\$id"/)
    expect(docker).toContain('COPY --from=build /app/asset-builds /usr/share/nginx/asset-builds')
  })
})
