import type { FastifyPluginAsync } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import type { ClickHouseClient } from '../../db/client.ts'
import { cached } from '../../services/cache.ts'
import {
  errorEnvelope, feedPage, requireCursor, requirePositionCursor, zAccountRef, zAssetId, zCursor, zError,
  zFeedPage, zIsoTimestamp, zLimit, zLooperRef, zOrder, zTimeParam, zWindowedFeedQuery,
} from '../schemas/common.ts'
import { windowKey } from '../services/feed.ts'
import { liveHeadTag, notFoundContext } from '../services/head.ts'
import { extrinsicsFeed } from '../services/chainCore.ts'
import {
  accountBalances, accountEvents, accountSummary, accountTransfers, balanceHistory,
} from '../services/accountsCore.ts'
import { zExtrinsicItem } from './extrinsicsShared.ts'
import { zTransfer } from './transfersShared.ts'
import { UNSEEN_IS_EMPTY, requireParsedAddress, zAccountParams } from './accountsShared.ts'

const zSummary = z.object({
  account: zAccountRef,
  identity: z.object({
    display: z.string(),
    verified: z.boolean(),
    chain: z.string().describe('Which identity chain the display name comes from (hydration, polkadot-people, …).'),
  }).nullable(),
  tags: z.array(z.object({ labelId: z.string(), name: z.string() }))
    .describe('Code-defined system tags (exchanges, treasuries, protocol accounts). Chain-derived; user tags are never exposed.'),
  firstSeen: zIsoTimestamp.nullable().describe('Time of the first indexed event naming the account — any pallet, any asset.'),
  firstSeenBlock: z.number().int().nullable(),
  lastSeen: zIsoTimestamp.nullable().describe('Time of the newest indexed event naming the account.'),
  lastSeenBlock: z.number().int().nullable(),
})

const zBalanceItem = z.object({
  assetId: zAssetId,
  symbol: z.string(),
  decimals: z.number().int(),
  kind: z.enum(['substrate', 'erc20', 'atoken', 'vdebt'])
    .describe('substrate: pallet balances/tokens. erc20: EVM wallet balance (HOLLAR & co). atoken: money-market supply, stated in redeemable underlying. vdebt: money-market variable debt owed, in underlying units.'),
  amount: z.string().describe('Raw integer in the asset\'s native decimals. For atoken/vdebt: the CURRENT underlying value (scaled balance × live reserve index).'),
  free: z.string().nullable(),
  reserved: z.string().nullable(),
  valueUsd: z.string().nullable().describe('At the CURRENT price (balances are positions, not flows); null when the asset has no fresh price.'),
  uncounted: z.enum(['pool-hub-reserve', 'strategy-custody']).optional().describe('Present on a holding no total counts: `pool-hub-reserve` — the Omnipool pallet account\'s own H2O reserve (H2O is priced off the assets that pool holds, so its `valueUsd` restates the pool\'s TVL); `strategy-custody` — any holding or position of a strategy custody account (the Juicer vaults, their loop and yield fund; the BIL vault and the Decentral pool it invests in; the Bonds pallet pot; the currency reserve, which holds the ERC-20-bound tokens reserved by orders and intents), which their share holders\' jETH, jBTC, uBIL and BIL — the bond holders\' bonds, the reserving owners\' `reserved` balances — already value. The item keeps its `valueUsd`, `totals` leave it out.'),
  looper: zLooperRef,
})

const zBalanceTotals = z.object({
  assetsUsd: z.string().describe('Everything held (substrate, ERC-20, supplied money-market positions, Looper positions included) at current prices, priced items only, less any item flagged `uncounted`.'),
  debtUsd: z.string().describe('Variable debt owed, at current prices.'),
  netUsd: z.string().describe('assetsUsd − debtUsd; negative when the debt exceeds the priced holdings.'),
})

const zHistoryPoint = z.object({
  intervalStart: zIsoTimestamp,
  balance: z.string().describe('Raw integer balance at the end of the interval.'),
  lastBlock: z.number().int(),
})

const zAccountEvent = z.object({
  blockHeight: z.number().int(),
  eventIndex: z.number().int(),
  extrinsicIndex: z.number().int().nullable(),
  extrinsicHash: z.string().nullable().describe('Hash of the carrying extrinsic; null for a block-hook row.'),
  eventName: z.string().describe('`Pallet.Event`.'),
  timestamp: zIsoTimestamp,
  assetId: zAssetId,
  amount: z.string().nullable(),
})

