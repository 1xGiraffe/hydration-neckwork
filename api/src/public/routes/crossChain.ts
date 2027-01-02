import type { FastifyPluginAsync } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import type { ClickHouseClient } from '../../db/client.ts'
import { zAssetId, zHexAddress, zIsoTimestamp, zQueryInt } from '../schemas/common.ts'
import { explorerGet, upstreamPath } from '../services/explorerUpstream.ts'
import { TRANSFER_BRIDGES, TRANSFER_STATUSES, parseTransferRows, withUnderWay, type CrossChainTransfer } from '../services/crossChainTransfers.ts'

// GET /v1/accounts/{account}/cross-chain-transfers — an account's transfers between
// Hydration and other chains, read from the explorer api over the internal network
// (services/explorerUpstream.ts) and mapped into the row below.

export const TRANSFERS_MAX_LIMIT = 100
// Any depth costs the explorer the same read; the bound is a sane end to a pager.
export const TRANSFERS_MAX_OFFSET = 100_000
const PAGE_TTL_MS = 3_000
// Every transfer on its way to one account at a time; the explorer's own limit caps it.
const UNDER_WAY_LIMIT = 100

const zEnd = (timestamp: string) => z.object({
  chain: z.string().nullable().describe('The chain\'s display name.'),
  chainId: z.string().nullable().describe('`<ecosystem>:<chain id>`, e.g. `polkadot:1000`, `ethereum:8453`, `solana:101`, `near:397`, `sui:0x35834a8a`, `zcash:mainnet`, `bitcoin:mainnet`; null for a chain without a known id.'),
  address: z.string().nullable().describe('A 20- or 32-byte lowercase hex key on Hydration, on a Polkadot or Kusama chain and on an EVM chain; elsewhere the address as its own chain writes it. Null when no reader could name it.'),
  txUrl: z.string().nullable().describe('The transaction on that chain\'s own block explorer.'),
  timestamp: zIsoTimestamp.nullable().describe(timestamp),
})

const zTransfer = z.object({
  id: z.string().describe('Unique within one account\'s list. Made of the transfer\'s place in a block, so one on its way here, which has none yet, gets its lasting id when it arrives; `messageId` is the same before and after.'),
  messageId: z.string().nullable().describe('What every chain on the way knows the transfer by: an XCM topic (`0x…`) or a Wormhole message id (`<chain>/<emitter>/<sequence>`, the id Wormholescan takes). One message can carry several assets, each a row of its own.'),
  direction: z.enum(['in', 'out']).describe('Seen from Hydration.'),
  status: z.enum(TRANSFER_STATUSES),
  bridge: z.enum(TRANSFER_BRIDGES).nullable().describe('Null when it crossed by XCM alone.'),
  blockHeight: z.number().int().nullable().describe('Where it is on Hydration; null while it is still on its way here.'),
  eventIndex: z.number().int().nullable(),
  extrinsicIndex: z.number().int().nullable(),
  asset: zAssetId.nullable().describe('What was transferred.'),
  amount: z.string().nullable().describe('Raw on-chain integer units of `asset`, in its decimals on Hydration.'),
  valueUsd: z.string().nullable().describe('At the time of the transfer; at the current price while it is still on its way here.'),
  origin: zEnd('When it was sent; null where no reader saw the send.'),
  destination: zEnd('When it arrived; null while it has not, or where no reader saw it.'),
  via: zEnd('When it arrived there.').nullable().describe('Set when a contract passes the transfer on to its destination: the chain it is delivered to first (a Zcash withdrawal goes through NEAR). `status` then follows it as far as `via`; the last leg is not followed.'),
  wormhole: z.object({
    signatures: z.number().int(),
    signaturesRequired: z.number().int(),
    redeemable: z.boolean().describe('True while `status` is `signed`: anyone can redeem `messageId` on the chain it goes to. Said for 14 days from the send, and never for a chain whose arrivals are not seen here (Sui).'),
  }).nullable().describe('Transfers over Wormhole only, where a reader followed the message.'),
  explorerPath: z.string().nullable().describe('The transfer\'s explorer page, as a path relative to the explorer site\'s origin.'),
})

const DESCRIPTION = [
  'An account\'s transfers between Hydration and other chains, newest first: XCM, Snowbridge and Wormhole (its token transfers, Basejump and the Zcash route through NEAR), sent and received, including those still on their way.',
  'STATUS: `sent` — seen on the chain it left; `signing` — some Wormhole guardians signed; `signed` — enough did, it can be redeemed; `forwarded` — a chain in between passed it on; `delivered`; `failed` — a chain it reached reported failure, or its assets are held in Hydration\'s asset trap; `unconfirmed` — no arrival was seen and none is expected to be: its time has passed, or nobody reads the chain it went to (older transfers out of Hydration mostly); `dropped` — the block it was sent in was abandoned.',
  'ON THEIR WAY: a transfer out of Hydration is a row from the block it was sent in, and its `status` moves. One on its way here has no block yet (`blockHeight` null); the first page (`offset=0`) carries all of those on top of its `limit` rows, placed by the time they were sent. Poll the first page for progress; it is held for about 3 s.',
  'NOT LISTED: cross-chain swaps, which sell on Hydration and pay out elsewhere; they are trades (`/v1/activity/trades`).',
  'PAGING: `limit` and `offset`, until `hasMore` is false. A transfer that arrives between two reads moves the rows after it down by one. There is no total.',
].join('\n\n')

export const crossChainRoutes: FastifyPluginAsync<{ client: ClickHouseClient }> = async fastify => {
  const app = fastify.withTypeProvider<ZodTypeProvider>()

  app.get('/v1/accounts/:account/cross-chain-transfers', {
    schema: {
      tags: ['accounts'],
      summary: 'Cross-chain transfers, in progress and settled',
      description: DESCRIPTION,
      params: z.object({ account: zHexAddress }),
      querystring: z.object({
        limit: zQueryInt(1, TRANSFERS_MAX_LIMIT).default(20),
        offset: zQueryInt(0, TRANSFERS_MAX_OFFSET).default(0),
      }),
      response: { 200: z.object({ items: z.array(zTransfer), limit: z.number().int(), offset: z.number().int(), hasMore: z.boolean() }) },
    },
  }, async request => {
    const { account } = request.params
    const { limit, offset } = request.query
    const read = (path: string) => explorerGet<(CrossChainTransfer | null)[]>(path, PAGE_TTL_MS, parseTransferRows)
    const [rows, underWay] = await Promise.all([
      read(upstreamPath(`/explorer/address/${account}/activity`, { type: 'xcm', action: 'xcm', limit: limit + 1, offset })),
      offset === 0 ? read(upstreamPath('/explorer/journeys/under-way', { address: account, limit: UNDER_WAY_LIMIT })) : [],
    ])
    const known = (list: (CrossChainTransfer | null)[] | null): CrossChainTransfer[] => (list ?? []).flatMap(t => t ?? [])
    return { items: withUnderWay(known((rows ?? []).slice(0, limit)), known(underWay)), limit, offset, hasMore: (rows ?? []).length > limit }
  })
}
