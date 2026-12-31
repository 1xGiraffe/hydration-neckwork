import Fastify from 'fastify'
import cors from '@fastify/cors'
import compress from '@fastify/compress'
import { config } from './config.ts'
import { createClickHouseClient, createLongOpClickHouseClient } from './db/client.ts'
import { limiterFromEnv, PUBLIC_API_USER_AGENT, registerRequestAdmission, registerRouteLogComment } from './db/admission.ts'
import { startLoopDelayMonitor } from './services/loopDelayMonitor.ts'
import {
  drainAccountSwapActivityQueue,
  startAccountSwapActivityQueueDrain,
  stopAccountSwapActivityQueueDrain,
} from './db/accountSwapQueue.ts'
import { loadAssets, stopAssetsRefresh } from './services/assetsService.ts'
import { candlesRoutes } from './routes/candles.ts'
import { assetsRoutes } from './routes/assets.ts'
import { marketStatsRoutes } from './routes/market-stats.ts'
import { indexerRoutes } from './routes/indexer.ts'
import { explorerRoutes } from './routes/explorer.ts'
import { contractsRoutes } from './routes/contracts.ts'
import { poolsRoutes } from './routes/pools.ts'
import { volumeRoutes } from './routes/volume.ts'
import { oracleRoutes } from './routes/oracles.ts'
import { liveRoutes } from './routes/live.ts'
import { initLiveHeadService } from './services/liveHeadService.ts'
import { initPendingHeadService, startPendingHeadService, stopPendingHeadService } from './services/pendingHeadService.ts'
import { tagRoutes } from './routes/tags.ts'
import { userRoutes } from './routes/user.ts'
import { apiTokenRoutes } from './routes/apiTokens.ts'
import { initUserApiTokenService, revokeApiTokensOfSession } from './services/userApiTokenService.ts'
import { listsRoutes } from './routes/lists.ts'
import { seoRoutes } from './routes/seo.ts'
import { sitemapRoutes } from './routes/sitemap.ts'
import { seoPreisRoutes } from './routes/seoPreis.ts'
import { verificationRoutes, collapseDuplicateSlashes } from './routes/verification.ts'
import { governanceRoutes } from './routes/governance.ts'
import { feedRoutes } from './routes/feeds.ts'
import { forumRoutes } from './routes/forum.ts'
import { stripCorsFromPrivate } from './routes/corsPolicy.ts'
import { registerHtmlCsp } from './routes/htmlCsp.ts'
import { registerErrorPolicy } from './routes/errorPolicy.ts'
import { requestLogSerializers } from './routes/logRedaction.ts'
import { initConvictionState, refreshConvictionSnapshot, startConvictionSnapshotRefresh } from './services/convictionState.ts'
import { initGovernanceRead } from './services/governanceRead.ts'
import { initGovernanceDeposits } from './services/governanceDeposits.ts'
import { initGovernanceTreasury } from './services/governanceTreasury.ts'
import { initGovernanceStats } from './services/governanceStats.ts'
import { initForumStore, refreshForumStore, startForumStoreRefresh } from './services/forumStore.ts'
import { initForumRead } from './services/forumRead.ts'
import { initForumWrite, startImportProbeFlagging } from './services/forumWrite.ts'
import { initForumMedia, startForumMediaHousekeeping } from './services/forumMedia.ts'
import { loadExplorerAssets, stopExplorerAssetsRefresh } from './services/explorerAssets.ts'
import { loadRuntimeErrorNames, stopRuntimeErrorNamesRefresh } from './services/runtimeErrorNames.ts'
import { runFirstReads } from './services/firstReads.ts'
import {
  ACTIVITY_FIRST_READS,
  initExplorerService,
  loadAccountSuffixIndex,
  startAccountSuffixRefresh,
  loadEvmBindings,
  startEvmBindingsRefresh,
  refreshOmnipoolAccountClaims,
  startOmnipoolAccountClaimsRefresh,
  omnipoolAccountClaimsSnapshotReady,
  setOmnipoolAccountClaimsReady,
  refreshMoneyMarketAccountValues,
  startMoneyMarketAccountValuesRefresh,
  moneyMarketAccountValueSnapshotReady,
  setMoneyMarketAccountValuesReady,
  startAccountsPrewarm,
  startContractMetricsRefresh,
  startActivityLeaderboardRefresh,
  startFoldActivitySweep,
  startTagCountsPrewarm,
  stopExplorerBackgroundTasks,
} from './services/explorerService.ts'
import { initTagService, loadTags, seedDefaultTags, syncMoneyMarketTag, startMoneyMarketTagRefresh, syncStructuralTags, startStructuralTagRefresh, reconcileTagPresentation, retireUnknownTagMemberships, retireDroppedDefaultMembers } from './services/tagService.ts'
import { initContractRegistryService, loadContractRegistry, startContractRegistryRefresh, stopContractRegistryRefresh } from './services/contractRegistryService.ts'
import { initContractVerificationService, loadVerifiedContracts, startVerifiedContractsRefresh, stopVerifiedContractsRefresh } from './services/contractVerificationService.ts'
import { initIdentityService, loadIdentities, startIdentityRefresh, stopIdentityRefresh } from './services/identityService.ts'
import { initGovernanceService } from './services/governanceService.ts'
import { initAccountReferendumVotes } from './services/accountReferendumVotes.ts'
import { initProxyMultisigService } from './services/proxyMultisigService.ts'
import { initHdxService } from './services/hdxService.ts'
import { initRevenueService } from './services/revenueService.ts'
import { startUserRevenuePublicationCheck } from './services/userRevenueRead.ts'
import { initHollarService } from './services/hollarService.ts'
import { initPositionYield } from './services/positionYield.ts'
import { initExternalTokenApy } from './services/externalTokenApy.ts'
import { initMmRewardsProgram } from './services/mmRewardsProgram.ts'
import { initIceService } from './services/iceService.ts'
import { initJuicerService } from './services/juicerService.ts'
import { initBilService } from './services/bilService.ts'
import { initBondService } from './services/bondService.ts'
import { initOrderHistory } from './services/orderHistory.ts'
import { initLpRewardClaims } from './services/lpRewardClaims.ts'
import { initPositionsPresence } from './services/positionsPresence.ts'
import { initPoolService } from './services/poolService.ts'
import { initVolumeHistory } from './services/volumeHistory.ts'
import { initOracleService } from './services/oracleService.ts'
import { initOracleWatch } from './services/oracleWatch.ts'
import { initSecurityService } from './services/securityService.ts'
import { initWithdrawLimitBreakdown } from './services/withdrawLimitBreakdown.ts'
import { initErc20WalletService } from './services/erc20WalletService.ts'
import { initMmOraclePrices } from './services/mmOraclePrices.ts'
import { initJuicerState, refreshJuicerState } from './services/juicerState.ts'
import { initBilState, refreshBilState } from './services/bilState.ts'
import { initBondState } from './services/bondState.ts'
import { initLmRewardService } from './services/lmRewardService.ts'
import { initMmIncentiveService } from './services/mmIncentiveService.ts'
import { initWormholeNttService } from './services/wormholeNttService.ts'
import { initXcswapSettlements } from './services/xcswapSettlements.ts'
import { startBackgroundRefresh, stopBackgroundRefresh } from './services/backgroundRefresh.ts'
import { getHdxDashboard, hdxDashboardWarmup, refreshHdxSnapshot } from './services/hdxService.ts'
import { getHollarDashboard, hollarDashboardWarmup } from './services/hollarService.ts'
import { getIceDashboard, iceDashboardWarmup } from './services/iceService.ts'
import { startDashboardWarmup } from './services/dashboardWarmup.ts'
import { startActivityWindowWarmup } from './services/activityWindowWarmup.ts'
import { getRevenueDashboard, getStakerDistributions } from './services/revenueService.ts'
import { initAccountAffinityService } from './services/accountAffinityService.ts'
import { ensureSnakewatchEmojiSourceLoaded } from './services/omniwatchIdentity.ts'
import { initXcmJourneyService } from './services/xcmJourneyService.ts'
import { initCrosschainJourneys } from './services/crosschainJourneys.ts'
import { startCrosschainFlights } from './services/crosschainFlights.ts'
import { initUserAuthService, loadUserSessions, ensureSessionDeviceColumns, onSessionRevoked } from './services/userAuthService.ts'
import { initUserProfileService, loadUserProfiles } from './services/userProfileService.ts'
import { initUserListService, loadUserLists, reloadUserLists, ensureTagMemberPositionColumn } from './services/userListService.ts'
import { notificationRoutes } from './routes/notifications.ts'
import { initNotifications, loadNotifications, removeChannelsOfSession } from './notifications/notificationStore.ts'
import { startTelegramBot, stopTelegramBot, dropTelegramLinksOfSession } from './notifications/telegramBot.ts'
import { initEvaluator, startNotificationEvaluator, stopNotificationEvaluator } from './notifications/evaluator.ts'
import { telegramConfigured } from './notifications/delivery.ts'
import { exitOnSignals } from './shutdown.ts'

