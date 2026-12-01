import type { ClickHouseClient } from '../db/client.ts'
import { cached } from './cache.ts'

// Runtime 459 (hydration-node v56.0.0, referendum 464) removes the DCA pallet. Its
// one-off migration (runtime/hydradx/src/migrations/dca.rs, MigrateDcaToIntents)
// turns every schedule still in storage into a DCA intent, or refunds it when it
// cannot (a Buy order, a budget below one trade, a refused transfer), and clears the
// `DCA` prefix. The pallet crate is gone by then, so none of that emits a DCA event:
// no DCA.Migrated, no DCA.MigrationCancelled, no DCA.Terminated. Read from events
// alone, every schedule alive at the upgrade would stay "active" forever.
//
// So the upgrade itself is the end of every pallet schedule still running, and this
// module is the one place that says so:
//   - DCA_PALLET_RUNNING_SQL gates every live-schedule list: once a runtime at or
//     above 459 is indexed (runtime_upgrades), no pallet schedule is live.
//   - dcaRetirement() names what became of each schedule alive at the upgrade: the
//     DCA intent it was converted into (an Intent.IntentSubmitted the migration
//     emitted outside any extrinsic, matched by owner, pair and per-trade amount), or
//     null when it was refunded instead.

/** The first runtime without the DCA pallet. */
export const DCA_RETIREMENT_SPEC = 459

/**
 * The reason a schedule refunded at the retirement carries where DCA.MigrationCancelled
 * would have named one: the migration logs its cause (buy order, budget below one trade,
 * a refused transfer) but emits nothing a reader could index.
 */
export const DCA_RETIREMENT_REFUND_REASON = 'PalletRetired'

/** True while the indexed chain still runs the DCA pallet (no runtime >= 459 indexed). */
export const DCA_PALLET_RUNNING_SQL =
  `((SELECT count() FROM price_data.runtime_upgrades WHERE spec_version >= ${DCA_RETIREMENT_SPEC}) = 0)`

/**
 * Blocks after the upgrade block the migration's intents may land in. runtime_upgrades
 * names the block whose inherent set the new code (System.CodeUpdated); the new
 * runtime — and its on_runtime_upgrade — runs from the next block.
 */
export const DCA_RETIREMENT_SPAN = 2

export interface RetiredSchedule { id: number; who: string; asset_in: number; asset_out: number; direction: string; amount_per: string }
export interface MigratedIntent { intent_id: string; seq: number; owner: string; asset_in: number; asset_out: number; amount_in: string }

/**
 * Pairs each retired schedule with the intent the migration made of it. The migration
 * walks schedules in id order and creates intents in that order, so both sides are
 * walked ascending and each intent is used once. Only a Sell schedule can convert
 * (a Buy order is refunded), and the intent keeps the schedule's owner, pair and
 * per-trade amount verbatim (its floor and slippage may be tightened, so they are not
 * compared). A schedule with no such intent was refunded: null.
 */
export function matchRetiredSchedules(schedules: readonly RetiredSchedule[], intents: readonly MigratedIntent[]): Map<number, RetiredOutcome> {
  const free = [...intents].sort((a, b) => a.seq - b.seq)
  const out = new Map<number, RetiredOutcome>()
  for (const s of [...schedules].sort((a, b) => a.id - b.id)) {
    const i = s.direction === 'Sell'
      ? free.findIndex(x => x.owner === s.who && Number(x.asset_in) === Number(s.asset_in) && Number(x.asset_out) === Number(s.asset_out) && x.amount_in === s.amount_per)
      : -1
    if (i < 0) { out.set(s.id, { who: s.who, intentId: null }); continue }
    out.set(s.id, { who: s.who, intentId: free[i].intent_id })
    free.splice(i, 1)
  }
  return out
}

/** What became of one schedule at the retirement: its owner and the intent it became (null: refunded). */
export interface RetiredOutcome { who: string; intentId: string | null }

export interface DcaRetirement {
  /** The upgrade block (runtime_upgrades). */
  block: number
  timestamp: string
  /** Every schedule alive at the upgrade → its owner and the intent it became (null when refunded). */
  outcomes: Map<number, RetiredOutcome>
  /** The reverse: a migrated intent → the schedule it replaced. */
  intentFrom: Map<string, number>
}

/** The pallet's retirement as indexed, or null while the chain still runs the pallet. */
export async function dcaRetirement(client: ClickHouseClient): Promise<DcaRetirement | null> {
  return cached('explorer:dca-retirement', 60_000, async () => {
    const upRes = await client.query({
      // detected_at is when the indexer noticed, not chain time: the block's own
      // timestamp comes from blocks.
      // A primary-key read of blocks; minOrNull keeps "no such upgrade" at no row.
      query: `SELECT block_height AS b, toString(block_timestamp) AS ts FROM price_data.blocks
              WHERE block_height = (SELECT minOrNull(block_height) FROM price_data.runtime_upgrades
                                    WHERE spec_version >= {spec:UInt32})
              LIMIT 1`,
      query_params: { spec: DCA_RETIREMENT_SPEC }, format: 'JSONEachRow',
    })
    const up = (await upRes.json<{ b: number; ts: string }>())[0]
    if (!up) return null
    const block = Number(up.b)
    const [schedRes, intentRes] = await Promise.all([
      client.query({
        // Alive at the upgrade: placed before it and never ended by an event.
        query: `SELECT id, who, asset_in, asset_out, direction, toString(amount_per) AS amount_per
                FROM price_data.dca_schedules FINAL
                WHERE block_height < {b:UInt32}
                  AND id NOT IN (SELECT id FROM price_data.dca_events
                                 WHERE event_name IN ('DCA.Completed','DCA.Terminated','DCA.Migrated','DCA.MigrationCancelled'))`,
        query_params: { b: block }, format: 'JSONEachRow',
      }),
      client.query({
        // The migration's intents: DCA intents submitted outside any extrinsic in the
        // blocks the new runtime's first on_runtime_upgrade can run in.
        query: `SELECT toString(intent_id) AS intent_id, seq, owner, asset_in, asset_out, toString(amount_in) AS amount_in
                FROM price_data.intent_orders FINAL
                WHERE kind = 'dca' AND extrinsic_index IS NULL
                  AND block_height BETWEEN {b:UInt32} AND {b2:UInt32}`,
        query_params: { b: block, b2: block + DCA_RETIREMENT_SPAN }, format: 'JSONEachRow',
      }),
    ])
    const schedules = (await schedRes.json<RetiredSchedule>()).map(s => ({ ...s, id: Number(s.id) }))
    const intents = (await intentRes.json<MigratedIntent>()).map(i => ({ ...i, seq: Number(i.seq) }))
    const outcomes = matchRetiredSchedules(schedules, intents)
    const intentFrom = new Map<string, number>()
    for (const [id, o] of outcomes) if (o.intentId) intentFrom.set(o.intentId, id)
    return { block, timestamp: up.ts, outcomes, intentFrom }
  })
}
