import { GlobalFonts } from '@napi-rs/canvas'
import { existsSync } from 'node:fs'
import { F } from './theme.ts'

// FONT_DIR holds the brand's full fonts (fonts-src/) and the colour emoji font the image
// installs (Dockerfile). A missing brand font would draw every card in a stand-in face,
// so it stops the process; a host without the emoji font (a developer's) only loses emoji.
const DIR = process.env.FONT_DIR ?? new URL('../../../fonts-src', import.meta.url).pathname
const EMOJI = [process.env.EMOJI_FONT, `${DIR}/NotoColorEmoji.ttf`, '/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf']

for (const [file, family] of [
  ['GazpachoMedium', F.title], ['GazpachoRegular', F.titleLight], ['GeistRegular', F.body], ['GeistMedium', F.bodyMedium],
  ['GeistMonoMedium', F.mono], ['GeistMonoSemiBold', F.monoBold],
] as const) if (!GlobalFonts.registerFromPath(`${DIR}/${file}.woff2`, family)) throw new Error(`font ${file} not found in ${DIR}`)
const emoji = EMOJI.find(p => p && existsSync(p))
if (!emoji || !GlobalFonts.registerFromPath(emoji, F.emoji)) console.warn('[og] no colour emoji font')
