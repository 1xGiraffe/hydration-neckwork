// The New Year numbers (lazy seasonal chunk): finds the celebrated year, whole (2027) or
// short (27), in the numbers already on the page and plays a small random effect on it now and
// then. Everything is drawn on one transparent canvas above the page; no element is changed,
// so it works on every page as it is and any year.

const TAU = Math.PI * 2
const clamp = (v: number) => Math.max(0, Math.min(1, v))
const out = (t: number) => 1 - (1 - t) ** 3
const rand = (seed: number, i: number) => { const x = Math.sin(seed * 127.1 + i * 311.7) * 43758.5453; return x - Math.floor(x) }

/** A number with what belongs to it: "1.27M", "18,799,027", "2027-01-05", "27h". */
const WORD = /[\w…]+(?:[.,:’'-][\w…]+)*/g
const NUMBER = /^\d[\d.,:’'-]*[a-zA-Z]{0,3}$/

/**
 * Where a text shows the year, whole (2027, 2,027) or short (27), alone or inside a longer
 * number; the first place in each number. Addresses and hashes are not numbers.
 */
export function findYear(text: string, year: number): { at: number, text: string }[] {
  const y = String(year), forms = [y, `${y[0]},${y.slice(1)}`, y.slice(2)]
  const found: { at: number, text: string }[] = []
  for (const { 0: word, index } of text.matchAll(WORD)) {
    if (!NUMBER.test(word)) continue
    const form = forms.find(f => word.includes(f))
    if (form) found.push({ at: index + word.indexOf(form), text: form })
  }
  return found
}

type Ctx = CanvasRenderingContext2D
interface Glyph { t: string, x: number, w: number }
/** Where a number is on screen right now, and how its text is set. */
interface Box { x: number, y: number, w: number, h: number, chars: Glyph[], font: string, base: number, color: string, year: number, dpr: number }

// The brand's celebration colours, deeper on the light ground so they still read.
interface Ink { gold: string, hot: string, set: readonly string[] }
const INK: Record<'dark' | 'light', Ink> = {
  dark: { gold: '#ffcf4a', hot: '#fff3c9', set: ['#ff5c93', '#ffcf4a', '#95caff', '#8ee05c', '#dfb1f3'] },
  light: { gold: '#c47f00', hot: '#ffb300', set: ['#e53e76', '#e09a00', '#2c89e9', '#45ac1f', '#b04be0'] },
}

function burst(c: Ctx, x: number, y: number, p: number, R: number, n: number, colors: readonly string[], seed: number) {
  if (p <= 0 || p >= 1) return
  c.lineCap = 'round'
  for (let i = 0; i < n; i++) {
    const a = (i + rand(seed, i) * 0.7) / n * TAU, reach = R * (0.55 + 0.45 * rand(seed, i + 50))
    const at = (q: number): [number, number] => [x + Math.cos(a) * reach * out(q), y + Math.sin(a) * reach * out(q) + q * q * R * 0.4]
    const [x1, y1] = at(p), [x0, y0] = at(Math.max(0, p - 0.1))
    c.globalAlpha = (1 - p) ** 1.3 * (p > 0.5 && (i + Math.floor(p * 30)) % 3 === 0 ? 0.35 : 1)
    c.strokeStyle = colors[i % colors.length]; c.lineWidth = 1.9 * (1 - p * 0.55)
    c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1); c.stroke()
  }
  if (p < 0.22) { c.globalAlpha = 1 - p / 0.22; c.fillStyle = colors[1] ?? colors[0]; c.beginPath(); c.arc(x, y, 3.2 * (1 - p), 0, TAU); c.fill() }
}
function star(c: Ctx, x: number, y: number, r: number, color: string, alpha: number, turn: number) {
  if (alpha <= 0 || r <= 0) return
  c.save(); c.translate(x, y); c.rotate(turn); c.globalAlpha = alpha; c.fillStyle = color; c.beginPath()
  for (let i = 0; i < 8; i++) { const q = i % 2 ? r * 0.26 : r, a = i / 8 * TAU; c.lineTo(Math.cos(a) * q, Math.sin(a) * q) }
  c.closePath(); c.fill(); c.restore()
}
function digits(c: Ctx, b: Box, color: string | ((i: number) => string), alpha: number | ((i: number) => number), blur: number) {
  c.font = b.font; c.textBaseline = 'alphabetic'; c.textAlign = 'left'
  b.chars.forEach((ch, i) => {
    const a = typeof alpha === 'function' ? alpha(i) : alpha
    if (a <= 0.01) return
    c.globalAlpha = a; c.fillStyle = typeof color === 'function' ? color(i) : color
    c.shadowColor = c.fillStyle; c.shadowBlur = blur * b.dpr
    c.fillText(ch.t, ch.x, b.base)
  })
  c.shadowBlur = 0
}
const flash = (c: Ctx, b: Box, k: Ink, a: number) => { digits(c, b, k.gold, a, 12); digits(c, b, k.gold, a, 5) }

// Each effect draws one moment (`t`, 0 to 1) of its run; `ms` is its length and `rest` the
// pause after it. One that `hides` redraws the number itself while the original is transparent.
interface Effect { ms: number, rest: number, hides?: boolean, draw(c: Ctx, b: Box, t: number, k: Ink, s: number): void }

const rollover: Effect['draw'] = (c, b, t, k, s) => {
  const old = String(b.year - 1), now = String(b.year), p = clamp((t - 0.22) / 0.2), e = p < 0.5 ? 2 * p * p : 1 - (2 - 2 * p) ** 2 / 2
  c.font = b.font; c.textBaseline = 'alphabetic'
  const plain = b.chars.filter(ch => /\d/.test(ch.t)), shift = now.length - plain.length
  b.chars.forEach(ch => {
    const i = plain.indexOf(ch), was = i < 0 ? ch.t : old[i + shift]
    if (was === ch.t) { c.globalAlpha = 1; c.fillStyle = b.color; c.fillText(ch.t, ch.x, b.base); return }
    c.save(); c.beginPath(); c.rect(ch.x - 1, b.y, ch.w + 2, b.h); c.clip()
    c.fillStyle = b.color; c.globalAlpha = 1 - e; c.fillText(was, ch.x, b.base - e * b.h)
    c.globalAlpha = e; c.fillText(ch.t, ch.x, b.base + (1 - e) * b.h); c.restore()
  })
  if (t > 0.42) { const q = (t - 0.42) / 0.58; flash(c, b, k, (1 - q) ** 1.6); burst(c, b.x + b.w, b.y + b.h * 0.1, clamp(q * 1.3), b.h * 1.1, 14, k.set, s) }
}

export const EFFECTS: Record<string, Effect> = {
  firework: { ms: 1500, rest: 4200, draw(c, b, t, k, s) {
    const R = b.h * 1.25
    burst(c, b.x + b.w * (0.75 + 0.3 * rand(s, 1)), b.y - b.h * 0.15, clamp(t / 0.7), R, 16, k.set, s)
    burst(c, b.x + b.w * (0.05 + 0.2 * rand(s, 2)), b.y + b.h * 0.1, clamp((t - 0.3) / 0.7), R * 0.8, 12, [k.set[2], k.gold, k.set[4]], s + 9)
  } },
  glow: { ms: 3200, rest: 250, draw(c, b, t, k) { const a = Math.sin(t * Math.PI) ** 2; digits(c, b, k.gold, a * 0.95, 14); digits(c, b, k.gold, a * 0.6, 5) } },
  rocket: { ms: 2100, rest: 4600, draw(c, b, t, k, s) {
    const x = b.x + b.w / 2, top = b.y - b.h * 0.55, p = clamp(t / 0.28)
    if (p < 1) {
      const y = b.y + b.h - (b.y + b.h - top) * out(p)
      for (let i = 0; i < 7; i++) { c.globalAlpha = (1 - i / 7) * 0.9; c.fillStyle = i < 2 ? k.hot : k.gold; c.beginPath(); c.arc(x + Math.sin(i * 2 + p * 9) * i * 0.3, y + i * 2.6, 1.7 - i * 0.18, 0, TAU); c.fill() }
      return
    }
    const q = (t - 0.28) / 0.72
    burst(c, x, top, clamp(q * 1.25), b.h * 1.5, 20, k.set, s)
    flash(c, b, k, clamp(q * 9) * (1 - q) ** 1.4)
  } },
  sparkler: { ms: 2300, rest: 3400, draw(c, b, t, k, s) {
    const p = clamp(t / 0.62), x = b.x + b.w * p, y = b.y + b.h * 0.5 + Math.sin(p * Math.PI * 3) * b.h * 0.22
    digits(c, b, k.gold, i => { const m = (b.chars[i].x + b.chars[i].w / 2 - b.x) / b.w * 0.62; return t < m ? 0 : clamp(1 - (t - m) / 0.45) }, 9)
    if (t > 0.68) return
    const n = Math.floor(t * 60)
    for (let i = 0; i < 13; i++) {
      const a = rand(s + n, i) * TAU, r = b.h * (0.18 + 0.55 * rand(s + n, i + 30)) * clamp((0.68 - t) / 0.06)
      c.globalAlpha = 0.9 - 0.5 * rand(s + n, i + 60); c.strokeStyle = i % 3 ? k.gold : k.hot; c.lineWidth = 1.1; c.lineCap = 'round'
      c.beginPath(); c.moveTo(x + Math.cos(a) * r * 0.25, y + Math.sin(a) * r * 0.25); c.lineTo(x + Math.cos(a) * r, y + Math.sin(a) * r); c.stroke()
    }
    c.globalAlpha = 1; c.fillStyle = k.hot; c.beginPath(); c.arc(x, y, 1.9, 0, TAU); c.fill()
  } },
  wave: { ms: 2600, rest: 1500, draw(c, b, t, k) {
    const n = b.chars.length
    digits(c, b, i => k.set[(i + Math.floor(t * 5)) % k.set.length], i => Math.sin(clamp((t - i / n * 0.3) / 0.7) * Math.PI) ** 0.7, 7)
  } },
  confetti: { ms: 1900, rest: 4400, draw(c, b, t, k, s) {
    for (let i = 0; i < 20; i++) {
      const a = -Math.PI / 2 + (rand(s, i) - 0.5) * 2.1, v = b.h * (1 + 1.1 * rand(s, i + 40)), q = out(t)
      const x = b.x + b.w / 2 + Math.cos(a) * v * q + Math.sin(t * 9 + i) * 2, y = b.y + b.h * 0.3 + Math.sin(a) * v * q + t * t * b.h * 2.1
      c.save(); c.translate(x, y); c.rotate(t * 8 * (rand(s, i + 80) - 0.5) + i); c.globalAlpha = clamp((1 - t) * 2.4) * clamp(t * 14)
      c.fillStyle = k.set[i % k.set.length]; c.scale(1, Math.cos(t * 12 + i)); c.fillRect(-2, -1.2, 4, 2.4); c.restore()
    }
  } },
  bubbles: { ms: 3000, rest: 900, draw(c, b, t, k, s) {
    digits(c, b, k.gold, Math.sin(t * Math.PI) * 0.75, 6)
    for (let i = 0; i < 12; i++) {
      const p = clamp((t - rand(s, i) * 0.5) / 0.5); if (p <= 0 || p >= 1) continue
      const x = b.x + b.w * rand(s, i + 20) + Math.sin(p * 7 + i) * 2.2, y = b.y + b.h * 0.75 - p * b.h * 1.35, r = 0.9 + 1.5 * rand(s, i + 40)
      c.globalAlpha = Math.sin(p * Math.PI) * 0.95; c.strokeStyle = k.gold; c.lineWidth = 0.9; c.beginPath(); c.arc(x, y, r * (0.6 + p * 0.6), 0, TAU); c.stroke()
    }
  } },
  stars: { ms: 2800, rest: 300, draw(c, b, t, k, s) {
    for (let i = 0; i < 6; i++) {
      const p = clamp((t - i * 0.11) / 0.42), side = i / 6
      star(c, b.x - 3 + (b.w + 6) * ((side * 2.6 + rand(s, i) * 0.3) % 1), i % 2 ? b.y + b.h * (0.86 + 0.1 * rand(s, i + 9)) : b.y + b.h * (0.02 + 0.12 * rand(s, i + 9)),
        (3.4 + 3 * rand(s, i + 5)) * Math.sin(p * Math.PI), i % 3 === 1 ? k.set[0] : k.gold, Math.sin(p * Math.PI), p * 1.2)
    }
  } },
  // The old year rolls over to the new one.
  rollover: { ms: 2600, rest: 5200, hides: true, draw: rollover },
  // The roll, the glow and three bursts together.
  finale: { ms: 3600, rest: 6000, hides: true, draw(c, b, t, k, s) {
    if (t < 0.42) return rollover(c, b, t, k, s)
    rollover(c, b, 1, k, s)
    const q = (t - 0.42) / 0.58
    flash(c, b, k, (1 - q) ** 1.1)
    burst(c, b.x + b.w * 0.5, b.y - b.h * 0.45, clamp(q * 1.7), b.h * 1.5, 20, k.set, s)
    burst(c, b.x - b.w * 0.1, b.y - b.h * 0.05, clamp((q - 0.22) * 1.6), b.h, 13, [k.set[2], k.gold, k.set[4]], s + 3)
    burst(c, b.x + b.w * 1.1, b.y, clamp((q - 0.36) * 1.6), b.h, 13, [k.set[0], k.gold, k.set[3]], s + 7)
  } },
}

const NAMES = Object.keys(EFFECTS)
/** A random effect, never the one this number showed last. */
export function nextEffect(last: string | null, random = Math.random): string {
  const names = NAMES.filter(n => n !== last)
  return names[Math.min(names.length - 1, Math.floor(random() * names.length))]
}

interface Target { node: Text, at: number, text: string, due: number, last: string | null, run: Run | null }
interface Run { fx: Effect, from: number, seed: number, checked: number, hidden: Range | null }

const SKIP = 'svg, script, style, noscript, textarea, input, select, [contenteditable]'
const SCAN_EVERY_MS = 500
const VISIBLE_EVERY_MS = 120
const IDLE_MS = 250
const between = (lo: number, hi: number) => lo + Math.random() * (hi - lo)

/** Starts the show; the returned function ends it and removes every trace. */
export function startYearSparks(year: number): () => void {
  const canvas = document.createElement('canvas')
  const c = canvas.getContext('2d')
  if (!c) return () => {}
  canvas.className = 'season-numbers'
  canvas.setAttribute('aria-hidden', 'true')
  document.body.append(canvas)
  // Browsers without the highlight registry keep the number in place under the drawn one.
  const covered = typeof Highlight === 'function' && 'highlights' in CSS ? new Highlight() : null
  if (covered) CSS.highlights.set('season-covered', covered)
  const short = String(year).slice(2)
  const most = window.matchMedia('(max-width: 640px)').matches ? 3 : 5
  let targets = new Map<Text, Target[]>()
  let dirty = true, scannedAt = -Infinity, frame = 0, timer = 0, seed = Math.random() * 1000, drawn = false

  const end = (x: Target) => {
    if (x.run?.hidden) covered?.delete(x.run.hidden)
    x.run = null
  }

  const scan = (now: number) => {
    dirty = false
    scannedAt = now
    const next = new Map<Text, Target[]>()
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    while (walk.nextNode()) {
      const node = walk.currentNode as Text
      if (!node.data.includes(short) || node.parentElement?.closest(SKIP)) continue
      const known = targets.get(node)
      const found = findYear(node.data, year).map(m =>
        known?.find(x => x.at === m.at && x.text === m.text) ?? { node, ...m, due: now + between(200, 2600), last: null, run: null })
      if (found.length) next.set(node, found)
    }
    for (const [node, list] of targets) for (const x of list) if (!next.get(node)?.includes(x)) end(x)
    targets = next
  }

  const measure = (x: Target): Box | null => {
    const parent = x.node.parentElement
    if (!x.node.isConnected || !parent || x.node.data.slice(x.at, x.at + x.text.length) !== x.text) return null
    const range = document.createRange()
    const rects = [...x.text].map((t, i) => {
      range.setStart(x.node, x.at + i)
      range.setEnd(x.node, x.at + i + 1)
      const q = range.getBoundingClientRect()
      return { t, x: q.left, w: q.width, y: q.top, h: q.height }
    })
    const a = rects[0], z = rects[rects.length - 1]
    if (!a.h || !a.w || a.y !== z.y) return null
    const cs = getComputedStyle(parent)
    const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
    c.font = font
    return { x: a.x, y: a.y, w: z.x + z.w - a.x, h: a.h, chars: rects, font, base: a.y + c.measureText('2').fontBoundingBoxAscent, color: cs.color, year, dpr: window.devicePixelRatio }
  }

  // On screen and on top: not scrolled away, clipped, or under a menu or dialog.
  const visible = (x: Target, b: Box): boolean => {
    const top = document.elementFromPoint(b.x + b.w / 2, b.y + b.h / 2)
    return !!top && (top.contains(x.node) || !!x.node.parentElement?.contains(top))
  }

  const begin = (x: Target, now: number): void => {
    const name = nextEffect(x.last), fx = EFFECTS[name]
    x.last = name
    x.run = { fx, from: now, seed: seed++, checked: now, hidden: null }
    if (!fx.hides || !covered) return
    x.run.hidden = document.createRange()
    x.run.hidden.setStart(x.node, x.at)
    x.run.hidden.setEnd(x.node, x.at + x.text.length)
    covered.add(x.run.hidden)
  }

  const wake = () => {
    if (document.hidden || frame || timer) return
    frame = requestAnimationFrame(tick)
  }

  const tick = (now: number) => {
    frame = 0
    if (document.hidden) return
    if (dirty && now - scannedAt >= SCAN_EVERY_MS) scan(now)
    const all = [...targets.values()].flat()
    let running = all.filter(x => x.run).length
    for (const x of all) {
      if (x.run || now < x.due) continue
      const b = running < most ? measure(x) : null
      if (b && visible(x, b)) { begin(x, now); running++ } else x.due = now + between(700, 1600)
    }

    if (running || drawn) {
      const dpr = window.devicePixelRatio, w = Math.round(window.innerWidth * dpr), h = Math.round(window.innerHeight * dpr)
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
      c.setTransform(dpr, 0, 0, dpr, 0, 0)
      c.clearRect(0, 0, window.innerWidth, window.innerHeight)
      drawn = false
    }
    const ink = INK[document.documentElement.dataset.theme === 'light' ? 'light' : 'dark']
    for (const x of all) {
      const run = x.run
      if (!run) continue
      const t = (now - run.from) / run.fx.ms
      const b = t < 1 ? measure(x) : null
      const check = now - run.checked >= VISIBLE_EVERY_MS
      if (check) run.checked = now
      if (!b || (check && !visible(x, b))) {
        x.due = now + run.fx.rest * between(0.7, 1.6)
        end(x)
        running--
        continue
      }
      c.save()
      run.fx.draw(c, b, clamp(t), ink, run.seed)
      c.restore()
      drawn = true
    }

    // Frames only while something moves; between shows a slow look at what is due, and
    // nothing at all on a page without the number until its content changes.
    if (running || drawn) frame = requestAnimationFrame(tick)
    else if (targets.size || dirty) timer = window.setTimeout(() => { timer = 0; wake() }, IDLE_MS)
  }

  const changes = new MutationObserver(() => { dirty = true; wake() })
  changes.observe(document.body, { childList: true, characterData: true, subtree: true })
  document.addEventListener('visibilitychange', wake)
  wake()
  return () => {
    changes.disconnect()
    document.removeEventListener('visibilitychange', wake)
    cancelAnimationFrame(frame)
    window.clearTimeout(timer)
    if (covered) CSS.highlights.delete('season-covered')
    canvas.remove()
  }
}
