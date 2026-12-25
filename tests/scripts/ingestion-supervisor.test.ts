import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const supervisorUrl = new URL('../../scripts/ingestion-supervisor.sh', import.meta.url)
const supervisorPath = fileURLToPath(supervisorUrl)
const supervisorScript = readFileSync(supervisorUrl, 'utf8')
const composeFile = readFileSync(new URL('../../docker-compose.yml', import.meta.url), 'utf8')

describe('ingestion supervisor', () => {
  it('has valid Bash syntax', () => {
    const result = spawnSync('bash', ['-n', supervisorPath], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
  })

  it('uses the Hydration Neckwork namespace for default runtime resources', () => {
    expect(composeFile).toContain('name: hydration-neckwork')
    expect(composeFile).toContain('container_name: hydration-neckwork-preis-ui')
    expect(composeFile).toContain('container_name: hydration-neckwork-explorer-ui')
    expect(composeFile).toContain('image: hydration-neckwork-indexer:latest')
    expect(composeFile).toContain('hydration-neckwork-clickhouse-data')
    expect(composeFile).toContain('name: hydration-neckwork-network')
    expect(supervisorScript).toContain('hydration-neckwork-raw-backfill-')
    expect(supervisorScript).toContain('hydration-neckwork-main-backfill-')
    expect(supervisorScript).toContain('hydration-neckwork-main-live')
  })

  it('gives the live price worker the same small request capacity in the script and in Compose', () => {
    const script = supervisorScript.match(/^LIVE_MAIN_CAPACITY="\$\{LIVE_MAIN_CAPACITY:-(\d+)\}"$/m)
    const compose = composeFile.match(/LIVE_MAIN_CAPACITY=\$\{LIVE_MAIN_CAPACITY:-(\d+)\}/)
    expect(script?.[1]).toBe('3')
    expect(compose?.[1]).toBe('3')
  })
})

/**
 * Runs the pause between two passes with a stand-in `docker` and a `sleep` that only
 * moves the clock, and returns how long the pause was.
 */
function pauseLength(options: { docker: string; workerAge: number; enabled?: boolean }): number {
  const result = spawnSync('bash', ['-c', `
    SUPERVISOR_NO_MAIN=1
    POLL_SECONDS=60
    LIVE_MAIN_ENABLED=${options.enabled ?? true}
    LIVE_MAIN_NAME=price-live
    source "${supervisorPath}"
    docker() { ${options.docker}; }
    sleep() { SECONDS=$((SECONDS + $1)); }
    SECONDS=1000
    LIVE_MAIN_STARTED_AT=$((1000 - ${options.workerAge}))
    wait_for_next_pass
    echo "$((SECONDS - 1000))"
  `], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
  return Number(result.stdout.trim())
}

describe('pause between two supervisor passes', () => {
  // The clock is real, so a slow machine may add a second to a pause.
  const up = String.raw`printf 'price-live\tUp 3 hours\nother\tUp 2 days\n'`
  const down = String.raw`printf 'other\tUp 2 days\nprice-live-2\tUp 2 days\n'`

  it('lasts the whole poll interval while the live price worker runs', () => {
    expect(pauseLength({ docker: up, workerAge: 10_000 })).toBeGreaterThanOrEqual(60)
  })

  it('ends at the first check once the worker is down', () => {
    expect(pauseLength({ docker: down, workerAge: 10_000 })).toBeLessThan(10)
  })

  it('restarts a worker that keeps failing no faster than once per interval', () => {
    expect(pauseLength({ docker: down, workerAge: 0 })).toBeGreaterThanOrEqual(60)
    expect(pauseLength({ docker: down, workerAge: 30 })).toBeGreaterThanOrEqual(30)
  })

  it('finds nothing to restart when Docker does not answer or the worker is switched off', () => {
    expect(pauseLength({ docker: 'return 1', workerAge: 10_000 })).toBeGreaterThanOrEqual(60)
    expect(pauseLength({ docker: down, workerAge: 10_000, enabled: false })).toBeGreaterThanOrEqual(60)
  })
})