// Trust X-Forwarded-For/X-Real-IP only from loopback/link-local/private-range
// hops — exactly the explorer-ui nginx container on the compose network (see
// explorer-ui/nginx.conf's `/api/user/` location, which sets both headers).
// Without this, every request's req.ip collapses to nginx's own container
// address, so @fastify/rate-limit (api/src/routes/user.ts) keys ALL browsers
// combined into one bucket — the whole site would share a single 10-logins/min
// budget instead of each visitor getting their own. Tradeoff: a client that is
// already inside that private network (not behind nginx) could spoof XFF to
// rotate its own rate-limit bucket — acceptable, since the limiter is only an
// abuse brake and auth itself is signature-based, not IP-based. Never widen
// this to bare `true`, which would trust XFF from any hop, including a public
// client spoofing it directly.
const fastify = Fastify({
  // The request line's URL drops wallet lists and one-time link codes (routes/logRedaction.ts).
  logger: { serializers: requestLogSerializers },
  trustProxy: ['loopback', 'linklocal', 'uniquelocal'],
  // Verification clients can produce a doubled leading slash (`//v2/...`)
  // purely from how they join their configured base URL; collapse it before
  // routing so those requests reach the same handlers. See routes/verification.ts.
  rewriteUrl: req => collapseDuplicateSlashes(req.url ?? '/'),
})

