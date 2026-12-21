import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

// query_log's TTL is rendered at container start. ClickHouse renames the live table
// to query_log_N when the configured TTL differs from the stored one, so the rendered
// string is pinned here exactly.
const entrypoint = fileURLToPath(new URL('../../clickhouse/docker-entrypoint.sh', import.meta.url))
const ttl = (users: string) =>
  `event_date + INTERVAL 2 DAY DELETE WHERE type = 'QueryFinish' AND query_duration_ms &lt; 1000 AND user IN (${users}) AND query_kind IN ('Select', 'Insert', 'AsyncInsertFlush'), event_date + INTERVAL 30 DAY DELETE`

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

const render = (appUser?: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'ch-entrypoint-'))
  dirs.push(dir)
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    CLICKHOUSE_RENDERED_CONFIG_DIR: dir,
    CLICKHOUSE_UPSTREAM_ENTRYPOINT: 'true',
  }
  if (appUser !== undefined) env.CLICKHOUSE_APP_USER = appUser
  const result = spawnSync('sh', [entrypoint], { encoding: 'utf8', env })
  const file = join(dir, 'query-log-ttl.xml')
  const text = result.status === 0 ? readFileSync(file, 'utf8') : ''
  return { status: result.status, stderr: result.stderr, ttl: /<ttl>(.*)<\/ttl>/.exec(text)?.[1] }
}

describe('clickhouse entrypoint', () => {
  it('keeps the routine rows of default and nobody when no app account is set', () => {
    for (const user of [undefined, '', 'default']) {
      const r = render(user)
      expect(r.status, r.stderr).toBe(0)
      expect(r.ttl).toBe(ttl("'default', ''"))
    }
  })

  it('adds the app account after them', () => {
    const r = render('alice_app')
    expect(r.status, r.stderr).toBe(0)
    expect(r.ttl).toBe(ttl("'default', '', 'alice_app'"))
  })

  it('refuses a name that is not a plain identifier', () => {
    for (const user of ["x') OR 1 --", 'Alice', '1app', 'a<b']) {
      const r = render(user)
      expect(r.status, user).not.toBe(0)
    }
  })
})
