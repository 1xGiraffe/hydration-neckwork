import type { FastifyPluginAsync } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import type { ClickHouseClient } from '../../db/client.ts'
import { MAX_UINT32, badRequest, csv, notFound, zHexAddress, zIsoTimestamp, zPage, zQueryInt } from '../schemas/common.ts'
import { explorerGet, upstreamPath } from '../services/explorerUpstream.ts'
import {
  CONVICTION_NAMES, REFERENDUM_STATUSES, RUNNING_STATUSES, STATUS_DESCRIPTION,
  parseAccountVotes, parseReferendumStates, publicAccountVote, publicReferendum, type PublicReferendum,
} from '../services/governance.ts'

// OpenGov referenda and an account's votes, read from the explorer api over the
// internal network (services/explorerUpstream.ts). The on-chain tally and track
// parameters a client may also read from a node; these routes carry what a node does
// not: titles, when each state began, and an account's votes on referenda that are over.

const MAX_IDS = 100
// The whole OpenGov state list (~500 rows) is one upstream read, held briefly and
// shared by every filter and page here.
const STATES_TTL_MS = 5_000
// Past its fresh window the list is served while one background read replaces it, so a
// reader never waits on the explorer once the list exists; this bounds how long a
// failing upstream can leave it unrefreshed.
const STATES_STALE_MS = 60_000
const REFERENDA_MAX_AGE_S = 6
const VOTES_TTL_MS = 10_000
const VOTES_MAX_AGE_S = 10
export const MAX_VOTES_LIMIT = 1_000

const zTally = z.object({
  ayes: z.string().describe('Conviction-weighted aye votes, raw HDX units.'),
  nays: z.string().describe('Conviction-weighted nay votes, raw HDX units.'),
  support: z.string().nullable().describe('Aye plus abstain capital (before conviction), raw HDX units; null when the event that carried the tally did not state it.'),
  source: z.enum(['final', 'live', 'snapshot']).describe('`final`: the tally the concluding event published. `live`: the pallet\'s current tally of a running referendum (preparing ones included). `snapshot`: the decision-start tally, published when the live one could not be read.'),
})

const ENACTMENTS = ['ok', 'failed', 'unavailable'] as const
// Nullable enums list null among their values, so a generated client's enum admits it.
const zStatus = z.enum(REFERENDUM_STATUSES).nullable().meta({ enum: [...REFERENDUM_STATUSES, null] })

const zReferendum = z.object({
  index: z.number().int(),
  trackId: z.number().int().nullable(),
  trackName: z.string().nullable().describe('The track\'s runtime name (`root`, `whitelisted_caller`, …).'),
  title: z.string().nullable().describe('The referendum\'s title as its description post states it, one line; null when there is none.'),
  status: zStatus,
  statusBlockHeight: z.number().int().nullable().describe('The block the referendum entered `status` (see the status table).'),
  statusTimestamp: zIsoTimestamp.nullable(),
  submittedBlockHeight: z.number().int().nullable(),
  submittedTimestamp: zIsoTimestamp.nullable(),
  concludedBlockHeight: z.number().int().nullable().describe('The concluding event\'s block (confirmed, rejected, cancelled, killed, timed out); null while running.'),
  concludedTimestamp: zIsoTimestamp.nullable(),
  enactment: z.enum(ENACTMENTS).nullable().meta({ enum: [...ENACTMENTS, null] }).describe('An approved referendum\'s enactment: dispatched and succeeded, dispatched and failed, or the call was unavailable to the scheduler. Null otherwise.'),
  tally: zTally.nullable(),
  explorerPath: z.string().describe('The referendum\'s page on the explorer site, as a path relative to the site\'s origin (it starts with `/`): `/referendum/opengov/<index>`. Prefix the explorer origin to link it.'),
})

