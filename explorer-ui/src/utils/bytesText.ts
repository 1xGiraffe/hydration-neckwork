// Bytes that are text. A remark, a name or a note reaches the explorer as hex, and a reader
// wants the words; but most hex is not text (accounts, hashes, EVM calldata), so a string is
// decoded only when all of it is readable UTF-8. The words are someone else's: they are
// rendered as plain text, always beside or in place of bytes the reader can still get at.

const BYTES = /^0x(?:[0-9a-f]{2})+$/i
// Control characters other than line breaks and tabs, code points that stand for no character,
// and the marks that reorder text around them, with which a note could misquote itself.
const UNREADABLE = /(?![\n\r\t])\p{Cc}|[\p{Cn}\p{Co}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/u
// Below this, random bytes (a function selector, a short id) read as text too often.
const MIN_BYTES = 8

/** The text a hex string holds, or null when it is not text. `min` is the fewest bytes trusted to be text. */
export function textOfBytes(value: unknown, min = MIN_BYTES): string | null {
  if (typeof value !== 'string' || !BYTES.test(value)) return null
  const length = value.length / 2 - 1
  if (length < min) return null
  const bytes = Uint8Array.from({ length }, (_, i) => parseInt(value.slice(2 + 2 * i, 4 + 2 * i), 16))
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) } catch { return null }
  return UNREADABLE.test(text) || !text.trim() ? null : text
}

/** The text a named argument holds. A `remark` is a note by definition, however short. */
export const textOfArg = (name: string | undefined, value: unknown): string | null => textOfBytes(value, name === 'remark' ? 1 : MIN_BYTES)
