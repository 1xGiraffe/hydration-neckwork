// Draws cards to files, to look at them:
//   EXPLORER_API_URL=http://127.0.0.1:3001 node scripts/preview.ts <out dir> /account/… preis:/0-10/1h …
// Writes each card at full size and one sheet of all of them, each beside itself at the
// width a phone's chat shows it (360 px).
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { mkdirSync, writeFileSync } from 'node:fs'
import { labelCard } from '../src/cards/plain.ts'
import { routeFor } from '../src/routes.ts'

const [out, ...paths] = process.argv.slice(2)
if (!out || !paths.length) { console.error('usage: preview.ts <out dir> <path>…'); process.exit(2) }
mkdirSync(out, { recursive: true })
const drawn: Buffer[] = []
for (const p of paths) {
  const host = p.startsWith('preis:') ? 'preis' : 'explorer', path = p.replace(/^preis:/, ''), found = routeFor(host, path), t0 = performance.now()
  if (!found) { console.log(`${p}: no route`); continue }
  let note = '', canvas
  try { canvas = await found.route.draw(found.params, new Date()) } catch (e) { note = ` FAILED ${e instanceof Error ? `${e.name} ${e.message}` : e}`; canvas = labelCard(host, found.route.label(found.params)) }
  const png = await canvas.encode('png'), file = `${out}/${`${host}${path}`.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 80)}.png`
  writeFileSync(file, png); drawn.push(png); console.log(`${file} ${Math.round(performance.now() - t0)} ms ${Math.round(png.length / 1024)} KB${note}`)
}
const row = 325, sheet = createCanvas(1000, Math.max(1, drawn.length) * row + 10), g = sheet.getContext('2d'); g.fillStyle = '#77757c'; g.fillRect(0, 0, 1000, sheet.height)
for (const [i, png] of drawn.entries()) { const im = await loadImage(png); g.drawImage(im, 10, 10 + i * row, 600, 315); g.drawImage(im, 625, 10 + i * row, 360, 189) }
writeFileSync(`${out}/sheet.png`, await sheet.encode('png')); console.log(`${out}/sheet.png`)
process.exit(0)