const zVote = z.object({
  referendumIndex: z.number().int(),
  account: zHexAddress.describe('The account that cast the vote: the requested account, or one of its EVM forms (the runtime\'s truncated AccountId32, a bound H160\'s account).'),
  kind: z.enum(['standard', 'split', 'splitAbstain']),
  aye: z.boolean().nullable().describe('Standard votes: the side. Null for split votes.'),
  conviction: z.number().int().min(0).max(6).describe('0 (none, 0.1x votes, no lock) to 6 (6x votes). Split votes carry no conviction: 0.'),
  convictionName: z.enum(CONVICTION_NAMES),
  balance: z.string().describe('The capital the vote holds, raw HDX units: the standard balance, or the sum of a split vote\'s legs.'),
  ayeBalance: z.string(),
  nayBalance: z.string(),
  abstainBalance: z.string(),
  votedBlockHeight: z.number().int().describe('The block of the vote that stood (the account\'s last vote on the referendum).'),
  votedExtrinsicIndex: z.number().int().nullable(),
  votedTimestamp: zIsoTimestamp,
  referendum: z.object({
    trackId: z.number().int().nullable(),
    title: z.string().nullable(),
    status: zStatus,
    statusBlockHeight: z.number().int().nullable().describe('The block the referendum entered `status`.'),
    statusTimestamp: zIsoTimestamp.nullable(),
    concludedBlockHeight: z.number().int().nullable().describe('The referendum\'s end: its concluding event\'s block (null while running). A conviction lock is measured from here.'),
    concludedTimestamp: zIsoTimestamp.nullable(),
    explorerPath: z.string().describe('The referendum\'s explorer page, relative to the explorer site\'s origin: `/referendum/opengov/<index>`.'),
  }).describe('The referendum\'s current state, as GET /v1/governance/referenda/{index} states it.'),
})

const LIST_DESCRIPTION = [
  'Every OpenGov referendum, newest (highest index) first, with its title, track, current state and tally. `totalCount` is exact.',
  'Filters: `status=ongoing` (preparing, deciding, confirming), `finished` (every other state) or `all` (default); `ids`, a comma-separated list of up to 100 indexes, answers exactly those that exist (an index that does not is absent, not an error) — one call for a set of titles.',
  STATUS_DESCRIPTION,
  'FRESHNESS: the list is rebuilt from the indexed lifecycle every few seconds; a running referendum\'s tally is the pallet\'s live tally read at that cadence.',
].join('\n\n')

const VOTES_DESCRIPTION = [
  'The account\'s OpenGov votes as they STOOD, one row per referendum (per voting account), newest referendum first: for a concluded referendum the vote at its conclusion — what counted, and what a conviction lock is measured from — and for a running one the vote standing now. A vote changed during the referendum is its last version.',
  'REMOVED VOTES: a vote removed while the referendum was still running is not listed (it neither counted nor locks). A vote removed after the referendum ended is listed: it counted, and removing it was the voter unlocking.',
  'DELEGATIONS: only votes the account cast itself are listed. Voting power it delegated to another account is that account\'s vote, and a delegation\'s lock is its own (released a conviction period after undelegating), so it is not attributed to any referendum here.',
  'Votes cast directly, in a batch, through a proxy or multisig, or as a gasless permit are all included. An H160 (20-byte) address is read as the account it belongs to (its bound account, or its truncated AccountId32), together with that account\'s other EVM form.',
  'Each row carries the referendum\'s current `status`, `statusBlockHeight` (when it entered that state; see GET /v1/governance/referenda for the vocabulary) and `concludedBlockHeight` (its end).',
  'LOCKS: a conviction vote on a concluded referendum stays locked for the conviction\'s lock period counted from the referendum\'s END — `concludedBlockHeight`, not the later enactment block an `executed` referendum\'s `statusBlockHeight` names — and only when the vote was on the winning side (aye on an approved or executed referendum, nay on a rejected one). A losing vote, a cancelled, killed or timed-out referendum\'s votes, and a conviction-0 vote lock nothing past the end; a running referendum\'s vote is locked while it runs.',
].join('\n\n')

