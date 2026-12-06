import { crc32 } from '../../src/services/imageSanitize.ts'

// Small structurally valid images (the avatar check walks the container; it
// never decodes pixels, so the pixel data itself is placeholder bytes).
export const u32be = (n: number) => [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]
export const pngChunk = (type: string, data: number[]) => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), Buffer.from(data)])
  return Buffer.concat([Buffer.from(u32be(data.length)), body, Buffer.from(u32be(crc32(body)))])
}
export const png = (w: number, h: number, extra: Buffer[] = []) => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  pngChunk('IHDR', [...u32be(w), ...u32be(h), 8, 6, 0, 0, 0]), ...extra, pngChunk('IDAT', [1, 2, 3]), pngChunk('IEND', []),
])
export const webp = (w: number, h: number) => {
  const vp8l = Buffer.alloc(13)
  vp8l.write('VP8L', 0, 'latin1'); vp8l.writeUInt32LE(5, 4); vp8l[8] = 0x2f
  vp8l.writeUInt32LE(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14), 9)
  const out = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), vp8l, Buffer.alloc(1)])
  out.writeUInt32LE(out.length - 8, 4)
  return out
}
export const jpeg = (w: number, h: number, extra: Buffer[] = []) => Buffer.concat([
  Buffer.from([0xff, 0xd8]), ...extra,
  Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 0x01, 0x01, 0x11, 0x00]),
  Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]), Buffer.from([0x12, 0x34]),
  Buffer.from([0xff, 0xd9]),
])
