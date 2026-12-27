import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { LIVE_WORKLOAD } from '../../src/db/client.ts'

const root = new URL('../../', import.meta.url)
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8')
const sources = (dir: string): string[] => readdirSync(new URL(dir, root), { recursive: true, encoding: 'utf8' })
  .filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts')).map(file => `${dir}${file}`)

describe('the live workload', () => {
  it('is named by the two follower databases and nowhere else', () => {
    const files = [...sources('src/'), ...sources('api/src/')]
    expect(files.filter(file => read(file).includes('LIVE_WORKLOAD')).sort()).toEqual(['src/db/client.ts', 'src/db/database.ts', 'src/raw/database.ts'])
    expect(files.filter(file => /\bworkload\s*[:=]\s*['"`]/.test(read(file)))).toEqual(['src/db/client.ts'])
  })

  it('is one the schema declares, beside a capped default', () => {
    const schema = read('clickhouse/schema/032_workloads.sql')
    expect(schema).toContain(`CREATE OR REPLACE WORKLOAD ${LIVE_WORKLOAD.workload} IN all`)
    expect(schema).toMatch(/WORKLOAD default IN all SETTINGS max_concurrent_threads_ratio_to_cores = 2, max_cpu_share = 0\.\d+, max_burst_cpu_seconds = 0\.\d+;/)
  })
})
