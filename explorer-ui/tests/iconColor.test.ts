import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { SAMPLE_WINDOW_MS, createSampleBatch, vibrantColor } from '../src/utils/iconColor'

// Build an RGBA buffer from a list of [r,g,b,a] pixels.
function rgba(pixels: [number, number, number, number][]): Uint8ClampedArray {
  const out = new Uint8ClampedArray(pixels.length * 4)
  pixels.forEach(([r, g, b, a], i) => { out[i * 4] = r; out[i * 4 + 1] = g; out[i * 4 + 2] = b; out[i * 4 + 3] = a })
  return out
}
function rep(px: [number, number, number, number], n: number): [number, number, number, number][] {
  return Array.from({ length: n }, () => px)
}
function channels(hex: string): [number, number, number] {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)!
  return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)]
}

describe('vibrantColor — dominant saturated color from icon pixels', () => {
  it('returns null when every pixel is transparent', () => {
    expect(vibrantColor(rgba(rep([255, 0, 0, 0], 20)))).toBeNull()
  })

  it('returns null for a flat opaque neutral (white) field — nothing vibrant', () => {
    expect(vibrantColor(rgba(rep([255, 255, 255, 255], 40)))).toBeNull()
  })

  it('picks the saturated colour out of a mostly-white icon', () => {
    // 90% white background, 10% pure red mark → red wins.
    const [r, g, b] = channels(vibrantColor(rgba([...rep([255, 255, 255, 255], 90), ...rep([220, 20, 20, 255], 10)]))!)
    expect(r).toBeGreaterThan(150)
    expect(r).toBeGreaterThan(g + 60)
    expect(r).toBeGreaterThan(b + 60)
  })

  it('recovers the hue of a solid blue field', () => {
    const [r, g, b] = channels(vibrantColor(rgba(rep([30, 90, 230, 255], 30)))!)
    expect(b).toBeGreaterThan(r + 60)
    expect(b).toBeGreaterThan(g + 40)
  })

  it('ignores transparent padding and near-black outlines', () => {
    const [r, g, b] = channels(vibrantColor(rgba([
      ...rep([0, 0, 0, 0], 50),      // transparent padding
      ...rep([10, 10, 10, 255], 20), // black outline
      ...rep([40, 200, 90, 255], 30) // green brand mark
    ]))!)
    expect(g).toBeGreaterThan(r + 60)
    expect(g).toBeGreaterThan(b + 60)
  })

  it('falls back to the icon grey for a monochrome (greyscale) logo', () => {
    // sUSDe-style: transparent padding + opaque mid/light greys, no saturated
    // pixel. Rather than null (→ arbitrary hashed color), return the logo's grey.
    const c = vibrantColor(rgba([...rep([0, 0, 0, 0], 40), ...rep([190, 190, 190, 255], 40), ...rep([225, 225, 225, 255], 20)]))
    expect(c).not.toBeNull()
    const [r, g, b] = channels(c!)
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThan(24) // grey (near-neutral)
    expect(Math.min(r, g, b)).toBeGreaterThan(150) // visible, not black
    expect(Math.max(r, g, b)).toBeLessThan(232)    // not near-white
  })
})

describe('createSampleBatch — landed icon colors redraw the charts together', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('shows samples that land close together once, within the window of the first', () => {
    const show = vi.fn()
    let underWay = 5
    const landed = createSampleBatch(show, () => underWay)
    underWay = 4; landed(true)
    vi.advanceTimersByTime(SAMPLE_WINDOW_MS - 1)
    underWay = 3; landed(true)
    expect(show).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(show).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(SAMPLE_WINDOW_MS * 5)
    expect(show).toHaveBeenCalledTimes(1)
  })

  it('shows the last sample under way at once, and nothing when no color changed', () => {
    const show = vi.fn()
    let underWay = 1
    const landed = createSampleBatch(show, () => underWay)
    landed(false)
    vi.advanceTimersByTime(SAMPLE_WINDOW_MS)
    expect(show).not.toHaveBeenCalled()
    landed(true)
    underWay = 0; landed(false)
    expect(show).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(SAMPLE_WINDOW_MS)
    expect(show).toHaveBeenCalledTimes(1)
  })
})
