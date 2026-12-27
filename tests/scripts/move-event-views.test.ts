import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../../ops/move-event-views.sh', import.meta.url))

interface Scenario {
  /** compose services with a running container; a listed raw-indexer ends after `rangePolls` looks */
  running: string[]
  /** services whose container exists but is stopped */
  stopped?: string[]
  rangePolls?: number
  /** seconds the script waits for range workers; wide, so a slow host does not decide a scenario */
  rangeWaitS?: number
  /** views on raw_events before the move */
  onRaw: number
  /** what the switch does: moves all, moves none and fails, or leaves the views broken */
  move?: 'ok' | 'fails' | 'breaks'
  /** a service that `compose stop` does not stop */
  unstoppable?: string
  to?: string
}

/**
 * Runs the script against a stub `docker` that keeps one file per running container, and
 * returns the steps that change something, in order.
 */
function run(s: Scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'move-event-views-'))
  const bin = join(dir, 'bin')
  const up = join(dir, 'up')
  const known = join(dir, 'known')
  for (const d of [bin, up, known]) mkdirSync(d)
  for (const svc of s.running) writeFileSync(join(up, svc), '')
  for (const svc of [...s.running, ...s.stopped ?? []]) writeFileSync(join(known, svc), '')
  writeFileSync(join(dir, 'polls'), String(s.rangePolls ?? 0))
  writeFileSync(join(dir, 'raw'), String(s.onRaw))
  writeFileSync(join(bin, 'docker'), `#!/bin/bash
D=${dir}
if [[ "$1" == ps ]]; then
  svc=$(grep -oE 'compose.service=[a-z-]+' <<<"$*"); svc=\${svc#*=}
  if [[ "$2" == -a ]]; then [[ -e $D/known/$svc ]] && echo "$svc"; exit 0; fi
  if [[ "$svc" == raw-indexer && -e $D/up/$svc ]]; then
    n=$(<$D/polls); (( n > 0 )) || { rm $D/up/$svc; exit 0; }; echo $((n - 1)) >$D/polls
  fi
  [[ -e $D/up/$svc ]] && echo "$svc"
  exit 0
fi
if [[ "$1" == start ]]; then echo "start $2" >>$D/log; touch $D/up/$2; exit 0; fi
case "$2" in
  stop) echo "stop $3" >>$D/log; [[ "$3" == "${s.unstoppable ?? ''}" ]] || rm -f $D/up/$3 ;;
  start) echo 'missing dependency schema-bootstrap' >&2; exit 1 ;;
  run)
    raw=$(<$D/raw)
    case "$*" in
      *--check*) [[ -e $D/broken ]] && { echo broken; exit 1; }; echo "[event-views] views: $((60 - raw)) on raw_events_active, $raw on raw_events" ;;
      *--to=*)
        all="$*"; echo "move \${all##*--to=} beside [$(ls $D/up | tr '\\n' ' ')]" >>$D/log
        case "${s.move ?? 'ok'}" in fails) exit 1 ;; breaks) touch $D/broken; exit 1 ;; esac
        [[ "$*" == *--to=active ]] && echo 0 >$D/raw || echo 60 >$D/raw ;;
    esac ;;
esac
`, { mode: 0o755 })
  const res = spawnSync('bash', [script, ...s.to ? [s.to] : []], {
    encoding: 'utf8', timeout: 30_000,
    env: { PATH: `${bin}:${process.env.PATH}`, DEPLOY_LOCK: join(dir, 'lock'), POLL_S: '0.01', RANGE_WAIT_S: String(s.rangeWaitS ?? 20) },
  })
  const steps = existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8').trim().split('\n') : []
  return { status: res.status, steps, output: res.stdout + res.stderr }
}

const ALL = ['raw-live', 'ingestion-supervisor']
const STOPS = ['stop ingestion-supervisor', 'stop raw-live']
const STARTS = ['start raw-live', 'start ingestion-supervisor']

describe('ops/move-event-views.sh', () => {
  it('moves the views with every writer stopped, then starts them again', () => {
    const r = run({ running: ALL, onRaw: 60 })
    expect(r.steps, r.output).toEqual([...STOPS, 'move active beside []', ...STARTS])
    expect(r.status).toBe(0)
    expect(run({ running: ALL, onRaw: 0, to: 'raw' }).steps).toEqual([...STOPS, 'move raw beside []', ...STARTS])
  })

  it('stops nothing when there is nothing to move, but starts ingestion an earlier run left stopped', () => {
    const idle = run({ running: ALL, onRaw: 0 })
    expect([idle.status, idle.steps]).toEqual([0, []])
    const left = run({ running: [], stopped: ALL, onRaw: 0 })
    expect([left.status, left.steps]).toEqual([0, ['move active beside []', ...STARTS]])
  })

  it('starts no container a deployment does not have', () => {
    expect(run({ running: ['raw-live'], onRaw: 60 }).steps).toEqual(['stop raw-live', 'move active beside []', 'start raw-live'])
  })

  it('keeps raw-live going until the last range worker has finished', () => {
    const r = run({ running: [...ALL, 'raw-indexer'], rangePolls: 3, onRaw: 60 })
    expect(r.steps, r.output).toEqual([...STOPS, 'move active beside []', ...STARTS])
  })

  it('gives up on a range worker that does not finish, with raw-live never stopped', () => {
    const r = run({ running: [...ALL, 'raw-indexer'], rangePolls: 1e6, rangeWaitS: 1, onRaw: 60 })
    expect(r.status).toBe(1)
    expect(r.steps, r.output).toEqual(['stop ingestion-supervisor', ...STARTS])
  })

  it('moves nothing while a writer still runs', () => {
    const r = run({ running: ALL, onRaw: 60, unstoppable: 'raw-live' })
    expect(r.status).toBe(1)
    expect(r.steps.filter(s => s.startsWith('move'))).toEqual([])
    expect(r.output).toContain('raw-live is running, so an insert could start')
  })

  it('starts ingestion after a failed move whose views are all whole, and reports the failure', () => {
    const r = run({ running: ALL, onRaw: 60, move: 'fails' })
    expect(r.status).toBe(1)
    expect(r.steps.slice(-2)).toEqual(STARTS)
  })

  it('leaves ingestion stopped when the views cannot be verified', () => {
    const r = run({ running: ALL, onRaw: 60, move: 'breaks' })
    expect(r.status).toBe(1)
    expect(r.steps).toEqual([...STOPS, 'move active beside []'])
    expect(r.output).toContain('stay STOPPED')
  })
})
