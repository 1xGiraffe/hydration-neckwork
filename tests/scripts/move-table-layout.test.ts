import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../../ops/move-table-layout.sh', import.meta.url))
const T = 'erc20_transfer_deltas'
const OLD = 'toYYYYMM(block_timestamp)'
const NEW = 'toYYYYMM(toStartOfQuarter(block_timestamp) + toIntervalMonth(2))'

interface Scenario {
  args?: string[]
  /** partition key of the table, and of the twin when there is one */
  live?: string
  twin?: string
  /** the twin's view: absent, the table view's SELECT, or another one */
  view?: 'same' | 'other'
  /** chunks each successive comparison finds different; the last answer repeats */
  differ?: string[]
  /** how many exchanges the proof in front of them refuses */
  refusals?: number
  lockHeld?: boolean
}

/** Runs the script against a stub database and returns the statements that change something, in order. */
function run(s: Scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'move-table-layout-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const put = (name: string, text: string) => writeFileSync(join(dir, name), text)
  put(`key.${T}`, s.live ?? OLD)
  if (s.twin) put(`key.${T}_moving`, s.twin)
  if (s.view) put('view', s.view)
  put('differ', (s.differ ?? ['']).join('\n') + '\n')
  put('refusals', String(s.refusals ?? 0))
  writeFileSync(join(bin, 'docker'), `#!/bin/bash
D=${dir}
q=$(cat)
name() { grep -oE "name = '[a-z0-9_]+'" <<<"$q" | grep -oE "[a-z0-9_]+'$" | tr -d "'"; }
case "$q" in
  *'EXCHANGE TABLES'*)
    [[ "$q" == *throwIf*EXCHANGE* ]] || { echo unproven >>$D/log; exit 1; }
    n=$(<$D/refusals); if (( n > 0 )); then echo $((n - 1)) >$D/refusals; echo refused >>$D/log; exit 1; fi
    mv $D/key.${T} $D/x; mv $D/key.${T}_moving $D/key.${T}; mv $D/x $D/key.${T}_moving; echo exchange >>$D/log ;;
  'EXISTS TABLE price_data.'*_mv) [[ -e $D/view ]] && echo 1 || echo 0 ;;
  'EXISTS TABLE price_data.'*) [[ -e $D/key.\${q##*.} ]] && echo 1 || echo 0 ;;
  'SELECT partition_key'*) cat $D/key.$(name) ;;
  'SELECT create_table_query'*) echo 'CREATE MATERIALIZED VIEW price_data.${T}_mv TO price_data.${T} (\`holder\` String) AS SELECT 1 FROM price_data.raw_evm_logs' ;;
  'SELECT count() = 2 AND uniqExact(as_select)'*) [[ "$(<$D/view)" == same ]] && echo 1 || echo 0 ;;
  'CREATE TABLE'*) echo "\${q%% (*}" >>$D/log; sed -E 's/.* PARTITION BY (.*) ORDER BY .*/\\1/' <<<"$q" >$D/key.${T}_moving ;;
  'CREATE MATERIALIZED VIEW'*) echo "\${q%% (*}" >>$D/log; echo same >$D/view ;;
  'SELECT chunk FROM'*) head -1 $D/differ; (( $(wc -l <$D/differ) > 1 )) && sed -i 1d $D/differ; : ;;
  'INSERT INTO'*) echo "copy to $(sed -E 's/INSERT INTO price_data.([a-z0-9_]+) .* = ([0-9]+)$/\\1 \\2/;q' <<<"$q")" >>$D/log ;;
  'OPTIMIZE'*) echo "$q" >>$D/log ;;
  'SELECT max(block_height)'*) echo 18600000 ;;
  'SELECT toUnixTimestamp64Milli'*|'SELECT count()'*) echo 0 ;;
  *) echo "unexpected: $q" >>$D/log ;;
esac
`, { mode: 0o755 })
  const lock = join(dir, 'lock')
  const args = [script, ...s.args ?? [T]]
  const res = spawnSync(...(s.lockHeld ? ['flock', [lock, 'bash', ...args]] : ['bash', args]) as [string, string[]], {
    encoding: 'utf8', timeout: 30_000,
    env: { PATH: `${bin}:${process.env.PATH}`, DEPLOY_LOCK: lock, POLL_S: '0.01' },
  })
  const steps = existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8').trim().split('\n') : []
  return { status: res.status, steps, output: res.stdout + res.stderr, live: readFileSync(join(dir, `key.${T}`), 'utf8').trim() }
}

const CREATES = [`CREATE TABLE IF NOT EXISTS price_data.${T}_moving`, `CREATE MATERIALIZED VIEW price_data.${T}_moving_mv TO price_data.${T}_moving`]
const MERGE = `OPTIMIZE TABLE price_data.${T}_moving FINAL`

describe('ops/move-table-layout.sh', () => {
  it('fills a twin through its own view, proves it equal and exchanges it, dropping nothing', () => {
    const r = run({ differ: ['17 18', ''] })
    expect(r.status, r.output).toBe(0)
    expect(r.steps.slice(0, 2)).toEqual(CREATES)
    expect(r.steps.slice(2, 4).every(q => q.startsWith(`copy to ${T}_moving`))).toBe(true)
    expect(r.steps.slice(4)).toEqual([MERGE, 'exchange'])
    expect(r.live).toBe(NEW)
  })

  it('carries on from a twin an interrupted run left, and copies only what differs', () => {
    const r = run({ twin: NEW, view: 'same', differ: ['18', ''] })
    expect(r.steps, r.output).toHaveLength(3)
    expect(r.steps.slice(1)).toEqual([MERGE, 'exchange'])
  })

  it('exchanges nothing while the two differ', () => {
    const r = run({ differ: ['18'] })
    expect(r.status).toBe(1)
    expect(r.steps).not.toContain('exchange')
    expect(r.output).toContain('nothing was exchanged')
    expect(r.live).toBe(OLD)
  })

  it('compares again when the proof in front of the exchange refuses it', () => {
    const r = run({ twin: NEW, view: 'same', refusals: 1 })
    expect(r.status, r.output).toBe(0)
    expect(r.steps).toEqual(['refused', 'exchange'])
  })

  // An insert that ran across the exchange, or a run cut off right after it.
  it('brings rows only the twin holds back into a table already moved', () => {
    const r = run({ live: NEW, twin: OLD, view: 'same', differ: ['18'] })
    expect(r.status, r.output).toBe(0)
    expect(r.steps).toHaveLength(1)
    expect(r.steps[0]).toMatch(new RegExp(`^copy to ${T}\\b(?!_)`))
  })

  it('goes back by the same proof, and only while the twin is there', () => {
    const back = run({ args: ['--undo', T], live: NEW, twin: OLD, view: 'same' })
    expect([back.status, back.steps, back.live], back.output).toEqual([0, ['exchange'], OLD])
    const gone = run({ args: ['--undo', T], live: NEW })
    expect([gone.status, gone.steps, gone.live]).toEqual([1, [], NEW])
  })

  it('leaves a moved table alone once its twin is dropped', () => {
    const r = run({ live: NEW })
    expect([r.status, r.steps], r.output).toEqual([0, []])
  })

  it('refuses a twin view that selects something else', () => {
    const r = run({ twin: NEW, view: 'other' })
    expect([r.status, r.steps], r.output).toEqual([1, []])
  })

  it('does nothing beside a deploy, or for a table it does not know', () => {
    const held = run({ lockHeld: true })
    expect([held.status, held.steps], held.output).toEqual([1, []])
    expect(run({ args: ['raw_events'] }).status).toBe(2)
  })
})
