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

/** Runs `body` in the supervisor's shell, 1000 s in, with a `sleep` that only moves the clock. */
function inSupervisor(body: string, enabled = true): string {
  const result = spawnSync('bash', ['-c', `
    SUPERVISOR_NO_MAIN=1
    POLL_SECONDS=60
    LIVE_MAIN_ENABLED=${enabled}
    LIVE_MAIN_NAME=price-live
    source "${supervisorPath}"
    sleep() { SECONDS=$((SECONDS + $1)); }
    SECONDS=1000
    ${body}
  `], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}

/** How long the pause between two passes lasts with a stand-in `docker`. */
function pauseLength(options: { docker: string; workerAge: number; enabled?: boolean }): number {
  return Number(inSupervisor(`
    docker() { ${options.docker}; }
    LIVE_MAIN_STARTED_AT=$((1000 - ${options.workerAge}))
    wait_for_next_pass
    echo "$((SECONDS - 1000))"
  `, options.enabled))
}

describe('pause between two supervisor passes', () => {
  // The clock is real, so a slow machine may add a second to a pause.
  const up = String.raw`printf 'a1\tprice-live\tUp 3 hours\nb2\tother\tUp 2 days\n'`
  const down = String.raw`printf 'b2\tother\tUp 2 days\nc3\tprice-live-2\tUp 2 days\n'`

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

describe('live price container between two states', () => {
  /**
   * One look at the live price worker at each time in `passes` (seconds since the first).
   * `listing` prints the containers at time $t. Returns every removal and start as "time command".
   */
  function replacements(listing: string, passes: number[]): string[] {
    const out = inSupervisor(`
      exec 3>&1
      ch_query() { echo 5; }
      docker() {
        if [[ "$1" == ps ]]; then ${listing}; else echo "$t $1" >&3; fi
      }
      for t in ${passes.join(' ')}; do
        SECONDS=$((1000 + t))
        cleanup_live_main >/dev/null
      done
    `)
    return out.trim().split('\n').filter(Boolean)
  }
  const inState = (status: string) => String.raw`printf 'a1\tprice-live\t${status}\n'`

  it.each(['Created', 'Restarting (1) 2 seconds ago', 'Removal In Progress'])(
    'is left alone while %s, and replaced once stuck there for a whole interval',
    (status) => {
      expect(replacements(inState(status), [0, 5, 50])).toEqual([])
      expect(replacements(inState(status), [0, 5, 61])[0]).toBe('61 rm')
    },
  )

  it('is given a new interval when it is another container or ran in between', () => {
    const another = String.raw`printf '%s\tprice-live\tCreated\n' "$( ((t < 40)) && echo a1 || echo a2)"`
    expect(replacements(another, [0, 40, 80])).toEqual([])
    const ranBetween = String.raw`printf 'a1\tprice-live\t%s\n' "$( ((t == 30)) && echo 'Up 1 second' || echo 'Restarting (1)')"`
    expect(replacements(ranBetween, [0, 30, 61])).toEqual([])
  })

  it('is replaced at once when stopped, and left alone when running or not known', () => {
    expect(replacements(inState('Exited (1) 6 seconds ago'), [0])[0]).toBe('0 rm')
    expect(replacements(inState('Up 3 hours'), [0, 61])).toEqual([])
    expect(replacements('return 1', [0, 61])).toEqual([])
  })

  it('does not cut the pause short', () => {
    expect(pauseLength({ docker: inState('Created'), workerAge: 10_000 })).toBeGreaterThanOrEqual(60)
  })
})