export const accountsRoutes: FastifyPluginAsync<{ client: ClickHouseClient }> = async (fastify, opts) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>()

  app.get('/v1/accounts/:address', {
    schema: {
      tags: ['accounts'],
      summary: 'Account summary',
      description: [
        'On-chain identity (highest-priority display across the identity chains the index snapshots), code-defined system tags, and the first/last indexed event naming the account across every pallet and asset. Input accepts SS58 (any prefix), H160, or 0x-prefixed public-key hex; the response carries the canonical form.',
        'A 404 means the address is VALID but nothing in the index has ever named it — the context carries the indexed head. An unparseable address is a 400.',
      ].join('\n\n'),
      params: zAccountParams,
      response: { 200: zSummary, 400: zError, 404: zError },
    },
  }, async (request, reply) => {
    const parsed = requireParsedAddress(request.params.address)
    const summary = await cached(`data:accounts:summary:${parsed.accountId}`, 10_000, () => accountSummary(opts.client, parsed))
    if (!summary) {
      return reply.code(404).send(errorEnvelope('not_found', `${parsed.address} is a valid address but has never been seen on Hydration`,
        await notFoundContext(opts.client, { hint: 'list endpoints under /v1/accounts/{address}/ answer 200 with empty items for such an address' })))
    }
    return summary
  })

  app.get('/v1/accounts/:address/balances', {
    schema: {
      tags: ['accounts'],
      summary: 'Current balances: Substrate tokens, ERC-20 tokens and money-market positions',
      description: [
        'Three composed sources, deliberately separate kinds: substrate pallet balances, EVM wallet (ERC-20) balances, and money-market positions reconstructed from the scaled-balance anchor plus indexed deltas times the live reserve index (integer arithmetic end to end). A supplied asset does NOT appear as a substrate balance — it appears as its `atoken` row; variable debt appears as `vdebt`.',
        'USD values are at the current price (the same freshness rule as /v1/assets: a feed older than 30 days prices nothing), and `totals` sums the priced items exactly — except an item flagged `uncounted`: the Omnipool pallet account\'s own H2O reserve, which H2O is priced off, so counting it would state the pool\'s TVL a second time, and a custody account\'s holdings (the Juicer vaults, their loop and yield fund; the BIL vault and the Decentral pool; the Bonds pallet pot, which holds the underlying of every outstanding bond), which their share holders\' jETH, jBTC, uBIL and BIL and the bond holders\' bonds already value. Strategy share tokens (jETH, jBTC, uBIL, BIL) are valued at NAV — `navPriceUsd` on /v1/assets — not at their market price. A bond (the Bonds pallet\'s, e.g. HOLLARb) is valued at its underlying\'s price × the bond rule: from maturity it redeems 1:1 (face); before it, at its primary sale\'s price (net of the fee) while that sale stands, then that price accreting to face by maturity (simple interest); a bond with no such sale is unpriced until it matures.',
        'Looper positions the account holds (leveraged positions, each under a contract of its own) are part of it: what each one holds and owes is an item of its own, named by `looper`, and `totals` count it. Asking for a position\'s own contract address states that contract alone, so do not add the two. ' + UNSEEN_IS_EMPTY,
      ].join('\n\n'),
      params: zAccountParams,
      response: { 200: z.object({ items: z.array(zBalanceItem), totals: zBalanceTotals }), 400: zError },
    },
  }, async request => {
    const parsed = requireParsedAddress(request.params.address)
    return cached(`data:accounts:balances:${parsed.accountId}`, 5_000, () => accountBalances(opts.client, parsed))
  })

  app.get('/v1/accounts/:address/balances/history', {
    schema: {
      tags: ['accounts'],
      summary: 'Balance history of one asset, hourly, daily or weekly',
      description: [
        'End-of-interval balances from the hourly/weekly aggregates. `asset` is required — the backing keys are (account, asset, interval), so one asset\'s history is a key-range read.',
        '`bucket`: `hour` (default), `day` (UTC days — the hourly states merged per day, so a day\'s value is its last hourly observation) or `week` (UTC weeks starting Monday). `intervalStart` is the interval\'s start; the balance is as at its end.',
        'Intervals with no observation are absent, not zero: the balance only changes when an observation lands, so a consumer should carry the last seen value forward.',
        'Looper positions the account holds (leveraged positions, each under a contract of its own) are part of it: an interval\'s balance is the account\'s own plus that of every position it held at the interval\'s end. ' + UNSEEN_IS_EMPTY,
      ].join('\n\n'),
      params: zAccountParams,
      querystring: z.object({
        asset: zAssetId,
        bucket: z.enum(['hour', 'day', 'week']).default('hour'),
        limit: zLimit,
        cursor: zCursor,
        order: zOrder,
        fromTime: zTimeParam.optional(),
        toTime: zTimeParam.optional(),
      }),
      response: { 200: zFeedPage(zHistoryPoint), 400: zError },
    },
  }, async request => {
    const parsed = requireParsedAddress(request.params.address)
    const { asset, bucket, limit, order, fromTime, toTime } = request.query
    const cursorTime = requireCursor(request.query.cursor, ['t'])?.t ?? null
    const head = await liveHeadTag(opts.client)
    const key = `data:accounts:balhist:${parsed.accountId}:${asset}:${bucket}:${order}:${fromTime ?? ''}:${toTime ?? ''}:${cursorTime ?? ''}:${limit}:${head}`
    const { items, hasMore } = await cached(key, 60_000, () => balanceHistory(opts.client, parsed, { bucket, assetId: asset, limit, order, cursorTime, fromTime, toTime }))
    return feedPage(items, hasMore, last => ({ t: Math.floor(Date.parse(last.intervalStart) / 1000) }))
  })

  app.get('/v1/accounts/:address/events', {
    schema: {
      tags: ['accounts'],
      summary: 'Raw event references naming the account',
      description: [
        '**Unclassified raw references**: every indexed event whose arguments name this account, exactly as emitted. One economic action commonly appears as SEVERAL events (a swap emits per-hop fills, transfers, fee events), so this feed over-counts "actions" by design — it exists for completeness and custom classification. For classified domain views use the domain feeds (/transfers, /trades, /liquidity, …).',
        'Filters: `name=` (exact Pallet.Event), `asset=`. ' + UNSEEN_IS_EMPTY,
      ].join('\n\n'),
      params: zAccountParams,
      querystring: zWindowedFeedQuery.extend({
        name: z.string().max(80).optional(),
        asset: zAssetId.optional(),
      }),
      response: { 200: zFeedPage(zAccountEvent), 400: zError },
    },
  }, async request => {
    const parsed = requireParsedAddress(request.params.address)
    const { limit, order, name, asset, fromBlock, toBlock, fromTime, toTime } = request.query
    const cursor = requirePositionCursor(request.query.cursor)
    const head = await liveHeadTag(opts.client)
    const key = `data:accounts:events:${parsed.accountId}:${order}:${name ?? ''}:${asset ?? ''}:${windowKey(request.query)}:${cursor?.b ?? ''}:${cursor?.i ?? ''}:${limit}:${head}`
    const { items, hasMore } = await cached(key, 5_000, () => accountEvents(opts.client, parsed, { limit, order, cursor, name, assetId: asset, fromBlock, toBlock, fromTime, toTime }))
    return feedPage(items, hasMore, last => ({ b: last.blockHeight, i: last.eventIndex }))
  })

  app.get('/v1/accounts/:address/extrinsics', {
    schema: {
      tags: ['accounts'],
      summary: 'Extrinsics signed by the account',
      description: 'The account-first projection indexes the signatory AND the effective signer, so an EVM account\'s transactions appear under both identities. Same row shape as /v1/extrinsics. ' + UNSEEN_IS_EMPTY,
      params: zAccountParams,
      querystring: zWindowedFeedQuery.extend({
        success: z.enum(['true', 'false']).optional(),
        call: z.string().max(80).optional().describe('Filter by `Pallet.call` — key-pruned here, no window needed.'),
      }),
      response: { 200: zFeedPage(zExtrinsicItem), 400: zError },
    },
  }, async request => {
    const parsed = requireParsedAddress(request.params.address)
    const { limit, order, success, call, fromBlock, toBlock, fromTime, toTime } = request.query
    const cursor = requirePositionCursor(request.query.cursor)
    const head = await liveHeadTag(opts.client)
    const key = `data:accounts:extrinsics:${parsed.accountId}:${order}:${success ?? ''}:${call ?? ''}:${windowKey(request.query)}:${cursor?.b ?? ''}:${cursor?.i ?? ''}:${limit}:${head}`
    const { items, hasMore } = await cached(key, 5_000, () => extrinsicsFeed(opts.client, {
      limit, order, cursor, signer: parsed,
      success: success == null ? undefined : success === 'true',
      call: call || undefined,
      fromBlock, toBlock, fromTime, toTime,
    }))
    return feedPage(items, hasMore, last => ({ b: last.blockHeight, i: last.extrinsicIndex }))
  })

  app.get('/v1/accounts/:address/transfers', {
    schema: {
      tags: ['accounts'],
      summary: 'Token transfers touching the account',
      description: [
        'Balances/Tokens/Currencies transfer events where the account is sender or receiver, account-first at any depth. `direction=in|out` filters on the account\'s side; a self-transfer reports `self` and matches either filter. `valueUsd` is event-time (a later price change never rewrites it).',
        UNSEEN_IS_EMPTY,
      ].join('\n\n'),
      params: zAccountParams,
      querystring: zWindowedFeedQuery.extend({
        direction: z.enum(['in', 'out']).optional(),
        asset: zAssetId.optional(),
      }),
      response: { 200: zFeedPage(zTransfer), 400: zError },
    },
  }, async request => {
    const parsed = requireParsedAddress(request.params.address)
    const { limit, order, direction, asset, fromBlock, toBlock, fromTime, toTime } = request.query
    const cursor = requirePositionCursor(request.query.cursor)
    const head = await liveHeadTag(opts.client)
    const key = `data:accounts:transfers:${parsed.accountId}:${order}:${direction ?? ''}:${asset ?? ''}:${windowKey(request.query)}:${cursor?.b ?? ''}:${cursor?.i ?? ''}:${limit}:${head}`
    const { items, hasMore } = await cached(key, 5_000, () => accountTransfers(opts.client, parsed, { limit, order, cursor, direction, assetId: asset, fromBlock, toBlock, fromTime, toTime }))
    return feedPage(items, hasMore, last => ({ b: last.blockHeight, i: last.eventIndex }))
  })
}
