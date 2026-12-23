// Figures as the explorer writes them (explorer-ui/src/utils/format.ts): short, and with
// the precision a reader can use at a glance.
const trim = (n: number, digits: number): string => n.toFixed(digits)

export function usd(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—'
  const a = Math.abs(n), s = n < 0 ? '−$' : '$'
  if (a >= 1e9) return `${s}${trim(a / 1e9, 2)}B`
  if (a >= 1e6) return `${s}${trim(a / 1e6, a >= 1e8 ? 0 : a >= 1e7 ? 1 : 2)}M`
  if (a >= 1e4) return `${s}${trim(a / 1e3, a >= 1e5 ? 0 : 1)}k`
  if (a >= 100) return `${s}${Math.round(a).toLocaleString('en-US')}`
  if (a >= 1 || a === 0) return `${s}${trim(a, a === 0 ? 0 : 2)}`
  return a >= .01 ? `${s}${trim(a, 2)}` : `${n < 0 ? '−' : ''}<$0.01`
}
/** A price, with four significant digits below one. */
export function price(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—'
  const a = Math.abs(n)
  if (a >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: a >= 10_000 ? 0 : 2 })
  if (a >= 1) return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: a >= 100 ? 2 : 4 })
  if (a === 0) return '0'
  return n.toFixed(Math.min(14, 3 - Math.floor(Math.log10(a))))
}
export const count = (n: number | null | undefined): string => (n == null || !Number.isFinite(n) ? '—' : Math.round(n).toLocaleString('en-US'))
export function big(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—'
  const a = Math.abs(n)
  return a >= 1e15 ? n.toExponential(2) : a >= 1e12 ? `${trim(n / 1e12, 2)}T` : a >= 1e9 ? `${trim(n / 1e9, 2)}B` : a >= 1e6 ? `${trim(n / 1e6, a >= 1e8 ? 0 : 1)}M` : a >= 1e4 ? `${trim(n / 1e3, a >= 1e5 ? 0 : 1)}k` : n.toLocaleString('en-US', { maximumFractionDigits: a < 10 ? 2 : 0 })
}
/** A change given as a fraction: 0.031 → "+3.10%". */
export function change(f: number | null | undefined): string {
  if (f == null || !Number.isFinite(f)) return '—'
  const p = Math.abs(f * 100)
  return `${f < 0 ? '−' : '+'}${p >= 1000 ? big(p) : p.toFixed(p >= 100 ? 0 : p >= 10 ? 1 : 2)}%`
}
/** Raw on-chain units as a readable amount: integer arithmetic until the last four decimals. */
export function amount(raw: string | bigint | null | undefined, decimals: number): string {
  if (raw == null) return '—'
  const v = BigInt(raw), neg = v < 0n, a = neg ? -v : v, unit = 10n ** BigInt(decimals), whole = a / unit
  const s = whole >= 10_000n ? (whole >= 1_000_000n ? big(Number(whole)) : whole.toLocaleString('en-US'))
    : whole >= 1n ? `${whole.toLocaleString('en-US')}${fraction(a % unit, decimals, whole >= 100n ? 2 : 4)}`
      : a === 0n ? '0' : Number(a) / 10 ** decimals < 1e-9 ? '<0.000000001' : price(Number(a) / 10 ** decimals).replace(/0+$/, '')
  return (neg ? '−' : '') + s
}
function fraction(rest: bigint, decimals: number, digits: number): string {
  const s = rest.toString().padStart(decimals, '0').slice(0, digits).replace(/0+$/, '')
  return s ? `.${s}` : ''
}
/** An address as the explorer shortens it; the last three characters are drawn stronger (address()). */
export const shortAddress = (a: string): string => (a.length > 20 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a)

// What the bundled faces can write: Latin, Cyrillic, common signs and colour emoji.
const UNWRITABLE = /[^\u0020-\u007e\u00a0-\u017e\u0400-\u045f\u1e80-\u1e85\u2013\u2014\u2018-\u201e\u2020-\u2022\u2026\u2030\u2039\u203a\u20ac\u2122\u2190-\u2193\u2212\p{Emoji}\u{1f3fb}-\u{1f3ff}\u{e0020}-\u{e007f}\u200d\ufe0f\u20e3]/gu
/** Text a person wrote, on one line, without the signs no bundled font has (they would be empty boxes); '' when nothing is left. */
export const plain = (s: string | null | undefined): string => {
  const kept = (s ?? '').normalize('NFC').replace(/\s+/g, ' ').replace(UNWRITABLE, '').replace(/ {2,}/g, ' ').trim()
  return /[\p{L}\p{N}\p{Emoji}]/u.test(kept) ? kept : ''
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** The api's 'YYYY-MM-DD HH:MM:SS' is UTC. */
export const utc = (s: string | number | Date): Date => (typeof s === 'string' ? new Date(/[TZ]/.test(s) ? s : `${s.replace(' ', 'T')}${s.length > 10 ? 'Z' : ''}`) : new Date(s))
export const day = (d: string | number | Date): string => { const t = utc(d); return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()}` }
export const month = (d: string | number | Date): string => { const t = utc(d); return `${MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()}` }
export const stamp = (d: string | number | Date): string => { const t = utc(d); return `${day(t)} · ${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')} UTC` }
