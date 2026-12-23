// Small shapes and colour sums the cards share.
import { box, words, type G } from './draw.ts'
import { T } from './theme.ts'

export interface Box { x: number; y: number; w: number; h: number }

export const clamp = (v: number, a: number, b: number): number => Math.min(b, Math.max(a, v))
export const sum = (v: readonly number[]): number => v.reduce((a, b) => a + b, 0)
/** Both colours are #rrggbb, and so is the answer. */
export function mix(a: string, b: string, t: number): string {
  const k = clamp(t, 0, 1), part = (c: string, i: number) => parseInt(c.slice(i, i + 2), 16)
  return `#${[1, 3, 5].map(i => Math.round(part(a, i) + (part(b, i) - part(a, i)) * k).toString(16).padStart(2, '0')).join('')}`
}
export const alpha = (c: string, a: number): string => c + Math.round(clamp(a, 0, 1) * 255).toString(16).padStart(2, '0')
export function line(g: G, x1: number, y1: number, x2: number, y2: number, color: string, width = 2, dash: number[] = []): void {
  g.beginPath(); g.setLineDash(dash); g.strokeStyle = color; g.lineWidth = width; g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke(); g.setLineDash([])
}
export function dot(g: G, x: number, y: number, r: number, color: string, edge = 0): void {
  g.beginPath(); g.arc(x, y, r, 0, 7); g.fillStyle = color; g.fill(); if (edge) { g.strokeStyle = T.bg; g.lineWidth = edge; g.stroke() }
}
export type Key = [color: string, label: string]
/** What the colours mean, beside each other or below each other; returns where the last one ends. */
export function keys(g: G, items: readonly Key[], x: number, y: number, o: { size?: number; column?: boolean } = {}): number {
  const { size = 24, column = false } = o; let at = x
  items.forEach(([c, s], i) => { const top = column ? y + i * size * 1.6 : y; box(g, column ? x : at, top - size * .7, size * .68, size * .68, 5, c, alpha(T.high, .12)); const w = words(g, s, (column ? x : at) + size, top, size, T.mid); at += size + w + size * 1.1 })
  return at - size * 1.1
}