function parseIds(raw: string | undefined): number[] | null {
  if (raw == null) return null
  const parts = csv(raw)
  // `ids=` or `ids=,,` names no referendum; answering every one instead would be a
  // different question from the one asked.
  if (!parts.length) throw badRequest('ids names no referendum; omit it to list all')
  if (parts.length > MAX_IDS) throw badRequest(`ids accepts at most ${MAX_IDS} indexes, got ${parts.length}`)
  const ids = parts.map(part => (/^\d{1,10}$/.test(part) ? Number(part) : NaN))
  if (ids.some(id => !Number.isInteger(id) || id > MAX_UINT32)) throw badRequest('ids must be referendum indexes, e.g. ids=470,471')
  return [...new Set(ids)]
}

export const governanceRoutes: FastifyPluginAsync<{ client: ClickHouseClient }> = async fastify => {
  const app = fastify.withTypeProvider<ZodTypeProvider>()

  const referenda = async (): Promise<PublicReferendum[]> =>
    ((await explorerGet('/explorer/governance/referendum-states', STATES_TTL_MS, parseReferendumStates, { staleMs: STATES_STALE_MS })) ?? []).map(publicReferendum)

  app.get('/v1/governance/referenda', {
    schema: {
      tags: ['governance'],
      summary: 'OpenGov referenda, newest first',
      description: LIST_DESCRIPTION,
      querystring: z.object({
        status: z.enum(['ongoing', 'finished', 'all']).default('all'),
        ids: z.string().optional().describe(`Comma-separated referendum indexes, at most ${MAX_IDS}.`),
        limit: zQueryInt(1, 500).default(50),
        offset: zQueryInt(0, 1_000_000).default(0),
      }),
      response: { 200: zPage(zReferendum) },
    },
  }, async (request, reply) => {
    const { status, limit, offset } = request.query
    const ids = parseIds(request.query.ids)
    const wanted = ids ? new Set(ids) : null
    const rows = (await referenda()).filter(row => (!wanted || wanted.has(row.index))
      && (status === 'all'
        || (status === 'ongoing' ? row.status != null && RUNNING_STATUSES.has(row.status) : !(row.status != null && RUNNING_STATUSES.has(row.status)))))
    reply.header('cache-control', `public, max-age=${REFERENDA_MAX_AGE_S}`)
    return { items: rows.slice(offset, offset + limit), totalCount: rows.length }
  })

  app.get('/v1/governance/referenda/:index', {
    schema: {
      tags: ['governance'],
      summary: 'One OpenGov referendum',
      description: ['The row GET /v1/governance/referenda publishes for this index; 404 when no such referendum exists.', STATUS_DESCRIPTION].join('\n\n'),
      params: z.object({ index: zQueryInt(0, MAX_UINT32) }),
      response: { 200: zReferendum },
    },
  }, async (request, reply) => {
    const row = (await referenda()).find(r => r.index === request.params.index)
    if (!row) throw notFound(`no OpenGov referendum ${request.params.index}`)
    reply.header('cache-control', `public, max-age=${REFERENDA_MAX_AGE_S}`)
    return row
  })

  app.get('/v1/governance/accounts/:account/votes', {
    schema: {
      tags: ['governance'],
      summary: 'An account\'s OpenGov votes, one row per referendum',
      description: VOTES_DESCRIPTION,
      params: z.object({ account: zHexAddress }),
      querystring: z.object({
        limit: zQueryInt(1, MAX_VOTES_LIMIT).default(100)
          .describe(`At most ${MAX_VOTES_LIMIT} — more than there are referenda, so one call returns an account\'s whole history.`),
        offset: zQueryInt(0, 1_000_000).default(0),
      }),
      response: { 200: zPage(zVote) },
    },
  }, async (request, reply) => {
    const { limit, offset } = request.query
    const [body, states] = await Promise.all([
      explorerGet(upstreamPath(`/explorer/address/${request.params.account}/referendum-votes`), VOTES_TTL_MS, parseAccountVotes, { notFoundAsNull: true }),
      referenda(),
    ])
    const byIndex = new Map(states.map(row => [row.index, row]))
    const votes = (body?.votes ?? []).map(vote => publicAccountVote(vote, byIndex.get(vote.referendumIndex)))
    reply.header('cache-control', `public, max-age=${VOTES_MAX_AGE_S}`)
    return { items: votes.slice(offset, offset + limit), totalCount: votes.length }
  })
}