const client = createClickHouseClient()

// An unexpected 5xx is answered generically, its detail kept in the log
// (routes/errorPolicy.ts). Set before any route is registered: a route keeps the
// error handler its context had when it was added.
registerErrorPolicy(fastify)

// The reads a request starts share 7 of the pool's 10 sockets, so background
// refreshers and the live head always keep some (db/admission.ts).
// Each read names its route in system.query_log (db/admission.ts).
registerRouteLogComment(fastify, 'api')
const requestLane = limiterFromEnv('API_REQUEST_QUERY', { max: 7, waitMs: 10_000, queue: 400 })
// The public API's explorer reads (explorerUpstream.ts, which names itself by this
// user agent) run on their own few slots, beside the readers' seven.
const upstreamLane = limiterFromEnv('API_UPSTREAM_QUERY', { max: 3, waitMs: 10_000, queue: 400 })
registerRequestAdmission(fastify, requestLane, { userAgent: PUBLIC_API_USER_AGENT, lane: upstreamLane })
startLoopDelayMonitor(requestLane, upstreamLane)

// CORS: anonymous reads for every origin (a fixed '*', so no Vary: Origin), the
// private /user/ surface for none (routes/corsPolicy.ts).
stripCorsFromPrivate(fastify)
await fastify.register(cors, { origin: '*' })
// JSON payloads (history series, activities, holders) shrink ~10× under gzip —
// directly cuts transfer time for every concurrent client.
await fastify.register(compress, { global: true, encodings: ['br', 'gzip', 'deflate'] })

