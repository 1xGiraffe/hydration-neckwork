// Finished cards on disk, so they outlive a restart and a page's picture is drawn once per
// version. The oldest go first when the store is full.
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export class Store {
  readonly dir: string
  readonly maxBytes: number
  constructor(dir: string, maxBytes: number) { this.dir = dir; this.maxBytes = maxBytes }
  private file(key: string): string { const h = createHash('sha256').update(key).digest('hex'); return join(this.dir, h.slice(0, 2), `${h.slice(2, 42)}.png`) }

  async read(key: string, keepMs: number): Promise<Buffer | null> {
    try { const f = this.file(key); return Date.now() - (await stat(f)).mtimeMs > keepMs ? null : await readFile(f) } catch { return null }
  }
  async write(key: string, png: Buffer): Promise<void> {
    const f = this.file(key), tmp = `${f}.${process.pid}.${Math.random().toString(36).slice(2)}`
    try { await mkdir(join(f, '..'), { recursive: true }); await writeFile(tmp, png); await rename(tmp, f) } catch (e) { console.error('[og] store write failed:', e instanceof Error ? e.message : e); await rm(tmp, { force: true }).catch(() => {}) }
  }
  /** Drops what is older than `keepMs`, then the oldest until the store is below its size. */
  async sweep(keepMs: number): Promise<{ files: number; bytes: number }> {
    const all: { f: string; at: number; size: number }[] = []
    for (const d of await readdir(this.dir).catch(() => [] as string[])) {
      if (!/^[0-9a-f]{2}$/.test(d)) continue
      for (const n of await readdir(join(this.dir, d)).catch(() => [] as string[])) { const f = join(this.dir, d, n), s = await stat(f).catch(() => null); if (s) all.push({ f, at: s.mtimeMs, size: s.size }) }
    }
    all.sort((a, b) => a.at - b.at); let bytes = all.reduce((n, x) => n + x.size, 0), files = all.length
    for (const x of all) { if (Date.now() - x.at <= keepMs && bytes <= this.maxBytes) break; await rm(x.f, { force: true }); bytes -= x.size; files-- }
    return { files, bytes }
  }
}