// Public, short-lived HTTP caching aligned with each endpoint's internal
// single-flight TTL, so browsers (and any fronting proxy/CDN) can reuse
// responses instead of re-hitting the API. FIRST match wins, so a narrower
// pattern must be listed above every wider one that would also match it.
const CACHE_CONTROL: [RegExp, number][] = [
  [/^\/assets$/, 300],
  // The Live surfaces poll on the chain's ~2s block cadence and their server
  // caches are invalidated per ingested block (head-keyed keys), so a 5s
  // browser cache would be the freshness bottleneck. 2s only matters for rapid
  // tab switches — consecutive polls at that cadence never hit it either way.
  [/^\/explorer\/(stats|blocks|extrinsics|events|activity)$/, 2],
  [/^\/candles/, 5],
  [/^\/explorer\/hdx/, 300],
  // Revenue dashboard is SWR-cached 60s server-side; the flow tail is a live
  // feed whose URL carries the head tag, so 2s only bounds rapid tab switches.
  [/^\/explorer\/revenue\/flow$/, 2],
  [/^\/explorer\/revenue$/, 60],
  [/^\/explorer\/hollar/, 300],
  [/^\/explorer\/ice/, 300],
  [/^\/explorer\/address\/[^/]+\/close-accounts/, 900],
  [/^\/explorer\/address\/[^/]+\/history/, 120],
  // An account's badges are keyed server-side by its own activity height, so a
  // long edge cache would be the only thing keeping a fresh extrinsic at 0. A
  // tag's come from a snapshot the prewarmer refreshes every ten minutes.
  [/^\/explorer\/address\/[^/]+\/counts/, 15],
  [/^\/explorer\/tag\/[^/]+\/counts/, 600],
  [/^\/explorer\/(daily|accounts-daily)/, 300],
  [/^\/explorer\/list/, 30],                          // /lists directory + /list/:id detail
  // /lists (owned) + /tagged-in (member) — both summarize a public list's
  // live subscriber/membership counts, so they share the same 30s freshness
  // window as the directory/detail routes above (subscriberCount changes
  // right under them too) rather than falling through to the generic 8s
  // address bucket below.
  [/^\/explorer\/address\/[^/]+\/(lists|tagged-in)/, 30],
  // An account's detail is valued at the current price generation (see the
  // price-bearing rules below).
  [/^\/explorer\/address\/[^/]+$/, 3],
  [/^\/explorer\/(address|tag)\//, 8],
  [/^\/explorer\/search/, 10],
  // Price-bearing surfaces follow the price generation server-side (the asset
  // directory and an asset's detail and holders, an account's detail, the oracle
  // overview's market prices), and the explorer stamps the generation on their
  // URLs (`pg=`), so a pushed price never waits out a cache. 3s only bounds the
  // un-stamped readers (polling fallback, the hover card) and still collapses a
  // crowd to one upstream request per window at the micro-cache.
  [/^\/explorer\/assets$/, 3],
  // The token-picker projection (`fields=filter`) shares the path and so the 3s;
  // it is a tiny in-memory read.
  // The call/event name catalogue: an hour, matching its in-process TTL. The
  // list changes only when a runtime upgrade adds or removes a name, and every
  // filter box and alert form on the site reads the same copy.
  [/^\/explorer\/filter-names$/, 3600],
  // Volume surfaces read hourly read models that publish about once an hour, and
  // their payloads are cached per published hour server-side.
  [/^\/explorer\/(volume$|asset\/\d+\/volume$|omnipool\/volume$|pool\/[^/]+(\/[^/]+)?\/volume$)/, 120],
  // Oracle surfaces: served from the oracle-state refresher (every 300s) and the
  // in-process ledgers (tail read at most every 15s), cached 30s server-side.
  [/^\/explorer\/oracles$/, 3],
  // The pair chart (an intent's market) is keyed on the price head server-side and
  // refetched on the pushed price generation (`pg=`); 3s bounds the un-stamped reader.
  [/^\/explorer\/pair-chart$/, 3],
  [/^\/explorer\/oracle\//, 30],
  // Pool surfaces: current state refreshes every 30-60s server-side, the heavy
  // history models every 300s — match the shortest internal freshness window.
  [/^\/explorer\/omnipool/, 30],
  [/^\/explorer\/pool\//, 30],
  [/^\/explorer\/asset\/\d+\/liquidity/, 60],
  [/^\/explorer\/(holders\/\d+|asset\/\d+)$/, 3],
  [/^\/explorer\/(holders|asset)\//, 15],
  // Directory ranking is SWR-cached with a 60s freshness window server-side;
  // matching client reuse cuts request volume without adding staleness.
  // (accounts-daily is matched by its earlier rule.)
  [/^\/explorer\/accounts/, 30],
  // Contracts directory: in-memory registry refreshed every 5 minutes.
  [/^\/explorer\/contracts/, 30],
  // Verified-contract artifacts (ABI, sources) change only on re-verification.
  [/^\/explorer\/contract\//, 300],
  // Sourcify already-verified probe; flips at most once per verification.
  [/^\/v2\/contract\//, 60],
  // Track parameters change only with a runtime upgrade; the per-track referendum
  // lists are cached 60s server-side.
  [/^\/explorer\/governance\/tracks/, 60],
  [/^\/explorer\//, 5],
]
registerHtmlCsp(fastify)

fastify.addHook('onSend', async (req, reply) => {
  if (req.method !== 'GET' || reply.statusCode !== 200 || reply.getHeader('cache-control')) return
  const path = req.url.split('?')[0]
  const rule = CACHE_CONTROL.find(([re]) => re.test(path))
  if (rule) reply.header('cache-control', `public, max-age=${rule[1]}`)
})

fastify.get('/health', async () => {
  return { status: 'ok' }
})

let stopDashboardWarmup: (() => void) | null = null
let stopActivityWindowWarmup: (() => void) | null = null
let stopPublicationCheck: (() => void) | null = null

// Drain in-flight requests and close the ClickHouse keep-alive pool when Docker
// replaces the API container. This prevents half-open requests during deploys.
fastify.addHook('onClose', async () => {
  stopPendingHeadService()
  stopAssetsRefresh()
  stopExplorerAssetsRefresh()
  stopRuntimeErrorNamesRefresh()
  stopIdentityRefresh()
  stopBackgroundRefresh()
  stopDashboardWarmup?.()
  stopActivityWindowWarmup?.()
  stopPublicationCheck?.()
  stopContractRegistryRefresh()
  stopVerifiedContractsRefresh()
  stopExplorerBackgroundTasks()
  stopTelegramBot()
  // Awaited: the evaluator's cursors are written on a throttle, and the last
  // ones have to land before the client that writes them closes. The swap-queue
  // drain owns its own client, so it closes that itself.
  await stopAccountSwapActivityQueueDrain()
  await stopNotificationEvaluator()
  await client.close()
})

await fastify.register(assetsRoutes)
await fastify.register(candlesRoutes, { client })
await fastify.register(marketStatsRoutes, { client })
await fastify.register(indexerRoutes, { client })
await fastify.register(explorerRoutes)
await fastify.register(contractsRoutes)
await fastify.register(poolsRoutes)
await fastify.register(volumeRoutes)
await fastify.register(oracleRoutes)
await fastify.register(liveRoutes)
await fastify.register(tagRoutes)
await fastify.register(userRoutes)
await fastify.register(apiTokenRoutes)
await fastify.register(notificationRoutes)
await fastify.register(listsRoutes)
await fastify.register(seoRoutes)
await fastify.register(sitemapRoutes)
await fastify.register(seoPreisRoutes)
await fastify.register(verificationRoutes)
await fastify.register(governanceRoutes)
await fastify.register(feedRoutes)
await fastify.register(forumRoutes)

async function start() {
  try {
    // Request-time on-behalf timestamp formatting (chTimestampString) and multisig
    // date-window bounds (msAnchorWindow), both in explorerService.ts, reproduce
    // ClickHouse's session-timezone semantics only when this server runs UTC.
    // Fail fast rather than silently desynchronizing on-behalf rows from
    // SQL-sourced rows if that configuration ever drifts.
    const tzRes = await client.query({ query: 'SELECT timezone() AS tz', format: 'JSONEachRow' })
    const [{ tz }] = await tzRes.json<{ tz: string }>()
    if (tz !== 'UTC') {
      fastify.log.error(
        `[API] ClickHouse session timezone is '${tz}', not 'UTC'. chTimestampString and msAnchorWindow in explorerService.ts assume UTC and would silently desynchronize on-behalf rows from SQL-sourced rows.`,
      )
      process.exit(1)
    }
    // The schema is created by the schema-bootstrap service before this process
    // starts (Compose depends_on: service_completed_successfully), so no schema
    // work runs here. Drain whatever the account-swap-activity queue accumulated
    // while this process was down, on a long-op client rather than the public
    // request client (20s timeout, 4 GB cap).
    const bootstrapClient = createLongOpClickHouseClient()
    try {
      await drainAccountSwapActivityQueue(bootstrapClient, { maxBatches: 100 })
    } finally {
      await bootstrapClient.close()
    }
    await loadAssets(client)
    initExplorerService(client)
    // The schema is declarative and every read model is correct-by-construction
    // (materialized views + the derivations runner), so services start
    // immediately against whatever raw has been ingested — there are no
    // readiness gates or historical backfills to wait on.
    initTagService(client)
    initIdentityService(client)
    initGovernanceService(client)
    initAccountReferendumVotes(client)
    initGovernanceRead(client)
    initGovernanceDeposits(client)
    initGovernanceTreasury(client)
    initGovernanceStats(client, { prewarm: true })
    initConvictionState(client)
    initForumStore(client)
    initForumRead(client)
    initForumWrite(client)
    initForumMedia(client)
    initProxyMultisigService(client)
    initHdxService(client)
    initRevenueService(client)
    initHollarService(client)
    initPositionYield(client)
    // Token APYs from the Hydration UI's sources, refreshed in the background.
    initExternalTokenApy()
    // The main market's off-chain rewards programme (latest.json), refreshed in the background.
    initMmRewardsProgram()
    initIceService(client)
    initOrderHistory(client)
    initLpRewardClaims(client)
    initPositionsPresence(client)
    initPoolService(client)
    initVolumeHistory(client)
    // Must precede startBackgroundRefresh(): the oracle-state task reads the peg
    // sources and the feed ledger from ClickHouse before it reads the chain.
    initOracleService(client)
    initOracleWatch(client)
    initSecurityService(client)
    initWithdrawLimitBreakdown(client)
    initLiveHeadService(client)
    // The pending-head follower is always-on (feeds merge its rows whether or
    // not any SSE client is connected); it degrades to finalized-only silently
    // if the RPC node is unreachable.
    initPendingHeadService(client)
    startPendingHeadService()
    initErc20WalletService(client)
    // Must precede startBackgroundRefresh(): the mm-oracle-prices task pins its
    // eth_calls to the indexed head it reads from ClickHouse.
    initMmOraclePrices(client)
    // Must precede startBackgroundRefresh(): the juicer-state task reads its holder set
    // from ClickHouse and pins its eth_calls to the indexed head.
    initJuicerState(client)
    // Likewise the bil-state task (the BIL vault's pinned read) and the bond-state task
    // (every bond's indexed state at one block).
    initBilState(client)
    initBondState(client)
    // Must precede startBackgroundRefresh(): the lm-rewards cycle reads deposit
    // owners from ClickHouse and publishes its generation there.
    initLmRewardService(client)
    initMmIncentiveService(client)
    // Must precede startBackgroundRefresh(): its initial pass discovers the NTT
    // asset set from ClickHouse before it reads any chain.
    initWormholeNttService(client)
    initXcswapSettlements(client)
    // Must precede startBackgroundRefresh(): its initial pass runs the
    // contract-code snapshot refresher, which reads and writes ClickHouse.
    initContractRegistryService(client)
    initContractVerificationService(client)
    await initUserAuthService(client)
    initUserProfileService(client)
    initUserApiTokenService(client)
    initUserListService(client)
    initNotifications(client)
    initEvaluator(client)
    onSessionRevoked(removeChannelsOfSession)
    onSessionRevoked(revokeApiTokensOfSession)
    onSessionRevoked(dropTelegramLinksOfSession)
    // Additive columns on an existing deployment (see the guards' own comments
    // in userListService.ts / userAuthService.ts) — must land before
    // loadUserLists()/loadUserSessions() below first SELECT them.
    await ensureTagMemberPositionColumn(client)
    await ensureSessionDeviceColumns(client)
    // The node-full refreshers (lock breakdown, proxy/multisig, ERC-20 wallets)
    // share one coordinated scheduler so they never stack concurrent RPC bursts
    // on the archive node; started after their clients are set.
    //
    // Juicer's and BIL's states are read ahead of its first pass: the api listens only
    // once it holds them, and the calls they make to the node (a few hundred between them)
    // share one paced budget with a pass that spends all of it for tens of seconds.
    // One after another; a read that fails is left to the scheduler, which starts
    // either way.
    const strategyStates = (async () => {
      for (const [name, read] of [['juicer', refreshJuicerState], ['bil', refreshBilState]] as const) {
        await read().catch(err => console.warn(`[${name}] boot state read failed; the scheduler retries`, err instanceof Error ? err.message : err))
      }
    })()
    void strategyStates.then(startBackgroundRefresh)
    initAccountAffinityService(client)
    initXcmJourneyService(client)
    initCrosschainJourneys(client)
    // Tag icons can derive from a member's omniwatch emoji, so the snakewatch
    // source must be loaded before tags are indexed.
    await Promise.all([loadExplorerAssets(client), ensureSnakewatchEmojiSourceLoaded(), loadRuntimeErrorNames(client)])
    // Referendum titles come from SubSquare (the chain has none), so they are held
    // in memory like identities and read on every vote row the explorer renders.
    await Promise.all([loadTags(), loadUserProfiles(), loadIdentities(), loadUserSessions(), loadUserLists(), loadNotifications()])
    // Seed the fixed default tag set on a fresh database (no-op once tags exist),
    // so a clean `docker compose up` reaches the expected state with no manual step.
    // A membership moved between default tags is retired from its old tag first, so the
    // seed (one account, one tag) can file it under the new one in the same start.
    await retireDroppedDefaultMembers().catch(e => console.warn('[tags] member reconcile failed', e))
    await seedDefaultTags()
    // Money-market reserve contracts self-label from the indexed reserve map;
    // the hourly refresh catches newly listed reserves automatically.
    await syncMoneyMarketTag().catch(e => console.warn('[tags] money-market sync failed', e))
    startMoneyMarketTagRefresh()
    // Structural system-account tags (AMM pools, LM pots, sovereigns) derive
    // from indexed data — recreated automatically after a fresh reindex.
    await syncStructuralTags().catch(e => console.warn('[tags] structural sync failed', e))
    startStructuralTagRefresh()
    // Contract registry: merge the code snapshot with the MV projections. There
    // is no contracts tag — the `</>` pill glyph (AccountRef.isContract) marks a
    // contract wherever an account appears, and /contracts is their directory.
    await loadContractRegistry().catch(e => console.warn('[contracts] registry load failed', e))
    startContractRegistryRefresh()
    // Verified-contract map (names, match types, code hashes at verification
    // time): drives the directory chip, AddressDetail.verification and search.
    // Refreshed after every successful verification; the slow timer covers
    // external writers (the ad-hoc Blockscout seed).
    await loadVerifiedContracts().catch(e => console.warn('[contracts] verified map load failed', e))
    startVerifiedContractsRefresh()
    // What each contract holds and does as an account (value, holdings, 1Y,
    // trading, activity) for the /contracts directory — one bounded ClickHouse
    // pass over the whole registry, off the request path.
    startContractMetricsRefresh()
    // Colors are code-canonical; push any code-side color edits onto already-seeded
    // rows (seed/sync never rewrite existing memberships). No-op when already in sync.
    await reconcileTagPresentation().catch(e => console.warn('[tags] presentation reconcile failed', e))
    await retireUnknownTagMemberships().catch(e => console.warn('[tags] retire reconcile failed', e))
    startIdentityRefresh()
    // Governance state and the forum store, read before listen so the governance and
    // forum routes answer from a ready snapshot on the first request after a restart
    // (both are a few-MB read of small tables). Each then reloads whenever its
    // tables' watermark moves.
    await Promise.all([
      refreshConvictionSnapshot().catch(err => console.warn('[conviction-state] boot load failed; governance routes answer without vote state until the refresh succeeds', err)),
      refreshForumStore().catch(err => console.warn('[forum] boot load failed; forum routes answer empty until the refresh succeeds', err)),
    ])
    startConvictionSnapshotRefresh()
    startForumStoreRefresh()
    // Forum uploads: seed the day's global budget, then unpin unreferenced uploads periodically.
    void startForumMediaHousekeeping()
    // Imported items whose images the sync's SSRF guard refused: queued for the moderators.
    startImportProbeFlagging()
    // H160 → bound substrate owner map for display resolution.
    await loadEvmBindings().catch(err => console.warn('[evm] binding load failed; bound EVM signers display unresolved until the refresh succeeds', err))
    startEvmBindingsRefresh()
    // Cross-chain transfers under way: asset names and account refs are loaded by now.
    startCrosschainFlights(client)
    // Account 3-letter-code search index — load in the background (a distinct-account
    // scan), don't block startup; refresh periodically.
    void loadAccountSuffixIndex().catch(err => console.warn('[search] account suffix index load failed; 3-letter-code search stays empty until the refresh succeeds', err))
    startAccountSuffixRefresh()
    startAccountSwapActivityQueueDrain()
    // The strategy dashboards' first builds (Juicer's, BIL's, the bond pages') start here,
    // off the request path: after the asset registry, tags, identities and EVM bindings
    // are loaded (their rows carry descriptors and account refs, so a build before them
    // caches placeholder decimals), and before listen, so the first reader joins a build
    // already under way. Each strategy's state is read once first, so a restart serves
    // its pages within the boot, not a minute or more of "state unavailable": Juicer's
    // and BIL's since before the background pass began, the bonds' (ClickHouse only,
    // inside initBondService) here, where the refs its rows carry can be resolved.
    await Promise.all([strategyStates, initBondService()])
    initJuicerService(client)
    initBilService(client)
    await fastify.listen({ port: config.port, host: config.host })
    console.log(`[API] Server listening on ${config.host}:${config.port}`)
    // Once the port is open, so that they delay neither it nor the health check.
    void runFirstReads(ACTIVITY_FIRST_READS)
    // Telegram channel linking needs the bot's long-poll loop; without a token
    // the notification routes still work and simply report Telegram as
    // unconfigured.
    if (telegramConfigured()) startTelegramBot()
    // Alert evaluation is always-on and independent of the SSE-gated live-head
    // service: a notification has to fire whether or not anybody has the
    // explorer open. Its first tick seeds the cursor at the live head, so
    // starting it never replays what was indexed while the api was down.
    startNotificationEvaluator()
    // Account-directory value snapshots (bare/farmed Omnipool claims and current
    // money-market reserve principal) have no materialized view or derivation
    // job, so the API still computes them: generate once now, then keep fresh on
    // a timer. Each publishes its own readiness after a complete, parity-checked
    // generation lands, so the directory upgrades from aggregate to exact values
    // in place. Fire-and-forget after listen so startup stays fast.
    //
    // On restart a prior snapshot may already satisfy the DB-parity check, so
    // pre-flip readiness up front — otherwise the directory would serve
    // degraded values until the (potentially long) regeneration below finishes,
    // even though an exact snapshot is already sitting in ClickHouse.
    if (await omnipoolAccountClaimsSnapshotReady()) setOmnipoolAccountClaimsReady()
    if (await moneyMarketAccountValueSnapshotReady()) setMoneyMarketAccountValuesReady()
    void refreshOmnipoolAccountClaims().catch(err => console.error('[API] Omnipool account claim refresh failed; directory keeps wallet/MM-only values', err))
    startOmnipoolAccountClaimsRefresh()
    void refreshMoneyMarketAccountValues().catch(err => console.error('[API] money-market account value refresh failed; directory keeps aggregate MM values', err))
    startMoneyMarketAccountValuesRefresh()
    // Prewarm the hottest account/tag reconstruction paths so the first real
    // request does not pay the cold-cache cost.
    startAccountsPrewarm()
    startTagCountsPrewarm()
    // The directory's activity ranking, on its own slow interval: it recounts a few
    // aged-out members per cycle rather than the whole pool per prewarm.
    startActivityLeaderboardRefresh()
    // Activity totals for viewers' own list tags: a single-file background lane, so a
    // page never computes one (see explorerService).
    startFoldActivitySweep()
    // The live activity windows readers opened, rebuilt between their reads so the
    // next reader after a quiet stretch is not the one who waits for the build
    // (activityWindowWarmup.ts). Idle until a window is read.
    stopActivityWindowWarmup = startActivityWindowWarmup()
    // A newly published User Revenue hour is noticed here, not by the request that asks next.
    stopPublicationCheck = startUserRevenuePublicationCheck(client)
    // Dashboard warmup: the /hdx cold build alone runs ~15s of ClickHouse
    // (loadStructure's rotation-link scan reads ~19 GiB). The dashboards serve
    // stale-while-revalidate now, but a fresh process has nothing stale to
    // serve, so compute each once off-request. Sequential on purpose — a
    // parallel burst of the heavy structure queries can brush ClickHouse's 20s
    // execution cap (see loadStructure's own ordering note).
    void (async () => {
      for (const [name, warm] of [
        // The lock snapshot first (single-flight with the scheduler's run): built
        // without it, the dashboard's locks, unlocks and liquidation levels are empty,
        // and that build is what the API and the edge serve for the next minutes.
        ['hdx', async () => { await refreshHdxSnapshot(); return getHdxDashboard() }],
        ['hollar', () => getHollarDashboard()],
        ['ice', () => getIceDashboard()],
        ['revenue', () => getRevenueDashboard('30d')],
        ['revenue-stakers', () => getStakerDistributions('30d')],
      ] as const) {
        try { await warm() } catch (err) { console.error(`[API] ${name} dashboard warmup failed`, err) }
      }
      // Then keep the dashboards whose payload states current figures (price, supply,
      // positions) fresh on their TTL, so a reader after a quiet stretch is not served
      // the last build their stale window still holds (dashboardWarmup.ts).
      stopDashboardWarmup = startDashboardWarmup([hdxDashboardWarmup, hollarDashboardWarmup, iceDashboardWarmup])
    })()
  } catch (err) {
    fastify.log.error(err)
    await fastify.close().catch(async closeError => {
      fastify.log.error(closeError)
      await client.close().catch(() => {})
    })
    process.exit(1)
  }
}

exitOnSignals(fastify)
// ops/reload-user-lists.sh sends this and waits for one of the two lines.
process.on('SIGHUP', () => {
  reloadUserLists().then(
    counts => fastify.log.info(counts, 'user lists reloaded'),
    err => fastify.log.error(err, 'user lists reload failed'),
  )
})

void start()
