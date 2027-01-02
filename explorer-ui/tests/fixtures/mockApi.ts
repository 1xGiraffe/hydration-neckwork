/* Deterministic API fixtures shared by Vitest and Playwright. */
import type { OracleWatch } from '../../src/api/oracles'
import { POSITIONS_ROUTES } from './positionsMock'
import type { CrosschainMatch, JourneyDetail,
  ExplorerStats, BlockSummary, BlockDetail, ExtrinsicSummary, ExtrinsicDetail,
  TransferRow, EventRow, TradeRow, ActivityRow, AssetDetail, HoldersResponse,
  AddressDetail, AddressBalance, CloseAccountsResponse, TagDetail, SearchResult, AssetListItem, TopAccountRow, AccountsPage, DailyPoint, Tag,
  ContractInfo, ContractsPage, ContractTransactionsPage, ContractEventsPage, ContractEventRow, DecodedEvmCall, EvmLogDecode, EvmReceipt, EvmTransactionFacts,
  AccountRef, AssetFamily, AssetRef, FeePayment, AssetLiquidationDay, AssetLiquidationTotal, HdxDashboard, HdxCohort, HdxLockType, HdxUnlockBucket, HdxDailyFlow, HdxMover,
  AssetLiquidity, AssetLiquiditySource, PoolDetail, OmnipoolDetail, PoolCompositionEntry,
  HollarDashboard, HollarCollateral, HollarArbDay, HollarTradeDay, HollarPool, HollarPegPoint,
  SecurityDashboard, SecurityFuse, SecurityPerBlockRow, SecurityLiquidityMove,
  WithdrawBreakdownReady, WithdrawBreakdownRow,
  WormholeAssetRow, WormholeBridgeDetail, WormholeFuse, WormholeInflightOp, WormholePeerRow, WormholeQueuedRelease, WormholeSummary,
  WormholeTransferRow,
  TradeDetail as TradeDetailResponse,
  ListSummaryRef, ListDetailResponse, ListTagDetail, TagMapResponse, MeResponse,
  NotificationChannel, NotificationRule, NotificationInboxRow, NotificationsOverview,
  FilterNames, IntentOrderDetail, IceSolutionPanel, IceDashboard, IceOpenIntents,
  ValueEvent, VolumeHistory, VotesByReferendumPage,
} from '../../src/types'

/* ---------- deterministic helpers ---------- */
function rng(seed: number) { let a = seed >>> 0; return () => { a = (a * 1664525 + 1013904223) >>> 0; return a / 4294967296 } }
function series(seed: number, n: number, base: number, vol = 0.12): number[] {
  const r = rng(seed); const out: number[] = []; let v = base * (0.6 + r() * 0.5)
  for (let i = 0; i < n; i++) { v = Math.max(base * 0.05, v * (1 - vol + r() * vol * 2)); out.push(v) }
  const s = base / (out[out.length - 1] || 1); return out.map(x => +(x * s).toFixed(base < 0.01 ? 7 : 4))
}
const TIP = 12_848_613
const MOCK_NOW_MS = Date.UTC(2026, 6, 15, 12)
// The paging bounds the real API publishes, so the mock pagers face the same three
// shapes: a counted feed (vote), an uncounted one bounded only by serving depth, and
// a total longer than the depth that serves it (events). The vote total leaves a
// part-full last page (128 pages of 25, the last holding 12).
export const MOCK_VOTE_ACTIVITY_TOTAL = 3_187
export const MOCK_ACTIVITY_MAX_OFFSET = 2_500
export const MOCK_NARROW_ACTIVITY_MAX_OFFSET = 250_000
export const MOCK_LIST_MAX_OFFSET = 20_000_000
function tsAt(height: number): string {
  const ms = MOCK_NOW_MS - (TIP - height) * 6000
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '')
}
// Same "YYYY-MM-DD HH:MM:SS" shape as tsAt, but from an explicit timestamp.
function tsMs(ms: number): string { return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '') }
function hx(seed: number, n: number): string { const r = rng(seed); let s = '0x'; for (let i = 0; i < n; i++) s += Math.floor(r() * 16).toString(16); return s }

/* ---------- assets ---------- */
type MAsset = AssetRef & { price: number; ch: number; ch7d: number; ch1h: number; type: string }
const ASSETS: MAsset[] = [
  { assetId: 0, symbol: 'HDX', name: 'Hydration', decimals: 12, parachainId: null, price: 0.02184, ch: 4.28, ch7d: 11.2, ch1h: 0.4, type: 'Native' },
  { assetId: 5, symbol: 'DOT', name: 'Polkadot', decimals: 10, parachainId: null, price: 4.4422, ch: -1.16, ch7d: -3.1, ch1h: -0.2, type: 'Token' },
  { assetId: 10, symbol: 'USDT', name: 'Tether USD', decimals: 6, parachainId: 1000, price: 1.0001, ch: 0.01, ch7d: 0.02, ch1h: 0.0, type: 'Token' },
  { assetId: 1002, symbol: 'aUSDT', name: 'Aave USDT', decimals: 6, parachainId: null, price: 1.0001, ch: 0.01, ch7d: 0.02, ch1h: 0.0, type: 'Aave' },
  { assetId: 22, symbol: 'USDC', name: 'USD Coin', decimals: 6, parachainId: 1000, price: 0.9999, ch: -0.01, ch7d: -0.01, ch1h: 0.0, type: 'Token' },
  { assetId: 15, symbol: 'vDOT', name: 'Voucher DOT', decimals: 10, parachainId: 2030, price: 5.8401, ch: 1.84, ch7d: 4.0, ch1h: 0.1, type: 'Derivative' },
  { assetId: 19, symbol: 'WBTC', name: 'Wrapped BTC', decimals: 8, parachainId: 1000, price: 67241.1, ch: -0.72, ch7d: 2.4, ch1h: -0.05, type: 'Token' },
  { assetId: 20, symbol: 'WETH', name: 'Wrapped ETH', decimals: 18, parachainId: 1000, price: 3204.4, ch: 2.18, ch7d: 5.9, ch1h: 0.3, type: 'Token' },
  { assetId: 16, symbol: 'GLMR', name: 'Moonbeam', decimals: 18, parachainId: 2004, price: 0.1842, ch: 9.18, ch7d: 14.0, ch1h: 1.1, type: 'Token' },
  { assetId: 1000, symbol: 'HOLLAR', name: 'Hollar', decimals: 18, parachainId: null, price: 1.0, ch: 0.02, ch7d: 0.0, ch1h: 0.0, type: 'Token' },
  { assetId: 1001, symbol: 'GDOT', name: 'Gigadot', decimals: 10, parachainId: null, price: 4.4501, ch: -1.1, ch7d: -2.0, ch1h: -0.1, type: 'Derivative' },
  // The GDOT stable pool's share token: pool id == share asset id, so /pool/690
  // and the Liquidity tab's pegged-pool card share one identity.
  { assetId: 690, symbol: '2-Pool-GDOT', name: 'GDOT stable pool', decimals: 18, parachainId: null, price: 5.1, ch: 0.4, ch7d: 1.1, ch1h: 0.0, type: 'Share token' },
]
const assetById = new Map(ASSETS.map(a => [a.assetId, a]))
function aref(a: MAsset): AssetRef { return { assetId: a.assetId, symbol: a.symbol, name: a.name, decimals: a.decimals, parachainId: a.parachainId } }
function raw(v: number, dec: number): string { return BigInt(Math.round(v * 1e6)).toString() + '0'.repeat(Math.max(0, dec - 6)) }

/* ---------- money-market liquidations ---------- */
// Primary-market reserves. USDC, vDOT and aUSDT are reserves that have never been
// liquidated, so the asset card's Liquidated row is exercised at zero as well as
// with history. Days land on the asset's own price dates, as the real API's
// day buckets do.
const MOCK_MM_RESERVES = new Set([5, 10, 22, 15, 19, 1002])
const MOCK_LIQUIDATED_ASSETS = new Set([5, 10, 19])
function mockLiquidationDays(a: MAsset, priceDates: string[]): AssetLiquidationDay[] {
  if (!MOCK_LIQUIDATED_ASSETS.has(a.assetId)) return []
  const r = rng(a.assetId * 977 + 3)
  const out: AssetLiquidationDay[] = []
  priceDates.forEach((date, i) => {
    if (i % 11 !== 3) return
    const roll = r()
    const tokens = (0.2 + roll * 4) * 1000 / a.price
    out.push({ date, valueUsd: +(tokens * a.price).toFixed(2), amount: raw(tokens, a.decimals), count: 1 + Math.floor(roll * 4) })
  })
  return out
}
function mockLiquidationTotal(days: AssetLiquidationDay[]): AssetLiquidationTotal {
  return {
    valueUsd: days.reduce((s, d) => s + d.valueUsd, 0),
    amount: days.reduce((s, d) => s + BigInt(d.amount), 0n).toString(),
    count: days.reduce((s, d) => s + d.count, 0),
  }
}

/* ---------- accounts ---------- */
function acc(accountId: string, address: string, emoji: string, tag: AccountRef['tag'] = null, identity: AccountRef['identity'] = null): AccountRef {
  return { accountId, address, emoji, tag, identity }
}
const KRAKEN_TAG = { id: 'kraken', name: 'Kraken', color: '#7b6cf6', icon: '/tag-icons/kraken.jpg' }
const A = {
  krakenEvm: acc('0xf73a2b8c1d4e9a06b5c8f2e1a3d70c9b4e6f18ad', '0xF73a2B8c1D4e9A06b5C8f2E1a3D70c9B4e6F18aD', '🦑', KRAKEN_TAG),
  krakenSub: acc('0x9d8bafc9cbe3ae4f1a7c4d2e0b9f86dc31aa5e72aa11bb22cc33dd44ee55ff66', '1MqRsT3uV4wX5yZ6aB7cD8eF9gH0iJ1kL2mN3pQ4rS5tU6v', '🦑', KRAKEN_TAG),
  treasury: acc('0x6d6f646c70792f74727372790000000000000000000000000000000000000000', '7L53bUTBopXqDXSXjBdQXFV7jZ8FtdRZS5JoMjGq5z3Cv2zr', '🏦', { id: 'treasury', name: 'Treasury', color: '#74C742', icon: '🏦' }),
  binance: acc('0x2c1f9eb7a4d0c83e5f6a1b9d2c7e04af8b3d16c9bb22cc33dd44ee55ff6600aa', '0x2c1F9eB7a4D0c83E5f6A1b9D2c7E04aF8b3D16C9', '🐳'),
  fox: acc('0xaa11bb22cc33dd44ee55ff6677889900aabbccddeeff00112233445566778899', '1L53bUTBopXqDXSXjBdQXFV7jZ8FtdRZS5JoMjGq5z3Cv2zr', '🦊', null, { display: 'StakerNode', verified: true, email: 'info@stakernode.com', web: 'https://stakernode.com/', twitter: '@NodeStaker' }),
  owl: acc('0xbb22cc33dd44ee55ff6677889900aabbccddeeff0011223344556677889900aa', '1NPoMQbiA6trJKkjB35uk96MeJD4PGWkLQLH7k7hXEkZpiba', '🦉'),
  swan: acc('0xcc33dd44ee55ff6677889900aabbccddeeff0011223344556677889900aabbcc', '1Rs5Uv6Wx7Yz8Ab9Cd0Ef1Gh2Ij3Kl4Mn5Op6Qr7St8Uv9w', '🦢'),
}
const ACCS = [A.krakenEvm, A.binance, A.fox, A.owl, A.treasury, A.swan]
const COLLATORS = [acc('0xf617ddeb11327140143ea2c663520f91c6f56d351fa2fb5cb5f2b0e80b755b37', '16ZfsSG7swhuyw79EMUcjmV3LEpYpAroUuMv13FZYuYSpb7B', '🌳')]

/* ---------- tag lists ---------- */
// Owners and members are the SAME mock accounts used everywhere else (the fox,
// owl, swan, binance, kraken) — a list's owner card, member pills, and an
// address page's "in these lists" panel must agree on one identity per
// account, exactly as the live accounts/tags/activity feeds already do.
const FOX_PROFILE = { name: 'fox.hdx', avatarVersion: 1 }
const MOCK_PERSONAL_LIST: ListSummaryRef = {
  listId: 'personal', name: 'My list', note: '', visibility: 'private', isPersonal: true,
  owner: { ...A.fox, profile: FOX_PROFILE }, tagCount: 1, accountCount: 1, subscriberCount: 0,
}
// Two public lists, owned by two different existing mock accounts.
export const MOCK_LISTS: ListSummaryRef[] = [
  { listId: 'defi-desks', name: 'DeFi desks', note: 'Accounts trading actively across Omnipool and the money markets', visibility: 'public', isPersonal: false, owner: { ...A.fox, profile: FOX_PROFILE }, tagCount: 2, accountCount: 3, subscriberCount: 3 },
  { listId: 'exchange-wallets', name: 'Exchange wallets', note: 'Known CEX hot and deposit wallets', visibility: 'public', isPersonal: false, owner: A.binance, tagCount: 1, accountCount: 2, subscriberCount: 7 },
]
const MOCK_LIST_DETAILS: Record<string, ListDetailResponse> = {
  'defi-desks': {
    ...MOCK_LISTS[0],
    tags: [
      { tagId: 'defi-desks-active', name: 'Active traders', color: '#5865f2', icon: '📈', note: 'Trades weekly across Omnipool or the router', members: [A.fox, A.owl] },
      { tagId: 'defi-desks-lp', name: 'Liquidity providers', color: '#22c55e', icon: '💧', note: 'Holds a live Omnipool or stablepool position', members: [A.swan] },
    ] satisfies ListTagDetail[],
    subscribed: false,
  },
  'exchange-wallets': {
    ...MOCK_LISTS[1],
    tags: [
      { tagId: 'exchange-wallets-hot', name: 'Hot wallets', color: '#f97316', icon: '🔥', note: 'Active deposit/withdrawal wallets', members: [A.binance, A.krakenEvm] },
    ] satisfies ListTagDetail[],
    subscribed: true,
  },
}
export const MOCK_LIST_DETAIL = MOCK_LIST_DETAILS['defi-desks']
// Which public lists list this address as owner or tagged member — the
// account page's "in these lists" panel. Any address not one of the two
// owners/members below falls back to the fox's set, mirroring buildAddress's
// own unknown-address fallback.
function addressLists(rawAddress: string): ListSummaryRef[] {
  const wanted = decodeURIComponent(rawAddress)
  const is = (a: AccountRef) => a.accountId === wanted || a.address.toLowerCase() === wanted.toLowerCase()
  if (is(A.binance) || is(A.krakenEvm)) return [MOCK_LISTS[1]]
  return [MOCK_LISTS[0]]
}
// Which public lists TAG this address as a member of one of their real
// MOCK_LIST_DETAILS tags — a DIFFERENT question from addressLists above
// (ownership). Unlike addressLists' any-address fallback, this has no
// default: an address that is genuinely nobody's tagged member (Treasury, an
// arbitrary generated one, …) gets [], matching what the real
// publicListsTagging scan would answer.
function addressTaggedIn(rawAddress: string): ListSummaryRef[] {
  const wanted = decodeURIComponent(rawAddress)
  const is = (a: AccountRef) => a.accountId === wanted || a.address.toLowerCase() === wanted.toLowerCase()
  return Object.entries(MOCK_LIST_DETAILS)
    .filter(([, detail]) => detail.visibility === 'public' && detail.tags.some(t => t.members.some(is)))
    .map(([listId]) => MOCK_LISTS.find(l => l.listId === listId)!)
}
// A personal list (the tag map's non-system entry) plus the required
// system marker. `personal-watch` holds a known mock address so a resolved
// pill can be asserted against it.
export const MOCK_TAG_MAP: TagMapResponse = {
  lists: [
    { listId: 'personal', name: 'My list', tags: [
      { tagId: 'personal-watch', name: 'Watching', color: '#f97316', icon: '👀', members: [A.owl.address] },
    ] },
    { listId: 'system', name: 'Hydration', tags: [] },
  ],
}
// The 'personal-watch' tag's own aggregate view — same tagId/name/color/icon a
// pill resolved through MOCK_TAG_MAP links to, so /list/personal/tag/personal-watch
// renders the identical label its pill already showed.
export const MOCK_LIST_TAG_DETAIL: TagDetail = {
  tagId: 'personal-watch', name: 'Watching', color: '#f97316', note: '', icon: '👀',
  members: [A.owl], balances: [], topAssets: [], portfolioUsd: 0,
  moneyMarket: [], liquidityPositions: [], activeDcas: [], portfolioSeries: [], portfolioDates: [], balanceHistory: [],
}
// A private, invite-only list the viewer has been invited to but neither
// owns nor has accepted yet.
const MOCK_INVITE_LIST: ListSummaryRef = {
  listId: 'whale-watch', name: 'Whale watch', note: 'Invite-only — large HDX holders under active monitoring', visibility: 'private', isPersonal: false,
  owner: A.binance, tagCount: 1, accountCount: 2, subscriberCount: 1,
}
export const MOCK_INVITES: ListSummaryRef[] = [MOCK_INVITE_LIST]
export const MOCK_ME: MeResponse = {
  account: { ...A.fox, profile: FOX_PROFILE },
  profile: FOX_PROFILE,
  lists: [MOCK_PERSONAL_LIST, MOCK_LISTS[0]],
  subscriptions: [MOCK_LISTS[1]],
  invites: MOCK_INVITES,
  // Priority order always names every slot, including the built-in 'system'
  // directory — here last, so a viewer's own lists outrank it by default.
  order: [MOCK_PERSONAL_LIST.listId, MOCK_LISTS[0].listId, MOCK_LISTS[1].listId, 'system'],
}

/* ---------- notifications ---------- */
// Both channel kinds, and four rules covering four different trigger shapes,
// three channel routings (all channels / one named channel / all channels
// while muted), both cooldown shapes and all three account-activity target
// spellings (legacy flat address, tag) — so the rules table renders every
// branch it has from one fixture. The webpush channel is described by its
// endpoint HOST and the telegram one by its @username, exactly as the API
// ships them: a channel's real config is a credential and never leaves the
// server. `summary` is the server's own describeRule() wording.
export const MOCK_NOTIFICATION_VAPID_KEY = 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U'
export const MOCK_NOTIFICATION_TELEGRAM_BOT = 'hydration_explorer_bot'
export const MOCK_NOTIFICATION_CHANNELS: NotificationChannel[] = [
  { id: 'chan-webpush-1', kind: 'webpush', label: 'Chrome on macOS', verified: true, endpointHost: 'fcm.googleapis.com' },
  { id: 'chan-telegram-1', kind: 'telegram', label: '', verified: true, username: 'hydrationwatcher' },
]
export const MOCK_NOTIFICATION_RULES: NotificationRule[] = [
  {
    id: 'rule-whale', kind: 'large-trade', kindLabel: 'Large trade', name: 'Large HDX trades',
    summary: 'trades over $10k on HDX', params: { assetId: 0, minUsd: 10_000 },
    channels: [], muted: false, cooldownS: 0,
  },
  {
    id: 'rule-price', kind: 'price', kindLabel: 'Price alert', name: '',
    summary: 'HDX price above $0.03', params: { assetId: 0, direction: 'above', price: 0.03 },
    channels: ['chan-telegram-1'], muted: false, cooldownS: 3600,
  },
  // Deliberately the LEGACY flat `{ address }` shape: the server still accepts
  // and still stores rules written before targets existed, so the rules table
  // and every subscribe button have to read one.
  {
    id: 'rule-owl-activity', kind: 'account-activity', kindLabel: 'Account activity', name: 'Owl watch',
    summary: `activity over $50k by ${A.owl.address.slice(0, 4)}…${A.owl.address.slice(-5)}`,
    params: { address: A.owl.address, minUsd: 50_000 },
    channels: [], muted: true, cooldownS: 300,
  },
  // A TAG target, with the display fields the server resolves for it — the tag
  // is what the rule watches, so the table draws the tag rather than the
  // addresses it happens to hold today.
  {
    id: 'rule-tag-activity', kind: 'account-activity', kindLabel: 'Account activity', name: '',
    summary: 'activity by anyone tagged Kraken',
    params: { target: { kind: 'tag', tagId: 'kraken' } },
    targetLabel: 'Kraken', targetIcon: '/tag-icons/kraken.jpg', targetColor: '#7b6cf6', targetMemberCount: 2,
    channels: [], muted: false, cooldownS: 0,
  },
]
// Two unread of three — the badge count the topbar and the inbox header both
// read, and the same row identities across the overview and the inbox.
export const MOCK_NOTIFICATION_UNREAD = 2
export const MOCK_NOTIFICATION_INBOX: NotificationInboxRow[] = [
  {
    id: 'notif-1', ruleId: 'rule-whale', kind: 'large-trade', kindLabel: 'Large trade',
    title: 'Large trade: 4.87M HDX → 106k USDT', body: 'Swapped on Omnipool for $106k.',
    url: `/swap/${TIP - 12}-e4`, blockHeight: TIP - 12, read: false, createdAt: tsAt(TIP - 12),
  },
  {
    id: 'notif-2', ruleId: 'rule-price', kind: 'price', kindLabel: 'Price alert',
    title: 'HDX rose above $0.03', body: 'Now $0.0304, up 4.28% on the day.',
    url: '/asset/0', blockHeight: TIP - 240, read: false, createdAt: tsAt(TIP - 240),
  },
  {
    id: 'notif-3', ruleId: 'rule-owl-activity', kind: 'account-activity', kindLabel: 'Account activity',
    title: 'Owl watch: transfer out', body: '233M HDX left the account.',
    url: `/transfer/${TIP - 900}-e2`, blockHeight: TIP - 900, read: true, createdAt: tsAt(TIP - 900),
  },
]
export const MOCK_NOTIFICATIONS_OVERVIEW: NotificationsOverview = {
  channels: MOCK_NOTIFICATION_CHANNELS,
  rules: MOCK_NOTIFICATION_RULES,
  unread: MOCK_NOTIFICATION_UNREAD,
  vapidPublicKey: MOCK_NOTIFICATION_VAPID_KEY,
  telegramBot: MOCK_NOTIFICATION_TELEGRAM_BOT,
}

/* ---------- call/event catalogue ---------- */
const CALLS = ['Omnipool.sell', 'Omnipool.buy', 'Router.sell', 'Tokens.transfer', 'Balances.transfer_keep_alive', 'XTokens.transfer', 'Omnipool.add_liquidity', 'Staking.stake', 'DCA.schedule', 'EVM.call']

// What `/explorer/filter-names` serves: the names the indexed data holds, which
// the Extrinsics/Events name filters and the alert form's pallet/name pickers
// offer. Deliberately a SUPERSET of the mock's own rows — the real endpoint
// answers from a block window, not from the page in front of you — but every call
// the mock extrinsics carry is in it, so a name picked from the list matches rows
// the mock feeds actually return. Sorted, exactly as the endpoint sorts.
export const MOCK_FILTER_NAMES: FilterNames = {
  calls: [...CALLS, 'Ethereum.transact', 'ParachainSystem.set_validation_data', 'Referenda.submit', 'Timestamp.set'].sort(),
  events: [
    'Balances.Transfer', 'DCA.Scheduled', 'EVM.Executed', 'EVM.Log', 'Omnipool.BuyExecuted', 'Omnipool.SellExecuted',
    'Referenda.Approved', 'Referenda.Cancelled', 'Referenda.Confirmed', 'Referenda.DecisionStarted', 'Referenda.Rejected', 'Referenda.Submitted',
    'System.ExtrinsicFailed', 'System.ExtrinsicSuccess', 'Tokens.Transfer', 'TransactionPayment.TransactionFeePaid',
  ].sort(),
}

// How many extrinsics a mock block holds. Shared so every surface that walks a
// block — the block detail, the feeds, and the extrinsic-at lookup's bounds —
// agrees on the same block, exactly as the real API does.
export function blockExtrinsicCount(height: number): number { return 2 + (height % 6) }

function genExtrinsic(height: number, idx: number): ExtrinsicDetail {
  const r = rng(height * 31 + idx * 7)
  const call = CALLS[Math.floor(r() * CALLS.length)]
  const signer = ACCS[Math.floor(r() * ACCS.length)]
  const dest = ACCS[Math.floor(r() * ACCS.length)]
  const aIn = ASSETS[Math.floor(r() * ASSETS.length)], aOut = ASSETS[Math.floor(r() * ASSETS.length)]
  const success = r() > 0.06
  const isInherent = idx < 2
  // The chain's one EVM transaction (see MOCK_EVM_TX): an Ethereum.transact
  // extrinsic, everywhere the mock walks a block, so its hash-resolved page and
  // its height-index page are literally the same row.
  const isEvmTx = height === MOCK_EVM_TX.height && idx === MOCK_EVM_TX.index
  const callName = isInherent ? (idx === 0 ? 'Timestamp.set' : 'ParachainSystem.set_validation_data') : isEvmTx ? 'Ethereum.transact' : call
  const amt = +(10 + r() * 4000).toFixed(4)
  const callArgs: Record<string, unknown> = isEvmTx ? evmTxCallArgs(height, idx, amt) : isInherent
    ? (idx === 0 ? { now: Date.parse(tsAt(height).replace(' ', 'T') + 'Z') } : { data: '0x…relay-chain-state-proof' })
    : call.startsWith('Omnipool.sell') || call.startsWith('Router')
      ? { asset_in: aIn.assetId, asset_out: aOut.assetId, amount: raw(amt, aIn.decimals), min_buy_amount: raw(amt * 0.99, aOut.decimals) }
      : call.startsWith('Tokens.transfer') ? { currency_id: aIn.assetId, dest: dest.address, amount: raw(amt, aIn.decimals) }
      : call.startsWith('Balances') ? { dest: dest.address, value: raw(amt, 12) }
      : call.startsWith('XTokens') ? { currency_id: aIn.assetId, amount: raw(amt, aIn.decimals), dest: { V3: { parents: 1, interior: { X2: [{ Parachain: 2004 }, { AccountId32: { id: dest.address } }] } } } }
      : call.startsWith('EVM') ? { source: EVM_CALLER, target: VERIFIED_CONTRACT_ADDRESS, input: evmTransferInput(height, idx, amt), value: '0', gas_limit: 300000 }
      : { amount: raw(amt, 12) }
  const events = isEvmTx
    ? [
      evmLogEvent(height, idx, amt),
      evmExecutedEvent(),
      // No TransactionPayment.TransactionFeePaid: the EVM takes its own fee, which
      // is why an Ethereum.transact extrinsic shows no substrate fee at all.
      { eventIndex: 3, name: 'System.ExtrinsicSuccess', args: { weight: 412_000_000 } },
    ]
    : isInherent
    ? [{ eventIndex: 0, name: 'System.ExtrinsicSuccess', args: { weight: 137_316_000 } }]
    : success
      ? [
        { eventIndex: 0, name: call.startsWith('Balances') ? 'Balances.Transfer' : 'Tokens.Transfer', args: { currency_id: aIn.assetId, from: signer.address, to: call.startsWith('Omnipool') ? 'Omnipool' : dest.address, amount: raw(amt, aIn.decimals) } },
        ...(call.startsWith('EVM') ? [evmLogEvent(height, idx, amt)] : []),
        { eventIndex: 2, name: 'TransactionPayment.TransactionFeePaid', args: { who: signer.address, actual_fee: raw(0.02, 12), tip: '0' } },
        { eventIndex: 3, name: 'System.ExtrinsicSuccess', args: { weight: 412_000_000 } },
      ]
      : [{ eventIndex: 0, name: 'System.ExtrinsicFailed', args: { dispatch_error: 'Token.BelowMinimum' } }]
  const fee = isInherent || isEvmTx ? null : raw(0.002 + r() * 0.05, 12)
  const feePayment = mockFeePayment(height, idx, isEvmTx, isInherent, call, fee)
  return {
    blockHeight: height, index: idx, hash: hx(height * 17 + idx, 64), timestamp: tsAt(height),
    signer: isInherent ? null : signer, success: isInherent || isEvmTx ? true : success, callName,
    fee, version: 4,
    // An Ethereum.transact extrinsic has no substrate fee OR tip figure — the EVM
    // charges its own gas and no TransactionFeePaid is emitted.
    tip: mockTip(idx, isEvmTx, isInherent),
    callArgs, error: success || isInherent || isEvmTx ? null : { module: 'Tokens', error: 'BelowMinimum' }, events,
    ...(feePayment ? { feePayment } : {}),
    ...((call.startsWith('EVM') || isEvmTx) && !isInherent ? { evmCalls: [evmCallDecode(height, idx, amt)] } : {}),
    ...(isEvmTx ? { evmTx: MOCK_EVM_TX_FACTS } : {}),
  }
}

/** The mock's non-HDX fee payers, by extrinsic index within a block. */
const MOCK_FEE_CURRENCY: Record<number, number> = { 3: 5, 4: 10 }
// The one extrinsic index that tips, so a surface which shows the tip only when
// there is one has both shapes reachable from a fixed URL. Its HDX figure and
// its share of the fee asset's fee+tip charge have to agree, the way the api's
// proportional split makes them agree on chain.
const MOCK_TIP_INDEX = 4
const MOCK_TIP_HDX = raw(0.5, 12)
function mockTip(idx: number, isEvmTx: boolean, isInherent: boolean): string | null {
  if (isInherent || isEvmTx) return null
  return idx === MOCK_TIP_INDEX ? MOCK_TIP_HDX : '0'
}

// The fee currency an extrinsic settled in, when that is not HDX. The api derives
// this from the extrinsic's own balance events (extrinsicFeePayment.ts), so the
// mock has to state it the same way: an EVM transaction pays in WETH and has no
// substrate tip figure at all (tipAmount null → the row reads as unknown), while
// a nominated-currency payer pays fee and tip in that asset. A SIGNED EVM call is
// Pays::Yes — it prepays gas mid-dispatch and settles the substrate fee after —
// so the api states the gas beside the fee (`gas`, in the fee currency), and an
// HDX payer then carries a payment too, its fee restated so the gas has a home.
function mockFeePayment(height: number, idx: number, isEvmTx: boolean, isInherent: boolean, call: string, feeHdx: string | null): FeePayment | null {
  if (isInherent) return null
  if (isEvmTx) return { asset: aref(assetById.get(20)!), amount: raw(0.0000031, 18), tipAmount: null }
  const assetId = MOCK_FEE_CURRENCY[idx]
  const a = assetId != null ? assetById.get(assetId) : assetById.get(0)!
  if (!a) return null
  const gas = call.startsWith('EVM') ? { gas: { asset: aref(a), amount: raw(0.37 * (1 + (height % 5) / 10), a.decimals) } } : {}
  if (assetId == null) return call.startsWith('EVM') && feeHdx ? { asset: aref(a), amount: feeHdx, tipAmount: '0', ...gas } : null
  const amount = raw(0.0041 * (1 + (height % 7) / 10), a.decimals)
  return {
    asset: aref(a),
    amount,
    tipAmount: idx === MOCK_TIP_INDEX ? raw(0.0041 * 3, a.decimals) : '0',
    ...gas,
  }
}

/* ---------- verified-ABI decode fixtures (§9) ---------- */
// The mock EVM.call extrinsic targets the verified contract with a well-formed
// transfer(address,uint256) calldata, and carries the same request-time decode
// shapes the api attaches: `evmCalls` on the extrinsic detail and `evmDecoded`
// on its EVM.Log event.
const EVM_CALLER = '0x4b0540d29f19b2da4cce2b1ba6b6325dd9d86622'
const TRANSFER_TOPIC0 = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const evmWord = (hex: string) => hex.replace(/^0x/, '').padStart(64, '0')
function evmTransferTo(height: number, idx: number): string { return hx(height * 3 + idx + 1, 40) }
function evmTransferAmount(amt: number): string { return raw(amt, 18) }
function evmTransferInput(height: number, idx: number, amt: number): string {
  return `0xa9059cbb${evmWord(evmTransferTo(height, idx))}${evmWord(BigInt(evmTransferAmount(amt)).toString(16))}`
}
function evmCallDecode(height: number, idx: number, amt: number): DecodedEvmCall {
  return {
    target: VERIFIED_CONTRACT_ADDRESS,
    contractName: 'GhoToken',
    call: {
      decoded: true, name: 'transfer', signature: 'transfer(address,uint256)', selector: '0xa9059cbb',
      params: [
        { name: 'to', type: 'address', value: evmTransferTo(height, idx) },
        { name: 'value', type: 'uint256', value: evmTransferAmount(amt) },
      ],
    },
  }
}
function evmTransferLogDecode(height: number, idx: number, amt: number): EvmLogDecode {
  return {
    decoded: true, name: 'Transfer', signature: 'Transfer(address,address,uint256)', decodedBy: 'verified-abi',
    params: [
      { name: 'from', type: 'address', value: EVM_CALLER, indexed: true },
      { name: 'to', type: 'address', value: evmTransferTo(height, idx), indexed: true },
      { name: 'value', type: 'uint256', value: evmTransferAmount(amt) },
    ],
  }
}
function evmLogEvent(height: number, idx: number, amt: number): ExtrinsicDetail['events'][number] {
  return {
    eventIndex: 1,
    name: 'EVM.Log',
    args: {
      log: {
        address: VERIFIED_CONTRACT_ADDRESS,
        topics: [TRANSFER_TOPIC0, `0x${evmWord(EVM_CALLER)}`, `0x${evmWord(evmTransferTo(height, idx))}`],
        data: `0x${evmWord(BigInt(evmTransferAmount(amt)).toString(16))}`,
      },
    },
    decoded: true,
    evmDecoded: evmTransferLogDecode(height, idx, amt),
  }
}

/* ---------- the chain's EVM transaction (Ethereum.transact) ---------- */
// One `Ethereum.transact` extrinsic, addressable BOTH ways: by its extrinsic id
// and by the Ethereum transaction hash a reader pastes from a wallet or another
// explorer. The two hashes are deliberately different values — that is the whole
// reason the hash needs resolving — and both name this one extrinsic, so the
// feeds, the block, the hash lookup and the receipt all agree on one identity.
export const MOCK_EVM_TX = { height: TIP - 5, index: 5 }
export const MOCK_EVM_TX_HASH = hx(909_090, 64)
// Its Ethereum.Executed facts, as the api derives them from that event.
export const MOCK_EVM_TX_FACTS: EvmTransactionFacts = { txHash: MOCK_EVM_TX_HASH, exitKind: 'Succeed', exitDetail: 'Stopped', extraData: null }
// Gas, which nothing indexes: the receipt endpoint answers this for MOCK_EVM_TX_HASH
// and 404s for every other hash, exactly as a node that has no such transaction does.
export const MOCK_EVM_TX_RECEIPT: EvmReceipt = { gasUsed: '355638', effectiveGasPrice: '7000447' }
const MOCK_EVM_TX_GAS_LIMIT = '565795'

/* ---------- a transaction still in the pool (mempool) ---------- */
// One pool transaction: a dry-run PROJECTION with 0-0 block placeholders,
// addressed by hash, leading page 0 of the activity and extrinsics feeds.
export const MOCK_MEMPOOL_HASH = hx(777_777, 64)
function mempoolExtrinsicSummary(): ExtrinsicSummary {
  return { blockHeight: 0, index: 0, hash: MOCK_MEMPOOL_HASH, timestamp: tsAt(TIP + 2), signer: A.fox, success: true, callName: 'Router.sell', fee: null, finalized: false, mempool: true, projected: 'ok' }
}
function mempoolExtrinsicDetail(): ExtrinsicDetail {
  return {
    ...mempoolExtrinsicSummary(),
    version: 4, tip: '0',
    callArgs: { asset_in: ASSETS[2].assetId, asset_out: ASSETS[1].assetId, amount_in: raw(500, ASSETS[2].decimals), min_amount_out: raw(495 * ASSETS[2].price / ASSETS[1].price, ASSETS[1].decimals), route: [] },
    error: null, errorReason: null,
    events: [
      { eventIndex: 0, name: 'Broadcast.Swapped3', args: { swapper: A.fox.address }, decoded: false },
      { eventIndex: 1, name: 'System.ExtrinsicSuccess', args: {}, decoded: false },
    ],
  }
}
function mempoolEventRows(): EventRow[] {
  return mempoolExtrinsicDetail().events.map(e => ({
    blockHeight: 0, eventIndex: e.eventIndex, extrinsicIndex: null, timestamp: tsAt(TIP + 2),
    name: e.name, args: e.args, decoded: false, finalized: false, mempool: true, hash: MOCK_MEMPOOL_HASH,
  }))
}
function mempoolActivityRow(): ActivityRow {
  return {
    type: 'trade', mempool: true, finalized: false, hash: MOCK_MEMPOOL_HASH,
    blockHeight: 0, timestamp: tsAt(TIP + 2), eventIndex: 0, extrinsicIndex: 0,
    who: A.fox, to: null, asset: null, assetIn: aref(ASSETS[2]), assetOut: aref(ASSETS[1]),
    amount: null, amountIn: raw(500, ASSETS[2].decimals), amountOut: raw(500 * ASSETS[2].price / ASSETS[1].price, ASSETS[1].decimals),
    valueUsd: 500 * ASSETS[2].price,
  }
}

// An EIP1559 envelope as raw_extrinsics stores it: the transaction nested under
// `transaction.value`, integers as strings, the target in `action`. Calldata is the
// same verified-ABI transfer the EVM.call fixture uses, so the Parameters tab
// decodes it the same way.
function evmTxCallArgs(height: number, idx: number, amt: number): Record<string, unknown> {
  return {
    transaction: {
      __kind: 'EIP1559',
      value: {
        chainId: '222222', nonce: '141', maxPriorityFeePerGas: '7000447', maxFeePerGas: '7000447',
        gasLimit: MOCK_EVM_TX_GAS_LIMIT,
        action: { __kind: 'Call', value: VERIFIED_CONTRACT_ADDRESS },
        value: '0', input: evmTransferInput(height, idx, amt), accessList: [],
      },
    },
  }
}

function evmExecutedEvent(): ExtrinsicDetail['events'][number] {
  return {
    eventIndex: 2,
    name: 'Ethereum.Executed',
    args: {
      from: EVM_CALLER, to: VERIFIED_CONTRACT_ADDRESS, transactionHash: MOCK_EVM_TX_HASH,
      exitReason: { __kind: 'Succeed', value: { __kind: 'Stopped' } }, extraData: '0x',
    },
  }
}

// The first EVM.call extrinsic below the tip — a stable target for e2e specs
// that exercise the extrinsic detail's decoded rendering.
export function firstEvmCallExtrinsic(): { height: number; index: number } {
  for (let h = TIP; h > TIP - 400; h--) {
    for (let i = 2; i < blockExtrinsicCount(h); i++) {
      const x = genExtrinsic(h, i)
      if (x.callName === 'EVM.call' && x.success) return { height: h, index: i }
    }
  }
  throw new Error('no successful EVM.call extrinsic in the mock window')
}


// Rows above the fixture's finalized boundary (stats.finalizedBlock = TIP - 2)
// carry the pending-head marker, mirroring the api's unfinalized merge.
function mockFinal(h: number): { finalized?: boolean } {
  return h > TIP - 2 ? { finalized: false } : {}
}

function recentExtrinsics(limit: number, signedOnly: boolean): ExtrinsicSummary[] {
  const out: ExtrinsicSummary[] = []
  let h = TIP
  while (out.length < limit && h > TIP - 400) {
    const n = blockExtrinsicCount(h)
    for (let i = n - 1; i >= 0 && out.length < limit; i--) {
      const x = genExtrinsic(h, i)
      if (signedOnly && !x.signer) continue
      out.push({ blockHeight: x.blockHeight, index: x.index, hash: x.hash, timestamp: x.timestamp, signer: x.signer, success: x.success, callName: x.callName, fee: x.fee, ...mockFinal(h) })
    }
    h--
  }
  return out.slice(0, limit)
}

function mockExtrinsicActivity(height: number, index: number): ActivityRow[] {
  const x = genExtrinsic(height, index)
  const r = rng(height * 37 + index * 11)
  const aIn = ASSETS[Math.floor(r() * ASSETS.length)]
  const aOut = ASSETS[Math.floor(r() * ASSETS.length)]
  const amount = +(25 + r() * 2500).toFixed(4)
  const base = {
    blockHeight: height,
    timestamp: x.timestamp,
    eventIndex: 0,
    extrinsicIndex: index,
    who: x.signer,
    to: null as AccountRef | null,
    asset: null as AssetRef | null,
    assetIn: null as AssetRef | null,
    assetOut: null as AssetRef | null,
    amount: null as string | null,
    amountIn: null as string | null,
    amountOut: null as string | null,
    valueUsd: amount * aIn.price,
    linkBlock: height,
    linkIndex: index,
  }
  if (!x.signer) return []
  if (/transfer/i.test(x.callName)) return [{ ...base, type: x.callName.startsWith('XTokens') ? 'xcm' : 'transfer', to: ACCS[(index + 1) % ACCS.length], asset: aref(aIn), amount: raw(amount, aIn.decimals), destChain: x.callName.startsWith('XTokens') ? 'Moonbeam' : undefined }]
  if (/liquidity/i.test(x.callName)) return [{ ...base, type: 'liquidity', asset: aref(aIn), amount: raw(amount, aIn.decimals), liqAction: 'Add' }]
  if (/staking/i.test(x.callName)) return [{ ...base, type: 'staking', asset: aref(ASSETS[0]), amount: raw(amount, ASSETS[0].decimals), stakingAction: 'Stake' }]
  if (/bonds/i.test(x.callName)) return [{ ...base, type: 'bond', asset: aref(aIn), amount: raw(amount, aIn.decimals), bondAction: 'Redeem', bondFee: null, bondUnderlying: aref(aIn) }]
  // A limit order's placement: the u128 intent id is one past u64, so the decimal
  // string is the only shape that carries it; intentSeq is its short #0 handle.
  if (/intent/i.test(x.callName)) return [{ ...base, type: 'intent', assetIn: aref(aIn), assetOut: aref(aOut), amountIn: raw(amount, aIn.decimals), amountOut: raw(amount * aIn.price / aOut.price, aOut.decimals), intentId: '18446744073709551616', intentSeq: 0, intentKind: 'swap', intentAction: 'Place', intentPartial: false, intentDeadline: null }]
  if (/DCA/i.test(x.callName)) return [{ ...base, type: 'trade', assetIn: aref(aIn), assetOut: aref(aOut), amountIn: raw(amount, aIn.decimals), amountOut: raw(amount * aIn.price / aOut.price, aOut.decimals), dca: true, dcaScheduleId: 33546 }]
  if (/EVM/i.test(x.callName)) return [{ ...base, type: 'mm', asset: aref(aIn), amount: raw(amount, aIn.decimals), mmAction: 'Supply' }]
  return [{ ...base, type: 'trade', assetIn: aref(aIn), assetOut: aref(aOut), amountIn: raw(amount, aIn.decimals), amountOut: raw(amount * aIn.price / aOut.price, aOut.decimals) }]
}

// Derive OTC sub-fields from the row identity so every feed returns the same row.
function otcFields(h: number, aIn: MAsset, aOut: MAsset, amt: number): {
  action: NonNullable<ActivityRow['otcAction']>; orderId: number; partiallyFillable?: boolean; partial?: boolean; fee?: string
} {
  const action = (['Place', 'Pull', 'Fill'] as const)[h % 3]
  const orderId = 1000 + (h % 900)
  if (action === 'Place') return { action, orderId, partiallyFillable: h % 2 === 0 }
  if (action === 'Fill') return { action, orderId, partial: h % 5 === 0, fee: raw((amt * aIn.price / aOut.price) * 0.001, aOut.decimals) }
  return { action, orderId }
}

// Deterministic single row for a given height, computed the same way the
// `/explorer/activity` feed's per-height loop does (below) — a pure function of
// `h` via its own freshly-seeded rng, so it reproduces byte-identical output to
// whatever the feed showed for that height. Included in mockBlockActivity so a
// row clicked in the Activity feed is still found when its own block's activity
// is re-fetched (e.g. by ActivityDetailPage's row lookup), instead of "not found".
function activityRowAtHeight(h: number): ActivityRow {
  const r = rng(h * 2654435761 + 13)
  const types: ActivityRow['type'][] = ['trade', 'transfer', 'xcm', 'liquidity', 'mm', 'dca', 'otc']
  const t = types[h % types.length]
  const aIn = ASSETS[Math.floor(r() * ASSETS.length)], aOut = ASSETS[Math.floor(r() * ASSETS.length)]
  const amt = r() < 0.25 ? +((0.5 + r() * 8) / aIn.price).toFixed(6) : +(10 + r() * 4000).toFixed(2)
  const who = ACCS[Math.floor(r() * ACCS.length)]
  const base = { blockHeight: h, timestamp: tsAt(h), eventIndex: h % 100, extrinsicIndex: 2 + Math.floor(r() * 3), who, to: null as AccountRef | null, asset: null as AssetRef | null, assetIn: null as AssetRef | null, assetOut: null as AssetRef | null, amount: null as string | null, amountIn: null as string | null, amountOut: null as string | null, valueUsd: amt * aIn.price }
  if (t === 'trade' || t === 'dca') return { ...base, type: t, assetIn: aref(aIn), assetOut: aref(aOut), amountIn: raw(amt, aIn.decimals), amountOut: raw(amt * aIn.price / aOut.price, aOut.decimals), ...(t === 'dca' ? { dca: true, dcaScheduleId: 33546 } : {}) }
  if (t === 'otc') {
    const f = otcFields(h, aIn, aOut, amt)
    if (f.action === 'Pull') return { ...base, type: t, valueUsd: null, otcAction: f.action, otcOrderId: f.orderId }
    return { ...base, type: t, assetIn: aref(aIn), assetOut: aref(aOut), amountIn: raw(amt, aIn.decimals), amountOut: raw(amt * aIn.price / aOut.price, aOut.decimals), otcAction: f.action, otcOrderId: f.orderId, otcPartiallyFillable: f.partiallyFillable, otcPartial: f.partial, otcFee: f.fee }
  }
  if (t === 'xcm' && h % 2 === 0) return { ...base, type: t, extrinsicIndex: null, asset: aref(aIn), amount: raw(amt, aIn.decimals), xcmDir: 'in', fromChain: 'AssetHub', fromAccount: xcmExternalAccount(h) }
  if (t === 'transfer' || t === 'xcm') return { ...base, type: t, to: ACCS[Math.floor(r() * ACCS.length)], asset: aref(aIn), amount: raw(amt, aIn.decimals), destChain: t === 'xcm' ? 'Moonbeam' : undefined, xcmDir: t === 'xcm' ? 'out' : undefined }
  // GIGAHDX reaches the feed mainly through the debt side of its market: the
  // collateral legs of a GIGAHDX stake are that staking row's plumbing and the API
  // suppresses them, so a mock Lend/Withdraw belongs to the primary market.
  const mmAction = t === 'mm' ? ['Supply', 'Borrow', 'Repay', 'Withdraw'][Math.floor(r() * 4)] : undefined
  const gigaMm = mmAction === 'Borrow' || mmAction === 'Repay'
  return { ...base, type: t, asset: aref(aIn), amount: raw(amt, aIn.decimals), mmAction, ...(gigaMm ? { mmMarketKey: 'gigahdx', mmMarket: 'GIGAHDX' } : {}) }
}

// One vote per height, cycling the conviction values the chain actually emits —
// including `None`, the no-lock vote that carries 0.1x and used to render as the
// word "None" beside votes showing a multiplier, i.e. as missing data.
export const MOCK_VOTE_CONVICTIONS = ['Locked6x', 'None', 'Locked2x', 'Locked1x', 'Locked5x'] as const
export function voteRowAtHeight(h: number): ActivityRow {
  const conviction = MOCK_VOTE_CONVICTIONS[h % MOCK_VOTE_CONVICTIONS.length]
  const hdx = ASSETS[0]
  const amt = 1000 + (h % 9000)
  return {
    type: 'vote', blockHeight: h, timestamp: tsAt(h), eventIndex: 95, extrinsicIndex: 3,
    who: ACCS[h % ACCS.length], to: null, asset: aref(hdx), assetIn: null, assetOut: null,
    amount: raw(amt, hdx.decimals), amountIn: null, amountOut: null, valueUsd: amt * hdx.price,
    votePallet: 'ConvictionVoting', voteAction: 'Voted', voteRef: 380,
    voteSide: h % 7 === 0 ? 'Nay' : 'Aye', voteConviction: conviction,
    voteRefPallet: 'opengov', voteRefTitle: 'Security patch runtime upgrade v50.0.2',
    linkBlock: h, linkIndex: 3,
  }
}

// A Technical Committee vote. A collective vote is vote activity like any other,
// and it carries none of the things a conviction vote does: no locked capital, no
// conviction, and a proposal HASH where a referendum index would be — so it has no
// referendum page and its subject reads as the motion it is. The same identity is
// served by the global vote feed, the account feed and its own block, so opening it
// from any of them lands on the same detail page.
export const MOCK_TC_MOTION_HASH = '0x0529aa…664b5b'
export function collectiveVoteRowAtHeight(h: number, who: AccountRef = A.owl): ActivityRow {
  const hdx = ASSETS[0]
  return {
    type: 'vote', blockHeight: h, timestamp: tsAt(h), eventIndex: 96, extrinsicIndex: 4,
    who, to: null, asset: aref(hdx), assetIn: null, assetOut: null,
    amount: null, amountIn: null, amountOut: null, valueUsd: 0,
    votePallet: 'Technical Committee', voteAction: 'Voted', voteRef: MOCK_TC_MOTION_HASH,
    voteSide: h % 2 === 0 ? 'Aye' : 'Nay', voteConviction: null,
    voteRefPallet: null, voteRefTitle: null,
    linkBlock: h, linkIndex: 4,
  }
}

// Inbound XCM's source account, cycling through a tagged, an identity-only, and
// a plain local account by the same pubkey — demonstrates ExternalAccountPill's
// full tag > identity > address precedence (same pubkey, same Hydration
// tag/identity, even shown as an AssetHub-side sender).
function xcmExternalAccount(h: number): NonNullable<ActivityRow['fromAccount']> {
  const src = [A.krakenSub, A.fox, A.owl][(h / 2) % 3]
  return {
    kind: 'AccountId32', address: src.address, raw: src.accountId,
    subscanUrl: `https://assethub-polkadot.subscan.io/account/${encodeURIComponent(src.address)}`,
    emoji: src.emoji, emojiName: src.emojiName, emojiUrl: src.emojiUrl,
    tag: src.tag, identity: src.identity ?? null,
  }
}

/* ---------- cross-chain journeys ---------- */
// One transfer still on its way from Ethereum (guardians signing) and one delivered swap
// out to Bitcoin, each with the timeline its page draws.
const EMITTER = hx(515_151, 64).slice(2)
export const MOCK_JOURNEY_ID = `2/${EMITTER}/2131`
export const MOCK_XCSWAP = { height: TIP - 60, eventIndex: 91, journeyId: `73/${EMITTER}/468` }
const vaaOf = (id: string) => `https://wormholescan.io/#/tx/${id}`
const isoAt = (h: number) => `${tsAt(h).replace(' ', 'T')}.000Z`
const signersOf = (n: number, h: number) => Array.from({ length: n }, (_, i) => ({ index: i, name: `Guardian ${i + 1}`, address: hx(900 + i, 40), at: isoAt(h) }))
function mockFlightRow(): ActivityRow {
  return {
    type: 'xcm', blockHeight: 0, timestamp: tsAt(TIP - 100), eventIndex: null, extrinsicIndex: null, who: A.owl, to: null, asset: aref(ASSETS[1]),
    assetIn: null, assetOut: null, amount: raw(5_000, ASSETS[1].decimals), amountIn: null, amountOut: null, valueUsd: 5_000 * ASSETS[1].price,
    xcmDir: 'in', fromChain: 'Ethereum', bridge: 'Wormhole', messageId: MOCK_JOURNEY_ID, finalized: false,
    journey: { id: MOCK_JOURNEY_ID, status: 'signing', sentAt: isoAt(TIP - 100), receivedAt: null, guardians: { signed: 8, quorum: 13, total: 19 } },
  }
}
function mockXcswapRow(): ActivityRow {
  const h = MOCK_XCSWAP.height
  return {
    type: 'xcswap', blockHeight: h, timestamp: tsAt(h), eventIndex: MOCK_XCSWAP.eventIndex, extrinsicIndex: 2, who: A.fox, to: null, asset: null,
    assetIn: aref(ASSETS[1]), assetOut: null, amount: null, amountIn: raw(250, ASSETS[1].decimals), amountOut: null, valueUsd: 250 * ASSETS[1].price,
    messageId: MOCK_XCSWAP.journeyId, xcswapEthOut: raw(0.08, 18), xcswapStatus: 'SUCCESS',
    xcswapDestSymbol: 'BTC', xcswapDestChainName: 'Bitcoin', xcswapDestDecimals: 8, xcswapDestAmount: '275000',
    xcswapRecipient: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', xcswapRecipientUrl: 'https://mempool.space/address/bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
    xcswapDestTxUrl: `https://mempool.space/tx/${EMITTER}`, intentId: '18446744073709551616', intentSeq: 0,
    journey: { id: MOCK_XCSWAP.journeyId, status: 'delivered', sentAt: isoAt(h), receivedAt: isoAt(h + 500), guardians: { signed: 13, quorum: 13, total: 19 } },
  }
}
/** The digest of the transfer under way: another id of the same message. */
export const MOCK_DIGEST = `0x${'d1'.repeat(32)}`
function mockCrosschain(id: string): CrosschainMatch | undefined {
  const journey = mockJourney(id === MOCK_DIGEST ? MOCK_JOURNEY_ID : id)
  return journey ? { journey, activity: journey.activity } : undefined
}
function mockJourney(id: string): JourneyDetail | null {
  const none = { account: null, local: null }
  const here = { chain: 'Hydration', parachainId: 2034 }, there = { chain: 'Ethereum', parachainId: null }
  const step = (kind: 'sent' | 'received', chain: string, h: number, finalized = true) =>
    ({ kind, chain, at: isoAt(h), blockHeight: h, txHash: hx(h, 64), txUrl: `https://etherscan.io/tx/${hx(h, 64)}`, ok: true, finalized })
  if (id === MOCK_JOURNEY_ID) {
    const row = mockFlightRow()
    return {
      ...row.journey!, bridge: 'Wormhole', direction: 'in', from: { ...there, ...none }, to: { ...here, ...none, local: A.owl },
      assets: [{ asset: row.asset, id: 'x', amount: row.amount!, valueUsd: row.valueUsd }], steps: [step('sent', 'Ethereum', TIP - 100, false)],
      signing: { signedAt: null, url: vaaOf(id), signers: signersOf(8, TIP - 90) }, related: null, activity: null,
    }
  }
  if (id !== MOCK_XCSWAP.journeyId) return null
  const h = MOCK_XCSWAP.height, row = mockXcswapRow()
  return {
    ...row.journey!, bridge: 'Wormhole', direction: 'out', from: { ...here, ...none, local: A.fox }, to: { ...there, ...none },
    assets: [], steps: [step('sent', 'Hydration', h), step('received', 'Ethereum', h + 500)],
    signing: { signedAt: isoAt(h + 20), url: vaaOf(id), signers: signersOf(13, h + 20) }, related: null, activity: { blockHeight: h, eventIndex: MOCK_XCSWAP.eventIndex },
  }
}
function mockBlockActivity(height: number): ActivityRow[] {
  const n = blockExtrinsicCount(height)
  const rows = Array.from({ length: n }, (_, i) => mockExtrinsicActivity(height, i)).flat()
  if (height === MOCK_XCSWAP.height) rows.push(mockXcswapRow())
  rows.push(activityRowAtHeight(height))
  // So a vote opened from the feed is found again when its own block is
  // re-fetched by the detail page's row lookup — for both kinds of vote.
  rows.push(voteRowAtHeight(height))
  rows.push(collectiveVoteRowAtHeight(height))
  const aIn = ASSETS[2], aOut = ASSETS[1]
  rows.push({
    type: 'trade',
    blockHeight: height,
    timestamp: tsAt(height),
    eventIndex: 77,
    extrinsicIndex: null,
    who: A.fox,
    to: null,
    asset: null,
    assetIn: aref(aIn),
    assetOut: aref(aOut),
    amount: null,
    amountIn: raw(1234.56, aIn.decimals),
    amountOut: raw(1234.56 * aIn.price / aOut.price, aOut.decimals),
    valueUsd: 1234.56 * aIn.price,
  })
  return rows
}

/* ---------- money market ---------- */
function mmFor(seed: number) {
  const r = rng(seed)
  const supply = 5000 + r() * 90000
  const debt = r() > 0.4 ? supply * (0.2 + r() * 0.45) : 0
  const hf = debt > 0 ? (supply * 0.78) / debt : Infinity
  return { supply, debt, hf }
}

/* ---------- builders per route ---------- */
function buildAssets(): AssetListItem[] {
  return ASSETS.map(a => ({ ...aref(a), price: a.price, change24h: a.ch / 100, change7d: a.ch7d / 100, type: a.type, amountUsd: 2_000_000 * (0.3 + rng(a.assetId + 9)() * 4), holderCount: 20 + Math.floor(rng(a.assetId + 17)() * 8000), sparkline: series(a.assetId * 13 + 1, 14, a.price) }))
}
// A structural pot touches balances on every trade, so its own activity feed runs deeper
// than the directory's counter can reach and its total is a FLOOR — "at least this many",
// rendered with a trailing '+'. The floor is deliberately the LARGEST number in the
// column so that both halves of the rule are observable: an ordering that forgot the
// completeness term would rank this row first instead of last.
const ACTIVITY_FLOOR_ACCOUNT = A.treasury
const ACTIVITY_FLOOR_COUNT = 50_000

// Shared by buildAccounts and buildAccountsForViewer, so a viewer-folded page
// ranks its (re-summed) rows the exact same way the plain directory does.
function sortAccountRows(rows: TopAccountRow[], sort: string): TopAccountRow[] {
  const health = (row: TopAccountRow) => {
    if (!row.healthFactor) return Number.POSITIVE_INFINITY
    return row.healthFactor === 'inf' ? Number.MAX_SAFE_INTEGER : Number(row.healthFactor)
  }
  return [...rows].sort((a, b) => {
    if (sort === 'supplied') return (b.suppliedUsd ?? -1) - (a.suppliedUsd ?? -1)
    if (sort === 'borrowed') return (b.borrowedUsd ?? -1) - (a.borrowedUsd ?? -1)
    if (sort === 'health') return health(a) - health(b)
    // Mirrors the server's `activity_count_complete DESC, activity_count DESC,
    // usd_total DESC`. The completeness term comes FIRST: a floor says only "at least
    // this many", so ranking it against an exact total by number alone would put a
    // "known to be at least 50k" above a "known to be exactly 2,143".
    if (sort === 'activity') {
      return Number(b.activityCountComplete ?? false) - Number(a.activityCountComplete ?? false)
        || (b.activityCount ?? -1) - (a.activityCount ?? -1)
        || b.portfolioUsd - a.portfolioUsd
    }
    if (sort === 'volume') return (b.tradingVolumeUsd ?? -1) - (a.tradingVolumeUsd ?? -1) || b.portfolioUsd - a.portfolioUsd
    // Mirrors the server: positive > zero > negative > rows User Revenue does not
    // describe (no user member) > unpublished, by amount within each, then by value.
    if (sort === 'user-revenue') {
      const rank = (r: TopAccountRow) => {
        const v = r.userRevenueUsd
        if (r.holderClass != null && r.holderClass !== 'user') return 3
        return v == null ? 4 : v > 0 ? 0 : v === 0 ? 1 : 2
      }
      return rank(a) - rank(b) || (b.userRevenueUsd ?? 0) - (a.userRevenueUsd ?? 0) || b.portfolioUsd - a.portfolioUsd
    }
    if (sort === 'liquidation') return (b.liquidationVolumeUsd ?? -1) - (a.liquidationVolumeUsd ?? -1) || b.portfolioUsd - a.portfolioUsd
    if (sort === 'identity') {
      // Named rows first, alphabetically; unnamed by value (mirrors the server).
      const an = a.identity ?? a.tag?.name ?? '', bn = b.identity ?? b.tag?.name ?? ''
      return Number(Boolean(bn)) - Number(Boolean(an)) || an.localeCompare(bn) || b.portfolioUsd - a.portfolioUsd
    }
    return b.portfolioUsd - a.portfolioUsd
  })
}
function buildAccounts(offset: number, limit: number, sort: string): AccountsPage {
  const rows: TopAccountRow[] = []
  // Kraken tag (2 members) as one row
  // 53 weekly points = the real API's 1Y padded sparkline shape.
  rows.push({ account: null, tag: { tagId: 'kraken', name: 'Kraken', color: '#7b6cf6', icon: '/tag-icons/kraken.jpg', memberCount: 2 }, holderClass: 'user', userRevenueUsd: 48_200, portfolioUsd: 5_240_000, lastBlock: TIP - 12, healthFactor: '1410000000000000000', identity: 'Kraken', suppliedUsd: null, borrowedUsd: null, supplementalMarket: { marketKey: 'gigahdx', market: 'GIGAHDX', borrowedUsd: 6_200, healthFactor: '2380000000000000000' }, sparkline: series(99, 53, 5_240_000), activityCount: 2143, activityCountComplete: true, tradingVolumeUsd: 82_400_000, liquidationVolumeUsd: 740_000 })
  const seeds: [AccountRef, number][] = [[A.binance, 3_900_000], [A.fox, 1_240_000], [A.treasury, 980_000], [A.owl, 410_000], [A.swan, 96_000]]
  // Holdings: the four largest as an icon stack, plus how many further holdings
  // clear $10 without making the four. The shapes that matter are all here — a
  // spread portfolio (few icons, big count), a plain one (no count), and an
  // account holding nothing (the cell stays empty).
  const holdings = (i: number): { topAssets: { asset: AssetRef; valueUsd: number }[]; otherAssets?: number } => {
    if (i === 4) return { topAssets: [] }
    const picks = ASSETS.slice(i % 3, (i % 3) + (i === 1 ? 2 : 4))
    return {
      topAssets: picks.map((x, k) => ({ asset: aref(x), valueUsd: 90_000 / (k + 1) })),
      ...(i === 0 ? { otherAssets: 17 } : i === 2 ? { otherAssets: 3 } : {}),
    }
  }
  // User Revenue, one of each shape the column and its sort tell apart: earned,
  // a real zero, a net loss, unpublished (null), and a protocol account, which
  // the server returns with no figure (null) because User Revenue does not
  // describe it.
  const userRevenue = new Map<AccountRef, Pick<TopAccountRow, 'userRevenueUsd' | 'holderClass'>>([
    [A.binance, { userRevenueUsd: 31_500, holderClass: 'user' }],
    [A.fox, { userRevenueUsd: -120, holderClass: 'user' }],
    [A.treasury, { userRevenueUsd: null, holderClass: 'protocol' }],
    [A.owl, { userRevenueUsd: null, holderClass: 'user' }],
    [A.swan, { userRevenueUsd: 0, holderClass: 'user' }],
  ])
  for (const [i, [a, usd]] of seeds.entries()) {
    const mm = mmFor(a.accountId.length * 7)
    const floor = a === ACTIVITY_FLOOR_ACCOUNT
    rows.push({ account: a, tag: null, portfolioUsd: usd, lastBlock: TIP - Math.floor(usd % 900), healthFactor: mm.debt > 0 ? BigInt(Math.round(mm.hf * 1e18)).toString() : 'inf', identity: a === A.binance ? 'Binance' : null, suppliedUsd: mm.supply > 0 ? mm.supply : null, borrowedUsd: mm.debt > 0 ? mm.debt : null, supplementalMarket: a === A.fox ? { marketKey: 'gigahdx', market: 'GIGAHDX', borrowedUsd: 4_800, healthFactor: '2500000000000000000' } : null, sparkline: series(a.accountId.length * 31, 53, usd), activityCount: floor ? ACTIVITY_FLOOR_COUNT : 100 + (usd % 4000), activityCountComplete: !floor, ...userRevenue.get(a), tradingVolumeUsd: usd * (12 + (a.accountId.charCodeAt(4) % 9)), liquidationVolumeUsd: mm.debt > 0 ? usd * (0.08 + (a.accountId.charCodeAt(6) % 5) / 100) : undefined, ...holdings(i) })
  }
  const sorted = sortAccountRows(rows, sort)
  return { rows: sorted.slice(offset, offset + limit), total: sorted.length }
}

// The contracts directory: a verified top-level create, a factory child
// ("first seen", destroyed, unverified) and an unknown-provenance contract, so
// every creation label and both verification states are exercised. Hoisted so
// buildAddress can attach the same rows to their account pages (same identity
// across feeds, per the mock-data rule).
const evmContractRef = (h160: string): AccountRef => ({ accountId: '0x45544800' + h160.slice(2) + '0000000000000000', address: h160, emoji: '🪙', tag: null, identity: null, profile: null, isContract: true })
export const VERIFIED_CONTRACT_ADDRESS = '0x531a654d1696ed52e7275a8cede955e82620f99a'
export const UNVERIFIED_CONTRACT_ADDRESS = '0x9a1c2b3d4e5f60718293a4b5c6d7e8f901234567'
// A verified ERC1967 proxy in front of the verified contract: its own ABI has
// no functions (constructor, events, fallback), so Read/Write must resolve the
// implementation. The e2e RPC mock answers its EIP-1967 slot accordingly.
export const PROXY_CONTRACT_ADDRESS = '0x7b1967aa5e0d38d1f2a1e6f7dd5f5cbe4c31c0de'
const MOCK_CONTRACTS: ContractInfo[] = [
  {
    address: VERIFIED_CONTRACT_ADDRESS, account: evmContractRef(VERIFIED_CONTRACT_ADDRESS),
    verified: { status: 'verified', name: 'GhoToken', matchType: 'exact_match' },
    verification: {
      status: 'verified', name: 'GhoToken', compilerVersion: 'v0.8.10+commit.fc410830', matchType: 'exact_match',
      source: 'verified', verifiedAt: tsAt(TIP - 100), abiPresent: true, sourceFileCount: 2, supersededBytecode: false,
    },
    creation: { method: 'create', deployer: A.fox, deployerWhitelisted: true, blockHeight: TIP - 2_000_000, extrinsicIndex: 2, timestamp: tsAt(TIP - 2_000_000), txHash: '0x' + 'ab'.repeat(32) },
    codeHash: '0x' + 'cd'.repeat(32), codeSize: 10719, destroyed: false,
    txCount: 41230, logCount: 96780, firstActivity: tsAt(TIP - 2_000_000), lastActivity: tsAt(TIP - 40),
  },
  {
    address: '0x02639ec01313c8775fae74f2dad1118c8a8a86da', account: evmContractRef('0x02639ec01313c8775fae74f2dad1118c8a8a86da'),
    verified: null, verification: { status: 'unverified' },
    creation: { method: 'factory', factory: evmContractRef('0x1b02e051683b5cfac5929c25e84adb26ecf87b38'), attribution: 'first-log', blockHeight: TIP - 900_000, timestamp: tsAt(TIP - 900_000), txHash: '0x' + 'ef'.repeat(32) },
    codeHash: '0x' + '12'.repeat(32), codeSize: 13783, destroyed: true,
    txCount: 340, logCount: 2210, firstActivity: tsAt(TIP - 900_000), lastActivity: tsAt(TIP - 120_000),
  },
  {
    address: UNVERIFIED_CONTRACT_ADDRESS, account: evmContractRef(UNVERIFIED_CONTRACT_ADDRESS),
    verified: null, verification: { status: 'unverified' },
    creation: { method: 'unknown' },
    codeHash: '0x' + '34'.repeat(32), codeSize: 2333, destroyed: false,
    txCount: 12, logCount: 0, firstActivity: tsAt(TIP - 300_000), lastActivity: tsAt(TIP - 300_000),
  },
  {
    address: PROXY_CONTRACT_ADDRESS, account: evmContractRef(PROXY_CONTRACT_ADDRESS),
    verified: { status: 'verified', name: 'ERC1967Proxy', matchType: 'match' },
    verification: {
      status: 'verified', name: 'ERC1967Proxy', compilerVersion: 'v0.8.19+commit.7dd6d404', matchType: 'match',
      source: 'verified', verifiedAt: tsAt(TIP - 80), abiPresent: true, sourceFileCount: 1, supersededBytecode: false,
    },
    creation: { method: 'create', deployer: A.fox, deployerWhitelisted: true, blockHeight: TIP - 150_000, extrinsicIndex: 1, timestamp: tsAt(TIP - 150_000), txHash: '0x' + '77'.repeat(32) },
    codeHash: '0x' + '56'.repeat(32), codeSize: 733, destroyed: false,
    txCount: 18, logCount: 3, firstActivity: tsAt(TIP - 150_000), lastActivity: tsAt(TIP - 200),
  },
]

// The verified contract's lazy artifacts (Code/Read sub-tabs); unverified
// addresses fall through to the harness 404 exactly like the real API.
const MOCK_CONTRACT_ABI = {
  address: VERIFIED_CONTRACT_ADDRESS,
  abi: [
    { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ name: '', type: 'uint256' }] },
    { type: 'function', name: 'totalSupply', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint256' }] },
    { type: 'function', name: 'symbol', stateMutability: 'pure', inputs: [], outputs: [{ name: '', type: 'string' }] },
    { type: 'function', name: 'transfer', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [{ name: '', type: 'bool' }] },
    { type: 'function', name: 'deposit', stateMutability: 'payable', inputs: [], outputs: [] },
    { type: 'event', name: 'Transfer', inputs: [] },
  ],
  source: 'verified',
  contractName: 'GhoToken',
}
// The proxy's own verified ABI, deliberately function-free — the shape that
// forces Read/Write through the implementation.
const MOCK_PROXY_ABI = {
  address: PROXY_CONTRACT_ADDRESS,
  abi: [
    { type: 'constructor', stateMutability: 'payable', inputs: [{ name: '_logic', type: 'address' }, { name: '_data', type: 'bytes' }] },
    { type: 'event', name: 'Upgraded', inputs: [{ name: 'implementation', type: 'address', indexed: true }] },
    { type: 'fallback', stateMutability: 'payable' },
    { type: 'receive', stateMutability: 'payable' },
  ],
  source: 'verified',
  contractName: 'ERC1967Proxy',
}
const MOCK_CONTRACT_SOURCES = {
  address: VERIFIED_CONTRACT_ADDRESS,
  files: [
    { path: 'src/GhoToken.sol', content: '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.10;\n\ncontract GhoToken {\n  uint256 public totalSupply;\n}\n' },
    { path: 'src/lib/Math.sol', content: 'library Math { function min(uint256 a, uint256 b) internal pure returns (uint256) { return a < b ? a : b; } }\n' },
  ],
  compiler: { version: 'v0.8.10+commit.fc410830', evmVersion: 'london', optimizerEnabled: true, optimizerRuns: 200, constructorArguments: '0xabcd', settings: null },
}

export function mockContractByAddress(address: string): ContractInfo | undefined {
  const lc = address.toLowerCase()
  return MOCK_CONTRACTS.find(c => c.address === lc || c.account.accountId === lc)
}

function buildContracts(offset: number, limit: number, sort: string): ContractsPage {
  const rows = MOCK_CONTRACTS
  const created = (c: ContractInfo) => c.creation.blockHeight ?? -1
  const sorted = [...rows].sort((a, b) => {
    if (sort === 'txs') return b.txCount - a.txCount || (a.address < b.address ? -1 : 1)
    if (sort === 'logs') return b.logCount - a.logCount || (a.address < b.address ? -1 : 1)
    if (sort === 'active') return (b.lastActivity ?? '').localeCompare(a.lastActivity ?? '') || (a.address < b.address ? -1 : 1)
    return created(b) - created(a) || (a.address < b.address ? -1 : 1)
  })
  return { contracts: sorted.slice(offset, offset + limit), total: sorted.length }
}

// Contract-tab activity views. The verified contract's rows carry decoded
// method chips and named events (with one selector-only and one raw row per
// cycle so the fallbacks stay exercised); an unverified contract gets bare
// selectors and topics. Unknown addresses fall through to the harness 404.
const MOCK_CONTRACT_TX_TOTAL = 60
function buildContractTransactions(address: string, offset: number, limit: number): ContractTransactionsPage | undefined {
  const c = mockContractByAddress(address)
  if (!c) return undefined
  const verified = !!c.verified
  const rows = Array.from({ length: Math.max(0, Math.min(limit, MOCK_CONTRACT_TX_TOTAL - offset)) }, (_, k) => {
    const n = offset + k
    const r = rng(n * 13 + 7)
    const height = TIP - 40 - n * 7
    return {
      blockHeight: height, extrinsicIndex: 2, timestamp: tsAt(height), txHash: hx(n * 11 + 3, 64),
      from: ACCS[Math.floor(r() * ACCS.length)], success: r() > 0.1,
      method: !verified ? { selector: '0x12345678', name: null, signature: null }
        : n % 5 === 4 ? { selector: '0xdeadbeef', name: null, signature: null }
          : { selector: '0xa9059cbb', name: 'transfer', signature: 'transfer(address,uint256)' },
    }
  })
  return { transactions: rows, total: MOCK_CONTRACT_TX_TOTAL }
}

const MOCK_CONTRACT_EVENT_TOTAL = 40
function buildContractEvents(address: string, offset: number, limit: number): ContractEventsPage | undefined {
  const c = mockContractByAddress(address)
  if (!c) return undefined
  const verified = !!c.verified
  const rows: ContractEventRow[] = Array.from({ length: Math.max(0, Math.min(limit, MOCK_CONTRACT_EVENT_TOTAL - offset)) }, (_, k) => {
    const n = offset + k
    const height = TIP - 45 - n * 9
    const base = {
      blockHeight: height, eventIndex: 4, extrinsicIndex: 2, timestamp: tsAt(height),
      topics: [TRANSFER_TOPIC0, `0x${evmWord(EVM_CALLER)}`, `0x${evmWord(evmTransferTo(height, 4))}`],
      data: `0x${evmWord('f4240')}`,
    }
    if (verified && n % 3 === 0) return { ...base, name: 'Transfer', decodedBy: 'verified-abi' as const, evmDecoded: evmTransferLogDecode(height, 4, 12.5) }
    if (n % 3 === 1) return { ...base, name: 'Borrow', decodedBy: 'ingest' as const, args: { reserve: c.address, user: EVM_CALLER, amount: raw(12.5, 18) } }
    return { ...base, name: null, topics: [hx(n * 5 + 1, 64)], data: `0x${evmWord('1234')}` }
  })
  return { events: rows, total: MOCK_CONTRACT_EVENT_TOTAL }
}

// The accounts directory, folded under a VIEWER's own tags too — the mock's
// analogue of userListService.directoryFoldFor + accountsPage's viewer-fold
// grouping. Walks tagMap.lists in priority order exactly like resolveTag()
// (userTags.ts) does client-side, but over buildAccounts's own already
// system-tag-grouped rows: the 'system' slot wins a row that already carries
// a system tag (never overridden), and the first list ahead of it whose tag
// contains the row's account wins otherwise — summed exactly like a system
// tag's own group, not fetched from a separate aggregate.
//
// Known, deliberate divergence from the real SQL: this operates on
// buildAccounts's OWN already-grouped TopAccountRow[] and folds by
// `listId:tagId` alone. It has no notion of the real query's `label_id` —
// the per-account system-tag id the `grouped` CTE ALSO groups by (see
// accountsPage's `labelIdSql`) — so it cannot reproduce a real regression
// where a single user tag holds both a system-tagged and a system-tagless
// account and the SQL's grouping splits it in two. That regression is
// covered at the API level instead (accountsViewerFold.test.ts), where the
// real grouping expressions are exercised; this mock only has to give the
// e2e suite deterministic, plausible fold ROWS to assert rendering against.
export function buildAccountsForViewer(tagMap: TagMapResponse | null, offset: number, limit: number, sort: string): AccountsPage {
  if (!tagMap) return buildAccounts(offset, limit, sort)
  const { rows } = buildAccounts(0, 1000, sort)
  const winnerFor = (row: TopAccountRow) => {
    if (!row.account) return null   // already a system-tag group row — never re-folds
    for (const lib of tagMap.lists) {
      if (lib.listId === 'system') { if (row.account.tag) return null; continue }
      const tag = lib.tags.find(t => t.members.includes(row.account!.accountId))
      if (tag) return { tagId: tag.tagId, listId: lib.listId, name: tag.name, color: tag.color, icon: tag.icon, memberCount: tag.members.length }
    }
    return null
  }
  const groups = new Map<string, TopAccountRow>()
  const out: TopAccountRow[] = []
  for (const row of rows) {
    const winner = winnerFor(row)
    if (!winner) { out.push(row); continue }
    const key = `${winner.listId}:${winner.tagId}`
    const existing = groups.get(key)
    if (existing) {
      existing.portfolioUsd += row.portfolioUsd
      if (row.suppliedUsd) existing.suppliedUsd = (existing.suppliedUsd ?? 0) + row.suppliedUsd
      if (row.borrowedUsd) existing.borrowedUsd = (existing.borrowedUsd ?? 0) + row.borrowedUsd
      if (row.tradingVolumeUsd) existing.tradingVolumeUsd = (existing.tradingVolumeUsd ?? 0) + row.tradingVolumeUsd
      if (row.liquidationVolumeUsd) existing.liquidationVolumeUsd = (existing.liquidationVolumeUsd ?? 0) + row.liquidationVolumeUsd
      continue
    }
    const grouped: TopAccountRow = {
      ...row, account: null, identity: winner.name,
      tag: { tagId: winner.tagId, name: winner.name, color: winner.color, icon: winner.icon, memberCount: winner.memberCount, userTagId: winner.tagId, listId: winner.listId },
    }
    groups.set(key, grouped)
    out.push(grouped)
  }
  const sorted = sortAccountRows(out, sort)
  return { rows: sorted.slice(offset, offset + limit), total: sorted.length }
}
// Deterministic HDX lock/reserve breakdown for a balance of `bal` tokens (free =
// 92%, reserved = 8%, matching the mock balance split): overlapping vesting /
// governance / staking / GIGAHDX locks, a binding unlock timeline whose slices
// sum exactly to `frozen`, and reserve components that deliberately cover only
// part of `reserved` so the "other" remainder row is exercised.
function hdxBreakdown(bal: number, dec: number): Pick<AddressBalance, 'frozen' | 'breakdown' | 'timeline'> {
  const f = (x: number) => raw(bal * x, dec)
  // Unlock `until` dates anchor to WALL-CLOCK now, not MOCK_NOW_MS: the panel
  // renders them relative to the real Date.now(), so a fixed anchor would make
  // the "in Nd" text drift and eventually flip to "now" as real time overtakes
  // it. Anchoring to now keeps the relative display (what tests assert) stable.
  const inDays = (n: number) => tsMs(Date.now() + n * 86400e3)
  return {
    frozen: f(0.566), // the binding lock envelope across the overlapping locks
    breakdown: [
      { kind: 'lock', source: 'vesting', amount: f(0.506), claimable: f(0.138) },
      { kind: 'lock', source: 'vote', amount: f(0.414) },
      { kind: 'lock', source: 'staking', amount: f(0.276) },
      { kind: 'lock', source: 'gigahdx', amount: f(0.166) },
      { kind: 'reserve', source: 'dca', amount: f(0.03) },
      { kind: 'deposit', source: 'identity', amount: f(0.012) },
      { kind: 'deposit', source: 'multisig', amount: f(0.008) },
    ],
    // when · how much · why (act-now semantics) — sums to frozen
    // (0.08+0.055+0.1+0.09+0.211+0.03 = 0.566)
    timeline: [
      { state: 'releasable', cause: 'staking', amount: f(0.08) },
      { state: 'scheduled', cause: 'gigahdx', amount: f(0.055), until: inDays(21) },
      { state: 'scheduled', cause: 'gigahdx', amount: f(0.1), until: inDays(28), conditional: true },
      { state: 'scheduled', cause: 'vote', amount: f(0.09), until: inDays(36) },
      { state: 'scheduled', cause: 'vesting', amount: f(0.211), until: inDays(230), linear: true },
      { state: 'active', cause: 'vote', amount: f(0.03) },
    ],
  }
}

function buildAddress(accountId: string): AddressDetail {
  // A contract address gets the contract's own account ref (and the `contract`
  // field below), so its account page grows the Contract tab; everything else
  // keeps the fox fallback.
  const contract = mockContractByAddress(accountId)
  const a = contract?.account ?? ACCS.find(x => x.accountId === accountId || x.address.toLowerCase() === accountId.toLowerCase()) ?? A.fox
  const r = rng(a.accountId.length * 17)
  const priced = ASSETS.filter((_, i) => (r() > 0.4) || i < 2).slice(0, 6).map(as => {
    const bal = +(r() * (as.price > 1000 ? 3 : as.price > 1 ? 6000 : 2_000_000)).toFixed(4)
    return {
      asset: aref(as), total: raw(bal, as.decimals), free: raw(bal * 0.92, as.decimals), reserved: raw(bal * 0.08, as.decimals), lastBlock: TIP - Math.floor(r() * 40000), valueUsd: bal * as.price,
      // HDX carries the full lock breakdown; DOT shows the single-component
      // shape (an OTC order reserve) for a non-native asset.
      ...(as.assetId === 0 ? hdxBreakdown(bal, as.decimals) : {}),
      ...(as.assetId === 5 ? { breakdown: [{ kind: 'reserve' as const, source: 'otc', amount: raw(bal * 0.08, as.decimals) }] } : {}),
    }
  }).sort((x, y) => (y.valueUsd ?? 0) - (x.valueUsd ?? 0))
  // The fox additionally holds one asset with no market price, so the "without a
  // market price" rows beneath the treemap are exercised.
  const unpricedHoldings: AddressBalance[] = a === A.fox
    ? [{ asset: { assetId: 424242, symbol: 'MYST', name: 'Mystery Token', decimals: 12, parachainId: null }, total: raw(150_000, 12), free: raw(150_000, 12), reserved: '0', lastBlock: TIP - 5000, valueUsd: null }]
    : []
  // The owl carries a long tail of small holdings (no market history), so its
  // treemap folds them into an "Other" tile — the fixture for the Other/no-history
  // hover behaviour. Two constraints set the values: each holding stays under the
  // per-asset fold threshold (0.8% of the portfolio) so none earns its own tile,
  // and the tail SUMS to a few percent so the folded tile is big enough to draw —
  // a tail of true cents folds into a sub-pixel sliver, which the map drops and
  // recovers as chips instead, and then there is no Other tile to hover.
  const dustHoldings: AddressBalance[] = a === A.owl
    ? Array.from({ length: 12 }, (_, i) => ({
        asset: { assetId: 700001 + i, symbol: `DUST${i + 1}`, name: `Dust asset ${i + 1}`, decimals: 12, parachainId: null },
        total: raw(100 + i * 7, 12), free: raw(100 + i * 7, 12), reserved: '0', lastBlock: TIP - 100 * i, valueUsd: 700 + i * 10,
      }))
    : []
  const balances = [...priced, ...unpricedHoldings, ...dustHoldings]
  const portfolioUsd = balances.reduce((s, b) => s + (b.valueUsd ?? 0), 0)
  const isEvm = a.address.startsWith('0x')
  const mm = mmFor(a.accountId.length * 7)
  const hasMm = mm.supply > 0 && (a === A.krakenEvm || a === A.fox || a === A.binance)
  const boundEvm = !isEvm && hasMm ? `0x${a.accountId.slice(2, 42)}` : null
  return {
    input: a.address, kind: isEvm ? 'evm' : 'ss58', accountId: a.accountId, emoji: a.emoji,
    evmAddress: isEvm ? a.address : null,
    ss58: a.address.startsWith('1') || a.address.startsWith('7') ? a.address : '7' + a.accountId.slice(2, 47),
    ss58Polkadot: isEvm ? '1MqRsT3uV4wX5yZ6aB7cD8eF9gH0iJ1kL2mN3pQ4rS5tU6v' : a.address,
    tag: a.tag, identity: a.identity ?? null, relatedAccountIds: [a.accountId],
    aliases: isEvm
      ? [{ accountId: a.accountId, evmAddress: a.address, primaryProfile: a.address, relationship: 'EVMAccounts.Bound', confidence: 100 }]
      : boundEvm
        ? [{ accountId: a.accountId, evmAddress: boundEvm, primaryProfile: `evm:${boundEvm}`, relationship: 'explicit_binding', confidence: 1 }]
        : [],
    balances, portfolioUsd, tradingVolumeUsd: portfolioUsd * (18 + (a.accountId.charCodeAt(5) % 11)), liquidationVolumeUsd: hasMm ? portfolioUsd * 0.11 : undefined,
    activeDcas: [
      { id: 33546, assetIn: aref(assetById.get(0)!), assetOut: aref(assetById.get(10)!), direction: 'Sell', amountPerTrade: raw(60000, 12), totalAmount: raw(1_200_000, 12), filledAmount: raw(480_000, 12), remainingAmount: raw(720_000, 12), executionsDone: 8, period: 180, nextExecutionBlock: TIP + 90, valueUsd: 3080, scheduleBlock: TIP - 40000, scheduleIndex: 2,
        // 60,000 HDX per trade for at least 400 USDT — a ceiling of 150 HDX per USDT.
        limit: { price: '150.000000000000', amount: raw(400, 6), asset: 'out', marketRatio: 1.02 } },
      { id: 30104, assetIn: aref(assetById.get(5)!), assetOut: aref(assetById.get(0)!), direction: 'Sell', amountPerTrade: raw(1.04, 10), totalAmount: '0', filledAmount: raw(101_818, 10), remainingAmount: null, executionsDone: 97902, period: 10, nextExecutionBlock: TIP + 4, valueUsd: 4.6, scheduleBlock: TIP - 500000, scheduleIndex: 3,
        // No absolute bound — this one rides on slippage alone, which the column
        // shows as a dash rather than as a limit of zero.
        limit: null },
    ],
    balanceHistory: [
      ...balances.slice(0, 5).map(heldHistory),
      // A holding the fox has since exited: it has a balance history but no
      // current balance, so it appears only in the "historically held" rows.
      ...(a === A.fox ? [{
        asset: { assetId: 313131, symbol: 'PAST', name: 'Former Holding', decimals: 10, parachainId: null } as AssetRef,
        current: 0,
        points: series(313131, 20, 5000).map((v, i, arr) => ({ ts: tsAt(TIP - (19 - i) * 18000), blockHeight: TIP - (19 - i) * 18000, balance: i >= arr.length - 3 ? 0 : v })),
      }] : []),
    ],
    moneyMarket: hasMm ? [{
      marketKey: 'core', market: 'Money Market', role: 'primary', defiSimSupported: true,
      blockHeight: TIP - 8, timestamp: tsAt(TIP - 8),
      totalCollateralBase: BigInt(Math.round(mm.supply * 1e8)).toString(), totalDebtBase: BigInt(Math.round(mm.debt * 1e8)).toString(),
      availableBorrowsBase: BigInt(Math.round(Math.max(0, mm.supply * 0.78 - mm.debt) * 1e8)).toString(),
      liquidationThreshold: '7800', ltv: '6500',
      healthFactor: mm.debt > 0 ? BigInt(Math.round(mm.hf * 1e18)).toString() : 'inf',
      reserves: [
        { assetId: 1000, symbol: 'HOLLAR', decimals: 18, supplied: '0', debt: raw(mm.debt, 18), suppliedUsd: null, debtUsd: mm.debt, collateral: false },
        { assetId: 43, symbol: 'PRIME', decimals: 6, supplied: raw(mm.supply * 0.6, 6), debt: '0', suppliedUsd: mm.supply * 0.6, debtUsd: null, collateral: true },
        { assetId: 5, symbol: 'DOT', decimals: 10, supplied: raw(mm.supply * 0.4 / 4.44, 10), debt: '0', suppliedUsd: mm.supply * 0.4, debtUsd: null, collateral: true },
      ],
    }, ...((a === A.krakenEvm || a === A.fox) ? [{
      marketKey: 'gigahdx', market: 'GIGAHDX', role: 'supplemental' as const, defiSimSupported: true, stakingBacked: true,
      blockHeight: TIP - 4, timestamp: tsAt(TIP - 4),
      totalCollateralBase: '2400000000000', totalDebtBase: '620000000000', availableBorrowsBase: '540000000000',
      liquidationThreshold: '8000', ltv: '6000', healthFactor: '2380000000000000000',
      reserves: [
        { assetId: 670, symbol: 'stHDX', decimals: 12, supplied: raw(24_000_000, 12), debt: '0', suppliedUsd: 24_000, debtUsd: null, collateral: true },
        { assetId: 1000, symbol: 'HOLLAR', decimals: 18, supplied: '0', debt: raw(6_200, 18), suppliedUsd: null, debtUsd: 6_200, collateral: false },
      ],
    }] : [])] : [],
    portfolioSeries: series(a.accountId.length * 5, 52, portfolioUsd || 1000),
    // Proxy/multisig demo data: the fox is a 2-of-3 multisig controlled-by-proxy
    // account, the owl is one of its signatories, the swan is a pure proxy.
    proxy: a === A.fox ? {
      isPure: null,
      delegates: [{ account: A.owl, proxyType: 'Any', delay: 0 }, { account: A.swan, proxyType: 'Governance', delay: 300 }],
      delegatorOf: [{ account: A.binance, proxyType: 'Transfer', delay: 0 }],
    } : a === A.swan ? {
      isPure: { creator: A.fox, proxyType: 'Any', blockHeight: TIP - 220000, extrinsicIndex: 2, timestamp: tsAt(TIP - 220000) },
      delegates: [{ account: A.fox, proxyType: 'Any', delay: 0 }],
      delegatorOf: [],
    } : null,
    multisig: a === A.fox ? {
      threshold: 2,
      signatories: [A.owl, A.swan, A.binance],
      pending: [{ callHash: '0x25737077ac4eea2d3cc075243902f0d7e8e3a0ea9a39a00e6484121ba5b89aa8', depositor: A.owl, approvals: [A.owl], sinceBlock: TIP - 4200 }],
    } : null,
    multisigMemberships: a === A.owl ? [{ account: A.fox, threshold: 2, signatories: 3 }] : [],
    ...(contract ? { contract } : {}),
  }
}

// A finite, deterministic account/tag activity feed. The detail pagers publish an
// exact row total, so the fixture needs a real end to page to: 137 rows is 6 pages
// of 25 with a partial last one.
const MOCK_ACTIVITY_ROWS = 137
function mockAccountActivity(a: AccountRef, r: () => number): ActivityRow[] {
  return [...accountActivityCycle(a, r), collectiveVoteRowAtHeight(TIP - MOCK_ACTIVITY_ROWS * 90 - 120, a)]
}
// The account feed's own rows, oldest last, with a committee vote appended after
// them: the account/tag feed merges the collective votes the same way the global
// one does, so the account page has to hold one too.
function accountActivityCycle(a: AccountRef, r: () => number): ActivityRow[] {
  return Array.from({ length: MOCK_ACTIVITY_ROWS }, (_, i) => {
    const h = TIP - i * 90 - Math.floor(r() * 30)
    const t = (['trade', 'transfer', 'dca', 'trade'] as const)[Math.floor(r() * 4)]
    const aIn = ASSETS[Math.floor(r() * ASSETS.length)], aOut = ASSETS[Math.floor(r() * ASSETS.length)]
    const amt = +(10 + r() * 4000).toFixed(2)
    const base = { blockHeight: h, timestamp: tsAt(h), extrinsicIndex: 2 + Math.floor(r() * 3), who: a, to: null as AccountRef | null, asset: null as AssetRef | null, assetIn: null as AssetRef | null, assetOut: null as AssetRef | null, amount: null as string | null, amountIn: null as string | null, amountOut: null as string | null, valueUsd: amt * aIn.price, linkBlock: h, linkIndex: 2 }
    if (t === 'transfer') return { ...base, type: t, to: ACCS[Math.floor(r() * ACCS.length)], asset: aref(aIn), amount: raw(amt, aIn.decimals) }
    return { ...base, type: t, assetIn: aref(aIn), assetOut: aref(aOut), amountIn: raw(amt, aIn.decimals), amountOut: raw(amt * aIn.price / aOut.price, aOut.decimals), dca: t === 'dca', ...(t === 'dca' ? { dcaScheduleId: 33546 } : {}) }
  })
}

// The account/tag detail feeds and their exact totals must be two views of ONE set
// of rows, or a pager would offer a page the feed cannot fill. Both go through these.
function accountActivityRows(rawAddress: string): ActivityRow[] {
  const wanted = decodeURIComponent(rawAddress)
  const account = ACCS.find(candidate => candidate.accountId === wanted || candidate.address.toLowerCase() === wanted.toLowerCase()) ?? A.fox
  return mockAccountActivity(account, rng(account.accountId.length * 17))
}
function tagActivityRows(): ActivityRow[] {
  return mockAccountActivity(A.krakenEvm, rng(A.krakenEvm.accountId.length * 17))
}
function filteredMockActivity(rows: ActivityRow[], qs: URLSearchParams): ActivityRow[] {
  const type = qs.get('type') ?? 'all'
  const min = qs.get('min') == null ? null : Number(qs.get('min'))
  return rows
    .filter(row => type === 'all' || row.type === type)
    .filter(row => min == null || (row.valueUsd ?? 0) >= min)
}
// Each tab's total counts the rows ITS feed serves. The extrinsics and events
// fixtures are recency generators without an end, so those two keep a stated length.
function mockListTotal(qs: URLSearchParams, activityRows: () => ActivityRow[]): number {
  switch (qs.get('tab')) {
    case 'activity': return filteredMockActivity(activityRows(), qs).length
    case 'extrinsics': return qs.get('call') || qs.get('result') || qs.get('origin') ? 87 : 1451
    case 'events': return qs.get('event') ? 312 : 26787
    default: return 0
  }
}

/* ---------- HDX dashboard ---------- */
function buildHdx(): HdxDashboard {
  const r = rng(4242)
  const now = MOCK_NOW_MS
  const day = 86_400_000
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10)
  const ts = (ms: number) => new Date(ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '')
  const cohorts: HdxCohort[] = [
    { key: 'whale', label: 'Whale', minPct: 0.1, minHdx: 6_420_000, accounts: 92, totalHdx: 2.5e9 },
    { key: 'dolphin', label: 'Dolphin', minPct: 0.01, minHdx: 642_000, accounts: 456, totalHdx: 9.4e8 },
    { key: 'fish', label: 'Fish', minPct: 0.000001, minHdx: 64, accounts: 25_549, totalHdx: 4.5e8 },
    { key: 'shrimp', label: 'Shrimp', minPct: 0, minHdx: 0, accounts: 34_872, totalHdx: 6.0e5 },
  ]
  const lockTypes: HdxLockType[] = [
    { key: 'vote', label: 'Vote', accounts: 8235, totalHdx: 1.56e9 },
    { key: 'staking', label: 'Staking', accounts: 5117, totalHdx: 1.24e9 },
    { key: 'gigahdx', label: 'GIGAHDX', accounts: 641, totalHdx: 7.97e8 },
    { key: 'vesting', label: 'Vesting', accounts: 118, totalHdx: 5.0e8 },
  ]
  const buckets: HdxUnlockBucket[] = []
  for (let i = 0; i < 8; i++) {
    const from = now + i * 7 * day
    buckets.push({
      label: `W${i + 1}`, fromTs: ts(from), toTs: ts(from + 7 * day),
      gigahdx: Math.round(1.5e6 + r() * 9e6), vesting: Math.round(8.2e6 + r() * 3.2e6), vote: Math.round(9e6 + r() * 4.4e7),
      other: Math.round(2e5 + r() * 1.1e6),
    })
  }
  // Monthly buckets step by calendar month (not 30 days) so no month label repeats.
  const weeklyEnd = now + 8 * 7 * day
  const monthFrom = (i: number) => { const d = new Date(weeklyEnd); d.setUTCMonth(d.getUTCMonth() + i); return d.getTime() }
  for (let i = 0; i < 6; i++) {
    buckets.push({
      label: `M${i + 1}`, fromTs: ts(monthFrom(i)), toTs: ts(monthFrom(i + 1)),
      gigahdx: Math.round(8e6 + r() * 2.6e7), vesting: Math.round(3.4e7 + r() * 8e6), vote: Math.round(2e7 + r() * 8.5e7),
      other: Math.round(9e5 + r() * 3.4e6),
    })
  }
  const daily: HdxDailyFlow[] = Array.from({ length: 60 }, (_, i) => {
    const d = now - (59 - i) * day
    return {
      date: iso(d), buyHdx: Math.round(2e6 + r() * 2.6e7), sellHdx: Math.round(2e6 + r() * 2.4e7),
      buyers: Math.round(120 + r() * 640), sellers: Math.round(110 + r() * 580),
    }
  })
  const weekly = Array.from({ length: 12 }, (_, i) => ({
    weekStart: iso(now - (11 - i) * 7 * day),
    newHolders: Math.round(320 + r() * 620), exitedHolders: Math.round(260 + r() * 520),
  }))
  const MOVER_ACCS = [...ACCS, ...COLLATORS]
  const mover = (i: number, dir: 1 | -1): HdxMover => {
    const big = 3e6 + r() * 4.5e7, small = big * (0.04 + r() * 0.38)
    const boughtHdx = Math.round(dir > 0 ? big : small), soldHdx = Math.round(dir > 0 ? small : big)
    return { account: MOVER_ACCS[i % MOVER_ACCS.length], balanceHdx: Math.round(big * (2 + i)), boughtHdx, soldHdx, netHdx: boughtHdx - soldHdx }
  }
  return {
    price: 0.0046,
    change24h: 0.0231,
    supply: { totalHdx: 6.5e9, protocolHdx: 2.6e9, userHdx: 3.9e9, holders: 60_968 },
    cohorts,
    locks: { types: lockTypes, totalLockedHdx: 2.9e9, lockedPctOfUser: 74.4, vestedUnclaimedHdx: 2.3e8, snapshotAt: ts(now - 3_600_000) },
    unlocks: {
      buckets,
      laterHdx: { gigahdx: 9.2e7, vesting: 1.6e8, vote: 1.4e8, other: 6.1e6 },
      // The leading "now" column, split by lock kind and summing to
      // unlockableNowHdx — the cards read the split, the ribbon the total.
      nowHdx: { gigahdx: 1.2e7, vesting: 2.3e8, vote: 4.28e8, other: 1.4e7 },
      unlockableNowHdx: 6.7e8,
      activeVoteHdx: 7.8e8,
      stakingAnytimeHdx: 1.24e9,
      gigaPending: { count: 12, totalHdx: 1.4e6, nextUnlockTs: ts(now + 2 * day) },
    },
    flows: { daily, dca: { buy: { orders: 46, hdxPerDay: 2.1e6 }, sell: { orders: 13, hdxPerDay: 6.4e5 } } },
    churn: { weekly },
    structure: (() => {
      // Full-era weekly holder structure: ~4 years of Mondays with a slow
      // treasury/tranche drift and deepening HODL bands — deterministic via
      // the shared rng like every other series here.
      const N_WEEKS = 210
      const monday = (i: number) => { const d = new Date(now - (N_WEEKS - 1 - i) * 7 * day); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return iso(d.getTime()) }
      const weeks = Array.from({ length: N_WEEKS }, (_, i) => monday(i))
      const grow = (from: number, to: number, jitter: number) =>
        Array.from({ length: N_WEEKS }, (_, i) => Math.round(from + (to - from) * (i / (N_WEEKS - 1)) + (r() - 0.5) * jitter))
      return {
        weeks,
        ownership: {
          treasury: grow(2.3e9, 2.1e9, 4e7),
          protocol: grow(1e6, 3.1e8, 8e6),
          kraken: grow(0, 2.4e8, 6e6).map((v, i) => (i < 30 ? 0 : v)), // pre-listing gap
          top10: grow(1.5e9, 1.05e9, 3e7),
          top11to100: grow(1.4e9, 1.3e9, 3e7),
          top101to1000: grow(8e8, 9.6e8, 2e7),
          rest: grow(3e8, 4.4e8, 1e7),
        },
        effectiveHolders: grow(38, 85, 4),
        hodl: {
          under3m: grow(9e8, 1e8, 3e7),
          m3to12: grow(6e8, 1.7e8, 2e7),
          y1to2: grow(1e8, 7.7e8, 2e7),
          over2y: grow(0, 2.66e9, 4e7).map((v, i) => (i < 20 ? 0 : v)),
        },
        backfilledAllocationHdx: 1.999e9,
        trends: (() => {
          // ~4 years of month starts; series start at staggered offsets like
          // the real data (staking from month 14, buybacks from month 27, …).
          const N = 50
          const monthStart = (i: number) => { const d = new Date(now); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - (N - 1 - i)); return iso(d.getTime()).slice(0, 8) + '01' }
          const months = Array.from({ length: N }, (_, i) => monthStart(i))
          const ramp = (from: number, to: number, startAt: number, jitter = 0) =>
            months.map((_, i) => (i < startAt ? null : Math.round(from + (to - from) * ((i - startAt) / Math.max(1, N - 1 - startAt)) + (r() - 0.5) * jitter)))
          const stakedClassic = ramp(5e8, 2.0e9, 14, 4e7).map((v, i) => (i >= N - 2 ? 8.3e8 : v))
          const stakedGiga = months.map((_, i) => (i < N - 2 ? null : i === N - 2 ? 1.0e9 : 1.28e9))
          return {
            months,
            stakedClassic,
            stakedGiga,
            liquidFloat: ramp(3.9e9, 1.6e9, 0, 5e7),
            realizedPrice: months.map((_, i) => (i < 9 ? null : +(0.005 + 0.004 * Math.min(1, (i - 9) / 18)).toFixed(4))),
            marketPrice: months.map((_, i) => (i < 9 ? null : +(0.009 + 0.009 * Math.sin(i / 5) * (r() * 0.4 + 0.6)).toFixed(4))),
            top100Share: ramp(70, 64, 0, 2).map(v => (v != null ? +v.toFixed(1) : null)),
            krakenHdx: ramp(2.1e8, 2.4e8, 6, 1e7).map((v, i) => (v != null && i > 20 ? Math.round(4.8e8 - (i - 20) * 8e6) : v)),
            buybackHdx: ramp(1.8e7, 4.86e8, 27, 0),
            traders: ramp(400, 550, 6, 120).map((v, i) => (v != null && i > 28 && i < 44 ? Math.round(3000 - (i - 28) * 150) : v)),
            gov: {
              quarters: Array.from({ length: 17 }, (_, i) => { const d = new Date(Date.UTC(2022, 6 + i * 3, 1)); return d.toISOString().slice(0, 10) }),
              capital: Array.from({ length: 17 }, (_, i) => Math.round(2e6 + i * 7e7 + r() * 1e8)),
              voters: Array.from({ length: 17 }, (_, i) => Math.round(18 + i * 60 + r() * 300)),
            },
          }
        })(),
      }
    })(),
    topMovers: {
      accumulators: Array.from({ length: 6 }, (_, i) => mover(i, 1)).sort((a, b) => b.netHdx - a.netHdx),
      distributors: Array.from({ length: 6 }, (_, i) => mover(i + 3, -1)).sort((a, b) => a.netHdx - b.netHdx),
    },
    gigaLiquidations: {
      currentPrice: 0.0218,
      points: Array.from({ length: 40 }, (_, i) => {
        const r = rng(i * 17 + 3)
        // liq prices between −85% and −5% of spot, size skewed to a few whales
        const price = 0.0218 * (0.15 + 0.8 * (i / 39))
        return { price, stHdx: Math.round(2_800_000 * (r() < 0.12 ? 4 : 1) * (0.2 + r())) }
      }),
    },
    gigaMarket: [
      { asset: { assetId: 670, symbol: 'stHDX', name: 'Staked HDX', decimals: 12, parachainId: null }, supplied: 48_200_000, suppliedUsd: 1_052_688, debt: 0, debtUsd: 0, suppliers: 412, borrowers: 0 },
      { asset: { assetId: 1000, symbol: 'HOLLAR', name: 'Hollar', decimals: 18, parachainId: null }, supplied: 310_000, suppliedUsd: 310_310, debt: 264_500, debtUsd: 264_764, suppliers: 58, borrowers: 187 },
    ],
  }
}

/* ---------- HOLLAR dashboard ----------
   Fully deterministic (no Date.now()/Math.random()) — every value is derived
   from a fixed anchor timestamp + index-based formulas, so render tests can
   assert exact numbers instead of "close enough" ranges. */
const HOLLAR_MOCK_ANCHOR = Date.parse('2026-07-10T00:00:00.000Z')
// The Security page: one fuse per rate-limited asset, one Omnipool row per
// listed asset, and a live lockdown so the grid's tripped state is exercised.
// The oracle watch (/explorer/oracles/watch): one asset out of its usual range, one that
// sits far off for good, one too new to judge, and one feed jumping back and forth.
function buildOracleWatch(): OracleWatch {
  const at = (minutes: number) => new Date(MOCK_NOW_MS - minutes * 60_000).toISOString()
  const asset = (assetId: number, symbol: string) => ({ assetId, symbol, name: symbol, decimals: 6, parachainId: null })
  const row = (assetId: number, symbol: string, deviationPct: number, usualPct: number | null, bandPct: number | null): OracleWatch['deviations'][number] => ({
    id: `core:${assetId}`, market: 'core', asset: asset(assetId, symbol), name: symbol, feedId: null,
    oraclePrice: 1 + deviationPct / 100, marketPrice: 1, totalPct: deviationPct, deviationPct, base: null, comparedWith: null, usualPct, bandPct, episode: null,
  })
  const calm = { pathPct: 0, netPct: 0, jitterPct: 0, turns: 0 }
  const swing = { pathPct: 2.41, netPct: 0.08, jitterPct: 2.33, turns: 9 }
  return {
    asOf: at(1), block: 12_848_600,
    deviations: [
      { ...row(43, 'PRIME', -3.07, -0.06, 0.3), episode: { side: 'below', startedAt: at(35), peakPct: -3.07, peakDistancePct: 3.01 } },
      row(46, 'apyUSD', 0.75, 1.21, 0.6), { ...row(15, 'vDOT', 0.11, 0.08, 0.3), base: asset(5, 'DOT') }, row(5, 'DOT', 0.12, -0.08, 1.17), row(34, 'ETH', -0.03, -0.06, 1.09), row(90, 'NEW', 0.02, null, null),
    ],
    jitter: [
      { feedId: '0x6cbd8df652030000000000000000000000000000', label: 'EUR/USD', assets: [], now: swing, episode: { startedAt: at(140), peakPct: 2.33, peak: swing } },
      { feedId: '0x88b8192464ee0000000000000000000000000000', label: 'USDC/USD', assets: [], now: calm, episode: null },
    ],
    silence: [
      { feedId: '0x09221057cf7e0000000000000000000000000000', label: 'PRIME/USD', usedBy: [asset(43, 'PRIME')], updatedAt: at(5000), longestGapSec: 6840, silent: true },
      { feedId: '0x88b8192464ee0000000000000000000000000000', label: 'USDC/USD', usedBy: [asset(22, 'USDC')], updatedAt: at(300), longestGapSec: 86_400, silent: false },
    ],
    senders: [
      { account: evmContractRef('0x1111111111111111111111111111111111111111'), feeds: ['DOT/USD', 'ETH/USD', 'SOL/USD'], asset: asset(20, 'WETH'), balance: 0.000545, dailySpend: 0.000532, daysLeft: 1.02, low: true },
      { account: evmContractRef('0x2222222222222222222222222222222222222222'), feeds: ['PRIME/USD'], asset: asset(20, 'WETH'), balance: 0.02, dailySpend: 0.0002, daysLeft: 100, low: false },
    ],
    unchecked: [asset(816, 'SIGIL')],
    recent: [
      { kind: 'deviation', id: 'core:43', market: 'core', asset: asset(43, 'PRIME'), name: 'PRIME', side: 'below', peakPct: -3.07, usualPct: -0.06, bandPct: 0.3, startedAt: at(35), endedAt: null },
      { kind: 'jitter', feedId: '0x6cbd8df652030000000000000000000000000000', label: 'EUR/USD', peakPct: 2.33, startedAt: at(140), endedAt: null },
      { kind: 'deviation', id: 'core:1001356', market: 'core', asset: asset(1001356, 'SPY'), name: 'SPY', side: 'above', peakPct: 8.5, usualPct: 0.63, bandPct: 4.51, startedAt: at(4000), endedAt: at(3700) },
    ],
    rules: { minBandPct: 0.3, holdMinutes: 5, rangeDays: 7, jitterPct: 0.5, jitterHours: 3, jitterTurns: 4, gasDays: 2 },
  }
}
// The withdraw limit's breakdown (/explorer/security/withdraw-limit): a few
// contributions of every kind on both sides, one approximate and one unexplained,
// whose remaining amounts sum to the dashboard's `used` above. Filtered and paged as
// the API does.
const WL_HDX_USD = 0.0047
function wlRow(i: number, over: Partial<WithdrawBreakdownRow>): WithdrawBreakdownRow {
  const h = TIP - 40 * (i + 1)
  return {
    blockHeight: h, timestamp: tsAt(h), kind: 'xcm-out', direction: 'out', account: A.fox, asset: aref(assetById.get(5)!), amount: raw(1_000, 10),
    operations: 1, counterparty: null, bridge: null, call: null, extrinsicIndex: 2, eventIndex: 7,
    link: { kind: 'extrinsic', id: `${h}-2` }, valueHdx: 0, valueUsd: 0, remainingHdx: 0, remainingUsd: 0, exact: true, ...over,
  }
}
const WL_ROWS: WithdrawBreakdownRow[] = [
  wlRow(0, { kind: 'xcm-out', counterparty: 'AssetHub', link: { kind: 'activity', slug: 'cross-chain', id: `${TIP - 40}-e7` }, valueHdx: 30_000_000, remainingHdx: 28_000_000 }),
  wlRow(1, { kind: 'extrinsic', account: A.owl, bridge: 'Wormhole', counterparty: 'Ethereum', call: 'Utility.batch_all', asset: aref(assetById.get(22)!), amount: raw(90_000, 6), valueHdx: 20_000_000, remainingHdx: 16_000_000, link: { kind: 'activity', slug: 'cross-chain', id: `${TIP - 80}-e17` } }),
  wlRow(2, { kind: 'xcm-in', direction: 'in', account: A.swan, counterparty: 'Moonbeam', extrinsicIndex: null, eventIndex: 1, valueHdx: -4_000_000, remainingHdx: -1_280_994.5, exact: false, link: { kind: 'activity', slug: 'cross-chain', id: `${TIP - 120}-e1` } }),
  wlRow(3, { kind: 'evm', direction: 'in', account: A.owl, bridge: 'Wormhole', counterparty: 'Base', asset: aref(assetById.get(22)!), amount: raw(1_000, 6), valueHdx: -1_000_000, remainingHdx: -900_000 }),
  wlRow(4, { kind: 'fee', direction: 'in', account: A.fox, valueHdx: -2, remainingHdx: -1.5 }),
  wlRow(5, { kind: 'unexplained', direction: 'out', account: null, asset: null, amount: null, operations: 0, extrinsicIndex: null, eventIndex: null, exact: false, link: { kind: 'block', height: TIP - 240 }, valueHdx: 1_000, remainingHdx: 1_000 }),
].map(r => ({ ...r, valueUsd: r.valueHdx * WL_HDX_USD, remainingUsd: r.remainingHdx * WL_HDX_USD }))
export function buildWithdrawBreakdown(qs: URLSearchParams = new URLSearchParams()): WithdrawBreakdownReady {
  const dir = qs.get('dir') ?? 'all', kind = qs.get('kind') ?? 'transfers', sort = qs.get('sort') ?? 'remaining'
  const offset = Number(qs.get('offset') ?? 0), limit = Number(qs.get('limit') ?? 25)
  let rows = WL_ROWS.filter(r => (kind === 'all' || (kind === 'fees') === (r.kind === 'fee')) && (dir === 'all' || r.direction === dir))
  rows = sort === 'time' ? [...rows].sort((a, b) => b.blockHeight - a.blockHeight) : [...rows].sort((a, b) => Math.abs(b.remainingHdx) - Math.abs(a.remainingHdx))
  const sum = (pick: (r: WithdrawBreakdownRow) => boolean) => WL_ROWS.filter(pick).reduce((t, r) => t + Math.abs(r.remainingHdx), 0)
  const outflowHdx = sum(r => r.remainingHdx > 0), inflowHdx = sum(r => r.remainingHdx < 0)
  const side = (pos: boolean) => {
    const by = new Map<string, { account: NonNullable<WithdrawBreakdownRow['account']>; v: number; n: number }>()
    for (const r of WL_ROWS) {
      if (!r.account || (r.remainingHdx > 0) !== pos) continue
      const e = by.get(r.account.accountId) ?? { account: r.account, v: 0, n: 0 }
      e.v += Math.abs(r.remainingHdx); e.n += 1
      by.set(r.account.accountId, e)
    }
    const total = pos ? outflowHdx : inflowHdx
    return [...by.values()].sort((a, b) => b.v - a.v).map(e => ({ account: e.account, remainingHdx: e.v, remainingUsd: e.v * WL_HDX_USD, sharePct: Math.round((e.v / total) * 1e6) / 1e4, contributions: e.n }))
  }
  return {
    status: 'ready', generation: 7, asOfBlock: TIP + 1, asOfTimestamp: tsAt(TIP + 1).replace(' ', 'T') + 'Z',
    valueHdx: 41_820_004, valueRaw: '41820004000000000000', storedHdx: 41_900_000, lastCreditedMs: Date.parse(tsAt(TIP) + 'Z'),
    limitHdx: 1_000_000_000, windowMs: 21_600_000, usagePct: 4.18, lockedDown: false,
    span: { fromBlock: TIP - 30_000, fromTimestampMs: Date.parse(tsAt(TIP - 30_000) + 'Z'), startKind: 'zero', changes: 1_234, openingHdx: 0, openingFactorPct: 0.4 },
    totals: { outflowHdx, inflowHdx, feesHdx: 1.5, unexplainedHdx: 1_000, roundingHdx: -6.7e-10, exactPct: 72.5 },
    hdxUsd: WL_HDX_USD,
    accounts: { outflow: side(true), inflow: side(false) },
    rows: rows.slice(offset, offset + limit), total: rows.length, offset, limit,
  }
}

function buildSecurity(): SecurityDashboard {
  const limited: [number, number][] = [[5, 5_000_000], [10, 5_000_000], [22, 5_000_000], [15, 1_500_000], [19, 0.5], [20, 17], [16, 500_000]]
  // Deliberately varied loads so the grid shows a cold, a warm, a hot and a
  // tripped fuse — the four states the gauge has to tell apart.
  const load: Record<number, number> = { 5: 0, 10: 2.94, 22: 52.4, 15: 81.7, 19: 0, 20: 0, 16: 100 }
  const fuses: SecurityFuse[] = limited.map(([assetId, limit]) => {
    const a = assetById.get(assetId)!
    const pct = load[assetId] ?? 0
    const locked = assetId === 16
    const status: SecurityFuse['status'] = locked ? 'locked' : assetId === 19 ? 'expired' : assetId === 20 ? 'unarmed' : 'active'
    return {
      asset: aref(a), status,
      limit: raw(limit, a.decimals),
      used: raw((limit * pct) / 100, a.decimals),
      headroom: raw((limit * (100 - pct)) / 100, a.decimals),
      usagePct: locked ? 100 : pct,
      untilBlock: locked ? TIP + 9_400 : null,
      periodEndBlock: locked ? null : TIP + 4_200,
      category: assetId === 0 ? 'local' : 'external',
      lockdownCount: assetId === 16 ? 3 : assetId === 22 ? 1 : 0,
    }
  })
  // The API serves fuses worst-first (usage, then trip history, then symbol) and
  // both the grid and the table render in the order given, so the mock sorts the
  // same way rather than leaving the order to its own asset list.
  fuses.sort((a, b) => b.usagePct - a.usagePct || b.lockdownCount - a.lockdownCount || a.asset.symbol.localeCompare(b.asset.symbol))

  const perBlock: SecurityPerBlockRow[] = [0, 5, 10, 15, 19, 20].map((assetId, i) => {
    const a = assetById.get(assetId)!
    const reserve = 1_000_000 / (i + 1)
    return {
      asset: aref(a), reserve: raw(reserve, a.decimals), reserveUsd: reserve * a.price,
      tradeLimitPct: 50, tradeAllowance: raw(reserve / 2, a.decimals), tradeAllowanceUsd: (reserve / 2) * a.price,
      addLimitPct: assetId === 5 ? null : 5, addAllowance: assetId === 5 ? null : raw(reserve / 20, a.decimals),
      removeLimitPct: 5, removeAllowance: raw(reserve / 20, a.decimals),
      overridden: assetId === 5,
      peakBlockNet: raw(reserve / 90, a.decimals), peakBlockHeight: TIP - 500 * (i + 1),
      peakPressurePct: 100 / 45, tradable: ['Sell', 'Buy', 'Add liquidity', 'Remove liquidity'],
    }
  })
  return {
    head: { blockHeight: TIP, blockTimestamp: tsAt(TIP) },
    chainAsOf: tsAt(TIP).replace(' ', 'T') + 'Z',
    chainBlock: TIP + 1,
    withdraw: {
      configured: true, limit: 1_000_000_000, used: 41_820_004, limitUsd: 9_399_000, usedUsd: 393_066, usagePct: 4.18,
      windowMs: 21_600_000, lastCreditedMs: Date.parse(tsAt(TIP) + 'Z'), lockdownUntilMs: null,
      armedAt: { blockHeight: TIP - 900_000, blockTimestamp: tsAt(TIP - 900_000) },
      everTripped: false,
      egressAccounts: [
        { account: A.treasury, chain: 'AssetHub' },
        { account: A.owl, chain: 'Moonbeam' },
      ],
      localAssets: [aref(assetById.get(0)!)], externalAssetCount: 56,
    },
    fuses: {
      periodBlocks: 14_400, rows: fuses, lockedCount: 1, frozenCount: 0, lockdownTotal: 26, releaseTotal: 108,
      lockdowns: [16, 22, 5, 10, 15, 19, 20, 16, 22, 5, 10, 15].map((assetId, i) => ({
        asset: aref(assetById.get(assetId)!),
        blockHeight: TIP - 20_000 * (i + 1), blockTimestamp: tsAt(TIP - 20_000 * (i + 1)),
        untilBlock: TIP - 20_000 * (i + 1) + 14_400,
        liftedAtBlock: i === 0 ? null : TIP - 20_000 * (i + 1) + 2_000,
        liftedAtTimestamp: i === 0 ? null : tsAt(TIP - 20_000 * (i + 1) + 2_000),
        liftedEarly: i === 0 ? null : i === 1,
        extrinsicIndex: i === 2 ? 3 : null,
      })),
    },
    perBlock: { defaultTradePct: 50, defaultAddPct: 5, defaultRemovePct: 5, rows: perBlock, peakWindowDays: 30 },
    trips: {
      total: 438, enforcementTotal: 431, directTotal: 253, nestedTotal: 185,
      byError: [
        { name: 'MaxLiquidityLimitPerBlockReached', count: 430, enforcement: true },
        { name: 'AssetInLockdown', count: 1, enforcement: true },
        { name: 'InvalidAmount', count: 7, enforcement: false },
      ],
      byYear: [{ year: 2023, count: 38 }, { year: 2024, count: 94 }, { year: 2025, count: 161 }, { year: 2026, count: 138 }],
      recent: [0, 1, 2].map(i => ({
        blockHeight: TIP - 700 * (i + 1), blockTimestamp: tsAt(TIP - 700 * (i + 1)),
        extrinsicId: `${TIP - 700 * (i + 1)}-${i + 2}`,
        callName: i === 0 ? 'Omnipool.remove_liquidity' : 'Utility.batch_all',
        errorName: 'MaxLiquidityLimitPerBlockReached', account: ACCS[i],
      })),
    },
    freezes: {
      paused: [
        { pallet: 'PolkadotXcm', call: 'claim_assets', pausedAtBlock: TIP - 8_000, pausedAtTimestamp: tsAt(TIP - 8_000), extrinsicIndex: 3, orphaned: false },
        { pallet: 'Elections', call: 'vote', pausedAtBlock: TIP - 900_000, pausedAtTimestamp: tsAt(TIP - 900_000), extrinsicIndex: 2, orphaned: true },
      ],
      hubTradability: ['Sell'],
      omnipool: [{ asset: aref(assetById.get(16)!), poolId: null, bits: 8, flags: ['Remove liquidity'] }],
      omnipoolAssetCount: 19,
      delisted: [{ asset: aref(assetById.get(19)!), poolId: null, bits: 0, flags: ['Frozen'] }],
      stableswap: [{ asset: aref(assetById.get(15)!), poolId: 690, bits: 11, flags: ['Sell', 'Buy', 'Remove liquidity'] }],
    },
    risk: {
      windowDays: 30,
      markets: [
        { key: 'core', label: 'Money Market', role: 'primary' as const, borrowers: 662, debtUsd: 15_712_980, collateralUsd: 31_402_118, underwaterCount: 54, underwaterDebtUsd: 8_797.34, underwaterCollateralUsd: 0.17, badDebtCount: 45, badDebtUsd: 8_795.14, liquidatableCount: 9, liquidatableDebtUsd: 2.2, nearLiquidationCount: 24, nearLiquidationDebtUsd: 65_341 },
        { key: 'gigahdx', label: 'GIGAHDX', role: 'supplemental' as const, borrowers: 53, debtUsd: 223_622, collateralUsd: 918_400, underwaterCount: 0, underwaterDebtUsd: 0, underwaterCollateralUsd: 0, badDebtCount: 0, badDebtUsd: 0, liquidatableCount: 0, liquidatableDebtUsd: 0, nearLiquidationCount: 0, nearLiquidationDebtUsd: 0 },
        { key: 'bil', label: 'BIL', role: 'supplemental' as const, borrowers: 0, debtUsd: 0, collateralUsd: 0, underwaterCount: 0, underwaterDebtUsd: 0, underwaterCollateralUsd: 0, badDebtCount: 0, badDebtUsd: 0, liquidatableCount: 0, liquidatableDebtUsd: 0, nearLiquidationCount: 0, nearLiquidationDebtUsd: 0 },
      ],
      liquidations: {
        day: 0, week: 5, month: 487, total: 8_358, lastTimestamp: tsAt(TIP - 12_000),
        recent: [0, 1, 2].map(i => ({
          blockHeight: TIP - 12_000 - i * 3_000, blockTimestamp: tsAt(TIP - 12_000 - i * 3_000),
          extrinsicIndex: 2, borrower: A.binance,
          collateral: aref(assetById.get(690)!), debt: aref(assetById.get(i === 0 ? 5 : 22)!),
        })),
      },
      // Deliberately spans the 100% mark: the allowance is today's reserve, so a
      // historical move can exceed it.
      largestMoves: ([[1000, 'add', 118, 105.9], [5, 'remove', 42, 48.2], [10, 'add', 9, 3.1]] as const).map(([assetId, kind, amount, share]) => {
        const a = assetById.get(assetId)!
        return {
          asset: aref(a), kind: kind as SecurityLiquidityMove['kind'],
          amount: raw(amount * 1_000, a.decimals),
          blockHeight: TIP - 4_000 - assetId, blockTimestamp: tsAt(TIP - 4_000 - assetId),
          extrinsicIndex: 3,
          allowance: raw((amount * 1_000 * 100) / share, a.decimals),
          shareOfAllowancePct: share,
        }
      }),
    },
    runtime: { specVersion: 435, upgrades: 64, lastUpgrade: { blockHeight: TIP - 76_000, blockTimestamp: tsAt(TIP - 76_000) } },
    // Long enough that the ledger's own pager has something to reveal.
    timeline: Array.from({ length: 31 }, (_, i) => {
      const shape = [
        { kind: 'pause', label: 'Call paused', detail: 'PolkadotXcm.claim_assets', asset: null },
        { kind: 'lockdown', label: 'Deposit fuse tripped', detail: 'GLMR locked until block ' + (TIP + 9_400).toLocaleString('en-US'), asset: aref(assetById.get(16)!) },
        { kind: 'freeze', label: 'Omnipool tradability set', detail: 'WBTC → Frozen', asset: aref(assetById.get(19)!) },
        { kind: 'unpause', label: 'Call unpaused', detail: 'Omnipool.add_liquidity', asset: null },
        { kind: 'limit', label: 'Global withdraw limit set', detail: '1,000,000,000 HDX per 6h', asset: null },
      ][i % 5]
      const height = TIP - 8_000 - i * 30_000
      return { ...shape, blockHeight: height, blockTimestamp: tsAt(height), extrinsicIndex: i % 3 === 0 ? null : i + 2 }
    }),
    guardians: {
      techCommittee: { members: [A.fox, A.owl, A.swan, A.binance, A.krakenSub, A.treasury, A.krakenEvm], size: 7, majority: 4, superMajority: 5 },
      memberSetAtBlock: TIP - 300_000,
      outstandingWhitelisted: [{ callHash: '0x95dddfa3a727e46ac23c451d603846dafd4c8d50f0ae1144ab99077dd9dc650a', blockHeight: TIP - 120_000, blockTimestamp: tsAt(TIP - 120_000) }],
    },
    wormhole: wormholeSummary(),
  }
}

/* ---------- Wormhole NTT backing ----------
   One asset per state the page has to tell apart: two covered exactly, a seeded
   surplus, a real deficit, a shortfall small enough to be seed noise, and an
   asset whose origin chain nobody configured. Two Ethereum assets also carry a
   release held at the origin rate limiter — one past its timer, one still
   counting down. Every amount is a raw integer at the asset's own decimals and
   every residual is derived from those integers, so the beams, the table and
   the totals cannot disagree. */
const WH_HYDRATION_CHAIN = 73
const WH_ETHEREUM = 2
const WH_SOLANA = 1
const WH_SUI = 21
const WH_ASOF = tsMs(MOCK_NOW_MS - 48_000)
const WH_SCAN_ASOF = tsMs(MOCK_NOW_MS - 31_000)

// [limit, capacity left now, hours since last consumed] in whole tokens.
type WhFuseSpec = [number, number, number | null]

// Every Hydration-side NTT manager is configured at the u64 trimmed ceiling, so
// the local legs can never bind and the origin side carries every real limit.
// The same number on every asset, which is what lets the page say so from data.
const WH_LOCAL_LIMIT = 184_467_440_737
// One rolling window, the same on every leg of every chain.
const WH_LIMIT_WINDOW_SEC = 86_400

interface WhSpec {
  assetId: number
  symbol: string
  decimals: number
  price: number
  chainId: number
  chainName: string
  issuance: number
  // Gap-closing mints parked at the dead address — inside issuance, outside
  // circulation, so the residual must not move when both rise together.
  burned?: number
  locked: number | null
  inflightIn: number
  inflightOut: number
  inflightCount: number | null
  // Held at the origin rate limiter. Null on the chains whose family has no
  // queue reader (Sui), which is not the same answer as zero. Custody
  // still holds a queued release, so `locked` includes it and the residual —
  // and therefore the row's verdict — is unchanged by it.
  queued: number | null
  queuedCount: number | null
  // The origin chain's two rate limiters, in whole tokens: [limit, capacity
  // left now, hours since the leg was last consumed]. Null on a chain nobody
  // configured, which is what makes its fuse tiles read as unread rather than
  // as a limiter nothing has touched. Hydration's own two legs are the same
  // deliberate near-infinity on every asset, so they are not spelled out per
  // spec (see WH_LOCAL_LIMIT).
  limits: { in: WhFuseSpec; out: WhFuseSpec } | null
  status: WormholeAssetRow['status']
  statusDetail: string
  pausedOrigin?: boolean
  mintedIn: number
  burnedOut: number
  transfers14d: { out: number; in: number }
  peer: string
  originToken: string
}

const WH_SPECS: WhSpec[] = [
  {
    assetId: 1000752, symbol: 'SOL', decimals: 9, price: 168.5, chainId: WH_SOLANA, chainName: 'Solana',
    issuance: 18_400, locked: null, inflightIn: 0, inflightOut: 0, inflightCount: null,
    queued: null, queuedCount: null,
    limits: null,
    status: 'unconfigured',
    statusDetail: 'Solana is not configured on this deployment, so custody cannot be read.',
    mintedIn: 26_000, burnedOut: 9_100, transfers14d: { out: 11, in: 14 },
    peer: 'NTtAaoDJUECKrRhKrbVy9dhbdVK5CvfXNv5tKQFbvHB',
    originToken: 'So11111111111111111111111111111111111111112',
  },
  {
    assetId: 1000753, symbol: 'SUI', decimals: 9, price: 1.42, chainId: WH_SUI, chainName: 'Sui',
    issuance: 2_000_000, locked: 1_999_991.18, inflightIn: 0, inflightOut: 0, inflightCount: 0,
    queued: null, queuedCount: null,
    // Some room used on the way in, untouched on the way out.
    limits: { in: [100_000, 88_500, 9], out: [100_000, 100_000, null] },
    status: 'attention',
    statusDetail: 'Custody is 8.82 SUI short of the minted supply — a few dollars, and unchanged since the origin manager was seeded.',
    mintedIn: 1_400_000, burnedOut: 320_000, transfers14d: { out: 6, in: 9 },
    peer: '0x5f0d7cba9d6a1f4b4c6a2d92e07b3c8a1b5e4d6f7a8c9b0d1e2f3a4b5c6d7e8f',
    originToken: '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI',
  },
  {
    assetId: 20, symbol: 'WETH', decimals: 18, price: 3204.4, chainId: WH_ETHEREUM, chainName: 'Ethereum',
    issuance: 640, locked: 642.5, inflightIn: 0, inflightOut: 2.5, inflightCount: 1,
    queued: 0, queuedCount: 0,
    // The hot one: two thirds of the day's entry allowance already spent.
    limits: { in: [10_000, 3_400, 2], out: [10_000, 9_997.5, 1] },
    status: 'ok',
    statusDetail: 'Custody covers every token minted, with one transfer still in flight.',
    mintedIn: 5_100, burnedOut: 4_600, transfers14d: { out: 18, in: 21 },
    peer: '0x3c2b1a9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b',
    originToken: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  },
  {
    assetId: 1000745, symbol: 'sUSDS', decimals: 18, price: 1.0, chainId: WH_ETHEREUM, chainName: 'Ethereum',
    // 12 of the minted total sit at the dead address; the residual ignores them.
    issuance: 1_240_012, burned: 12, locked: 1_322_500, inflightIn: 0, inflightOut: 0, inflightCount: 0,
    queued: 2_500, queuedCount: 1,
    // The release leg is nearly spent, which is exactly why this asset has a
    // transfer sitting in the origin manager's queue.
    limits: { in: [100_000, 100_000, null], out: [100_000, 20_001.033576, 20] },
    status: 'surplus', pausedOrigin: true,
    statusDetail: 'Custody holds 80,000 sUSDS more than Hydration has minted, which is how the origin manager was funded.',
    mintedIn: 900_000, burnedOut: 40_000, transfers14d: { out: 3, in: 7 },
    peer: '0x8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b',
    originToken: '0xa3931d71877c0e7a3148cb7eb4463524fec27fbd',
  },
  {
    assetId: 19, symbol: 'WBTC', decimals: 8, price: 67_241.1, chainId: WH_ETHEREUM, chainName: 'Ethereum',
    issuance: 12, locked: 11.98, inflightIn: 0, inflightOut: 0, inflightCount: 0,
    queued: 0, queuedCount: 0,
    // A fully refilled entry leg: 0% consumed, and no fill drawn for it.
    limits: { in: [10, 10, null], out: [10, 9.6, 6] },
    status: 'deficit',
    statusDetail: 'Minted supply exceeds custody by 0.02 WBTC, and no transfer in flight accounts for it.',
    mintedIn: 41, burnedOut: 30, transfers14d: { out: 4, in: 5 },
    peer: '0x1f2e3d4c5b6a7988a9b0c1d2e3f4a5b6c7d8e9f0',
    originToken: '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599',
  },
  {
    assetId: 22, symbol: 'USDC', decimals: 6, price: 0.9999, chainId: WH_ETHEREUM, chainName: 'Ethereum',
    issuance: 227_000, locked: 233_800, inflightIn: 5_000, inflightOut: 0, inflightCount: 1,
    queued: 1_800, queuedCount: 1,
    // The live-probe numbers: a 100k entry limit with 93,411.583448 left, which
    // is 6.588416552% consumed.
    limits: { in: [100_000, 93_411.583448, 3], out: [100_000, 98_200, 5] },
    status: 'ok',
    statusDetail: 'Custody covers every token minted, with one transfer still in flight.',
    mintedIn: 3_100_000, burnedOut: 2_874_000, transfers14d: { out: 22, in: 26 },
    peer: '0x9e8d7c6b5a4938271605f4e3d2c1b0a998877665',
    originToken: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  },
]

// One rate limiter, from whole-token figures. The utilization is derived from
// the raw integers rather than stated, so a tile's fill can never disagree with
// the two exact amounts in its own tooltip.
function whFuse(s: WhSpec, [limit, capacity, agoHours]: WhFuseSpec, whole = false): WormholeFuse {
  // The local legs are whole tokens far past what a float can hold exactly, so
  // their raw value is scaled as digits rather than through `raw`.
  const scale = (v: number) => whole ? BigInt(v) * 10n ** BigInt(s.decimals) : BigInt(raw(v, s.decimals))
  const l = scale(limit)
  const c = scale(capacity)
  const used = l - c
  return {
    limit: l.toString(),
    capacity: c.toString(),
    utilizationPct: l === 0n ? 0 : Number((used * 1_000_000_000n) / l) / 10_000_000,
    durationSec: WH_LIMIT_WINDOW_SEC,
    // Anchored to WALL-CLOCK now, like whQueued's release timers: a fuse's last
    // use is read against the real Date.now(), so a fixed anchor would drift
    // until "last consumed" outran the very window it refills over.
    lastConsumedAt: agoHours == null ? null : tsMs(Date.now() - agoHours * 3_600_000),
  }
}

function whRow(s: WhSpec): WormholeAssetRow {
  const big = (v: number) => BigInt(raw(v, s.decimals))
  const issuance = big(s.issuance)
  const burned = big(s.burned ?? 0)
  const inflightIn = big(s.inflightIn)
  const inflightOut = big(s.inflightOut)
  const locked = s.locked == null ? null : big(s.locked)
  const queued = s.queued == null ? null : big(s.queued)
  const residual = locked == null ? null : locked - (issuance - burned) - inflightIn - inflightOut - (queued ?? 0n)
  const usd = (v: bigint) => (Number(v) / 10 ** s.decimals) * s.price
  const unread = s.locked == null
  return {
    assetId: String(s.assetId), symbol: s.symbol, decimals: s.decimals,
    originChainId: s.chainId, originChainName: s.chainName,
    originToken: s.originToken,
    manager: hx(s.assetId * 7 + 11, 40),
    mode: 'burning',
    pausedLocal: false,
    pausedOrigin: unread ? null : s.pausedOrigin === true,
    peer: s.peer,
    issuance: issuance.toString(),
    burned: unread ? null : burned.toString(),
    locked: locked == null ? null : locked.toString(),
    inflightIn: unread ? null : inflightIn.toString(),
    inflightOut: unread ? null : inflightOut.toString(),
    inflightCount: s.inflightCount,
    queued: queued == null ? null : queued.toString(),
    queuedCount: s.queuedCount,
    residual: residual == null ? null : residual.toString(),
    // The two local legs are read whenever the origin's are, and carry the same
    // deliberate near-infinity everywhere — the fact the page's note is built on.
    limits: s.limits == null ? null : {
      in: whFuse(s, s.limits.in),
      out: whFuse(s, s.limits.out),
      localOut: whFuse(s, [WH_LOCAL_LIMIT, WH_LOCAL_LIMIT, null], true),
      localIn: whFuse(s, [WH_LOCAL_LIMIT, WH_LOCAL_LIMIT, null], true),
    },
    flows: {
      mintedIn: big(s.mintedIn).toString(),
      burnedOut: big(s.burnedOut).toString(),
      nonNtt: (issuance - big(s.mintedIn) + big(s.burnedOut)).toString(),
    },
    issuanceUsd: usd(issuance),
    lockedUsd: locked == null ? null : usd(locked),
    residualUsd: residual == null ? null : usd(residual),
    status: s.status,
    statusDetail: s.statusDetail,
    transfers14d: s.transfers14d,
  }
}

// The last 25 settled transfers, alternating direction so both readings of the
// table are exercised, newest first.
function whTransfers(): WormholeTransferRow[] {
  const settled = WH_SPECS.filter(s => s.status !== 'unconfigured')
  return [0, 1, 2, 3, 4, 5].map(i => {
    const s = settled[i % settled.length]
    const height = TIP - 40 - i * 190
    // Sized in dollars, so a WBTC transfer is a fraction of a coin and a USDC
    // one is thousands of tokens — and neither exceeds the asset's own supply.
    const amount = (i % 2 === 0 ? 2_500 : 9_100) / s.price
    return {
      direction: (i % 2 === 0 ? 'in' : 'out') as WormholeTransferRow['direction'],
      assetId: String(s.assetId), symbol: s.symbol,
      amount: raw(amount, s.decimals),
      amountUsd: amount * s.price,
      account: [A.fox, A.owl, A.binance][i % 3].address,
      accountRef: [A.fox, A.owl, A.binance][i % 3],
      counterpartyChainId: s.chainId,
      blockHeight: height, eventIndex: 12 + i, extrinsicIndex: i % 3 === 2 ? null : 2 + i,
      timestamp: tsAt(height),
      sequence: String(4_100 + i * 7),
    }
  })
}

function whInflight(): WormholeInflightOp[] {
  const usdc = WH_SPECS.find(s => s.symbol === 'USDC')!
  const weth = WH_SPECS.find(s => s.symbol === 'WETH')!
  return [
    {
      id: `${WH_ETHEREUM}/000000000000000000000000db5c1f8a3b6d4e2f7a90c1b2d3e4f5a6b7c8d9e0/18412`,
      direction: 'in', assetId: String(usdc.assetId), symbol: usdc.symbol,
      amount: raw(usdc.inflightIn, usdc.decimals), amountUsd: usdc.inflightIn * usdc.price,
      fromChainId: WH_ETHEREUM, toChainId: WH_HYDRATION_CHAIN, sequence: '18412',
      sentAt: tsMs(MOCK_NOW_MS - 4 * 60_000), sourceTx: hx(9_101, 64),
    },
    {
      id: `${WH_HYDRATION_CHAIN}/0000000000000000000000005a4b3c2d1e0f9a8b7c6d5e4f3a2b1c0d9e8f7a6b/244`,
      direction: 'out', assetId: String(weth.assetId), symbol: weth.symbol,
      amount: raw(weth.inflightOut, weth.decimals), amountUsd: weth.inflightOut * weth.price,
      fromChainId: WH_HYDRATION_CHAIN, toChainId: WH_ETHEREUM, sequence: '244',
      sentAt: tsMs(MOCK_NOW_MS - 11 * 60_000), sourceTx: hx(9_102, 64),
    },
  ]
}

// Both states a queued release can be in: one whose rate-limit timer has
// already run out (anyone can complete it) and one still counting down. Newest
// first, and each amount is exactly the `queued` its asset row carries, so the
// panel's rows and the assets table's in-flight cell cannot disagree.
function whQueued(): WormholeQueuedRelease[] {
  const usdc = WH_SPECS.find(s => s.symbol === 'USDC')!
  const susds = WH_SPECS.find(s => s.symbol === 'sUSDS')!
  const HOUR = 3_600_000
  // Release timers anchor to WALL-CLOCK now rather than MOCK_NOW_MS, for the
  // reason hdxBreakdown's unlock dates do: the panel counts them against the
  // real Date.now(), so a fixed anchor would drift and eventually flip a
  // still-locked release into a releasable one.
  const at = (hours: number) => tsMs(Date.now() + hours * HOUR)
  return [
    {
      digest: hx(9_201, 64),
      assetId: String(usdc.assetId), symbol: usdc.symbol,
      amount: raw(usdc.queued!, usdc.decimals), amountUsd: usdc.queued! * usdc.price,
      chainId: usdc.chainId, recipient: hx(9_203, 40),
      queuedAt: at(-20), releasableAt: at(4),
      releasable: false,
    },
    {
      digest: hx(9_202, 64),
      assetId: String(susds.assetId), symbol: susds.symbol,
      amount: raw(susds.queued!, susds.decimals), amountUsd: susds.queued! * susds.price,
      chainId: susds.chainId, recipient: hx(9_204, 40),
      queuedAt: at(-26), releasableAt: at(-2),
      releasable: true,
    },
  ]
}

export function buildSecurityWormhole(): WormholeBridgeDetail {
  const assets = WH_SPECS.map(whRow).sort((a, b) => (b.issuanceUsd ?? -1) - (a.issuanceUsd ?? -1))
  const inflight = whInflight()
  const queued = whQueued()
  const sum = (pick: (r: WormholeAssetRow) => number | null) =>
    assets.reduce<number | null>((t, r) => { const v = pick(r); return v == null ? t : (t ?? 0) + v }, null)
  return {
    assets,
    inflight,
    queued,
    recent: whTransfers(),
    totals: {
      lockedUsd: sum(r => r.lockedUsd),
      issuanceUsd: sum(r => r.issuanceUsd),
      inflightUsd: inflight.reduce((t, o) => t + (o.amountUsd ?? 0), 0),
      deficitUsd: assets.reduce((t, r) => t + (r.residualUsd != null && r.residualUsd < 0 ? -r.residualUsd : 0), 0),
      surplusUsd: assets.reduce((t, r) => t + (r.residualUsd != null && r.residualUsd > 0 ? r.residualUsd : 0), 0),
    },
    chains: [
      { chainId: WH_ETHEREUM, name: 'Ethereum', family: 'evm', configured: true, ok: true, asOf: WH_ASOF },
      { chainId: WH_SOLANA, name: 'Solana', family: 'solana', configured: false, ok: false, asOf: null },
      { chainId: WH_SUI, name: 'Sui', family: 'sui', configured: true, ok: true, asOf: WH_ASOF },
    ],
    scan: { configured: true, ok: true, asOf: WH_SCAN_ASOF },
    hydrationChainId: WH_HYDRATION_CHAIN,
    asOf: WH_ASOF,
    indexedThrough: { block: TIP, at: tsAt(TIP) },
  }
}

/* The multi-peer shapes, on top of the single-origin board above: WETH backed
   by TWO lockboxes (Ethereum, and Robinhood added by TC motion 387 with
   Hydration's inbound limit from it set to 69 WETH/day), and HDX locked on
   Hydration against a Robinhood spoke. The sums the WETH row carries are
   the sums of its peers, so the row and its peers cannot disagree. */
const WH_ROBINHOOD = 72
function whPeer(row: WormholeAssetRow, over: Partial<WormholePeerRow> & Pick<WormholePeerRow, 'chainId' | 'chainName' | 'role'>): WormholePeerRow {
  return {
    family: 'evm', layer: 'l1', riskNote: null, primary: false,
    manager: hx(row.decimals * 1000 + over.chainId, 40), mode: over.role === 'spoke' ? 'burning' : 'locking',
    token: null, balance: null, balanceUsd: null, burned: null, paused: false, configured: true, fresh: true,
    asOf: WH_ASOF, limits: null, inflightIn: '0', inflightOut: '0', inflightCount: 0, queued: '0', queuedHydration: '0',
    flows: { received: '0', sent: '0', net: '0', transfersIn: 0, transfersOut: 0 },
    payout: null, status: 'ok', statusDetail: 'Covers the net brought in through it.', evidence: 'confirmed',
    since: null, changes: 1, transceiverPeer: null, alsoPeers: [],
    ...over,
  }
}

export function buildSecurityWormholeMultiPeer(): WormholeBridgeDetail {
  const d = buildSecurityWormhole()
  const wethAt = d.assets.findIndex(a => a.symbol === 'WETH')
  const weth = d.assets[wethAt]
  const spec = WH_SPECS.find(s => s.symbol === 'WETH')!
  const rhLocked = BigInt(raw(8.95591664, 18))
  const ethLocked = BigInt(weth.locked!) - rhLocked
  const price = spec.price
  const usd = (v: bigint, dec: number, p: number) => (Number(v) / 10 ** dec) * p
  const local = whFuse(spec, [WH_LOCAL_LIMIT, WH_LOCAL_LIMIT, null], true)
  const fuse = (limit: number, left: number, ago: number | null) => whFuse(spec, [limit, left, ago])
  const since = (blockHeight: number, origin: WormholePeerRow['since'] extends infer T ? T extends { origin: infer O } ? O : never : never) =>
    ({ blockHeight, timestamp: tsAt(Math.min(blockHeight, TIP)), extrinsicIndex: 2, origin })
  d.assets[wethAt] = {
    ...weth,
    hydrationRole: 'spoke', hydrationLocked: null, hydrationToken: hx(20, 40), lockboxCount: 2,
    peers: [
      whPeer(weth, {
        chainId: WH_ETHEREUM, chainName: 'Ethereum', role: 'lockbox', primary: true,
        token: { address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', name: 'Wrapped Ether', symbol: 'WETH', decimals: 18 },
        balance: ethLocked.toString(), balanceUsd: usd(ethLocked, 18, price),
        limits: { peerOut: weth.limits!.in, peerIn: weth.limits!.out, hydrationIn: local, hydrationOut: local },
        payout: { capacity: ethLocked.toString(), potential: (BigInt(weth.issuance!)).toString(), coversPotential: false, baseline: raw(600, 18) },
        since: since(TIP - 900_000, { kind: 'account', account: '0x71feb8b2849101a6e62e3369eaafdc6154cd0bc0' }),
      }),
      whPeer(weth, {
        chainId: WH_ROBINHOOD, chainName: 'Robinhood', role: 'lockbox', layer: 'l2',
        riskNote: 'Robinhood is an Ethereum L2. Tokens locked there also depend on its operator and its bridge to Ethereum',
        token: { address: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', name: 'WETH', symbol: 'WETH', decimals: 18 },
        balance: rhLocked.toString(), balanceUsd: usd(rhLocked, 18, price),
        // 69 WETH a day on both sides of the Robinhood route.
        limits: { peerOut: fuse(69, 51.75, 3), peerIn: fuse(69, 69, null), hydrationIn: fuse(69, 51.75, 3), hydrationOut: local },
        payout: { capacity: rhLocked.toString(), potential: raw(69, 18), coversPotential: false, baseline: '0' },
        since: since(TIP - 120_000, { kind: 'technical-committee', proposalHash: hx(387, 64), motionIndex: 387 }),
      }),
    ],
  }
  // HDX: Hydration is the lockbox, Robinhood mints.
  const hdxLocked = BigInt(raw(106, 12))
  const hdxPrice = 0.0125
  const hdx: WormholeAssetRow = {
    assetId: '0', symbol: 'HDX', decimals: 12, originChainId: WH_HYDRATION_CHAIN, originChainName: 'Hydration', originToken: null,
    manager: '0x16ac5b8d9078ed4cf5a522f907fd9ddb6c8841f1', mode: 'locking', pausedLocal: false, pausedOrigin: false, peer: null,
    limits: null, issuance: hdxLocked.toString(), burned: '0', locked: hdxLocked.toString(),
    inflightIn: '0', inflightOut: '0', inflightCount: 0, queued: '0', queuedCount: 0, residual: '0',
    flows: { mintedIn: raw(100, 12), burnedOut: raw(206, 12), nonNtt: null },
    issuanceUsd: usd(hdxLocked, 12, hdxPrice), lockedUsd: usd(hdxLocked, 12, hdxPrice), residualUsd: 0,
    status: 'ok', statusDetail: 'Custody covers the minted supply and every transfer still in flight.',
    transfers14d: { out: 4, in: 1 },
    hydrationRole: 'lockbox', hydrationLocked: hdxLocked.toString(), hydrationToken: '0x0000000000000000000000000000000100000000', lockboxCount: 1,
    peers: [],
  }
  const hdxFuse = (limit: number) => ({ ...local, limit: raw(limit, 12), capacity: raw(limit, 12), utilizationPct: 0, lastConsumedAt: null })
  hdx.peers = [whPeer(hdx, {
    chainId: WH_ROBINHOOD, chainName: 'Robinhood', role: 'spoke', layer: 'l2',
    riskNote: 'Robinhood is an Ethereum L2. Tokens locked there also depend on its operator and its bridge to Ethereum',
    token: { address: '0xb423c0b59c615793b0903668dc414e4fa3a64a33', name: 'Hdx', symbol: 'HDX', decimals: 12 },
    balance: hdxLocked.toString(), balanceUsd: usd(hdxLocked, 12, hdxPrice), burned: '0',
    limits: { peerOut: hdxFuse(10_000_000), peerIn: hdxFuse(10_000_000), hydrationIn: hdxFuse(10_000_000), hydrationOut: hdxFuse(10_000_000) },
    statusDetail: 'Supply minted on this chain against custody elsewhere; counted on the supply side of the equation.',
    since: since(TIP - 200_000, { kind: 'account', account: '0x71feb8b2849101a6e62e3369eaafdc6154cd0bc0' }),
  })]
  d.assets.push(hdx)
  d.chains.push({ chainId: WH_ROBINHOOD, name: 'Robinhood', family: 'evm', configured: true, ok: true, asOf: WH_ASOF, layer: 'l2' })
  d.lockboxes = [
    { assetId: '0', symbol: 'HDX', decimals: 12, chainId: WH_HYDRATION_CHAIN, chainName: 'Hydration', layer: 'other', token: null, balance: hdxLocked.toString(), balanceUsd: usd(hdxLocked, 12, hdxPrice), capacity: hdxLocked.toString(), status: 'ok', statusDetail: 'Hydration locks HDX.' },
    ...d.assets[wethAt].peers!.map(p => ({ assetId: '20', symbol: 'WETH', decimals: 18, chainId: p.chainId, chainName: p.chainName, layer: p.layer, token: p.token, balance: p.balance, balanceUsd: p.balanceUsd, capacity: p.payout?.capacity ?? null, status: p.status, statusDetail: p.statusDetail })),
  ]
  d.recent = [{
    ...d.recent[0],
    direction: 'in', assetId: '20', symbol: 'WETH', counterpartyChainId: WH_ROBINHOOD,
    counterpartyToken: { address: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', name: 'WETH', symbol: 'WETH', decimals: 18 },
  }, ...d.recent.slice(1)]
  return d
}

// The dashboard's summary block is folded out of the same snapshot, so the
// overview card and the section it opens can never disagree.
function wormholeSummary(): WormholeSummary {
  const d = buildSecurityWormhole()
  const worst = (['deficit', 'attention', 'unverified', 'unconfigured', 'surplus', 'ok'] as const)
    .find(s => d.assets.some(r => r.status === s)) ?? 'ok'
  return {
    assets: d.assets.length,
    lockedUsd: d.totals.lockedUsd,
    issuanceUsd: d.totals.issuanceUsd,
    inflightCount: d.inflight.length,
    inflightUsd: d.totals.inflightUsd,
    queuedCount: d.queued.length,
    queuedUsd: d.queued.reduce((t, q) => t + (q.amountUsd ?? 0), 0),
    worstStatus: worst,
    deficitUsd: d.totals.deficitUsd,
    surplusUsd: d.totals.surplusUsd,
    asOf: d.asOf,
  }
}

function buildHollar(): HollarDashboard {
  const DAY = 86_400_000
  const dayIso = (daysAgo: number) => new Date(HOLLAR_MOCK_ANCHOR - daysAgo * DAY).toISOString().slice(0, 10)

  // 30d of hourly closes, ±~12bps gentle wobble around peg (matches the live
  // peculiarity of small persistent deviations rather than a flat $1 line).
  const hourly: HollarPegPoint[] = []
  const startMs = HOLLAR_MOCK_ANCHOR - 30 * DAY
  for (let i = 0; i < 720; i++) {
    const wobble = Math.sin(i / 11) * 0.0009 + Math.sin(i / 3.7 + 1) * 0.0003
    hourly.push({ ts: tsMs(startMs + i * 3_600_000), close: +(1 + wobble).toFixed(6) })
  }
  const closes = hourly.map(h => h.close)
  const devs = closes.map(c => (c - 1) * 10000)
  const within25bpsPct = devs.filter(dv => Math.abs(dv) <= 25).length / devs.length * 100
  const maxDevBps = devs.reduce((worst, dv) => (Math.abs(dv) > Math.abs(worst) ? dv : worst), devs[0])
  const price = closes[closes.length - 1]

  const aUSDC: AssetRef = { assetId: 1003, symbol: 'aUSDC', name: 'Aave USDC', decimals: 6, parachainId: null }
  const aUSDT = aref(assetById.get(1002)!)
  const sUSDS: AssetRef = { assetId: 1000745, symbol: 'sUSDS', name: 'Savings USDS', decimals: 18, parachainId: null }
  const sUSDe: AssetRef = { assetId: 1000625, symbol: 'sUSDe', name: 'Savings USDe', decimals: 18, parachainId: null }
  const USDC = aref(assetById.get(22)!)
  const USDT = aref(assetById.get(10)!)

  const collaterals: HollarCollateral[] = [
    { asset: aUSDC, poolId: 110, holdings: '0', holdingsUsd: 0, purchaseFeePct: 0.3, buyBackFeePct: 0.01, maxBuyPrice: 0.995, buybackRatePct: 0.01, maxInHolding: null, lastArbTs: '2026-07-08 14:32:00', lastArbDirection: 'out' },
    { asset: aUSDT, poolId: 111, holdings: '0', holdingsUsd: 0, purchaseFeePct: 0.3, buyBackFeePct: 0.01, maxBuyPrice: 0.995, buybackRatePct: 0.01, maxInHolding: null, lastArbTs: '2026-07-08 09:15:00', lastArbDirection: 'in' },
    { asset: sUSDS, poolId: 112, holdings: raw(74_000, 18), holdingsUsd: 74_000, purchaseFeePct: 0.3, buyBackFeePct: 0.01, maxBuyPrice: 0.995, buybackRatePct: 0.01, maxInHolding: raw(500_000, 18), lastArbTs: '2026-07-09 02:40:00', lastArbDirection: 'out' },
    { asset: sUSDe, poolId: 113, holdings: raw(193_000, 18), holdingsUsd: 198_790, purchaseFeePct: 0.3, buyBackFeePct: 0.01, maxBuyPrice: 0.995, buybackRatePct: 0.01, maxInHolding: raw(750_000, 18), lastArbTs: '2026-07-08 20:05:00', lastArbDirection: 'in' },
  ]
  const totalHoldingsUsd = collaterals.reduce((s, c) => s + (c.holdingsUsd ?? 0), 0)

  // Reserves, daily from launch. One series per collateral, each ending exactly
  // on that collateral's current holding so the chart's head agrees with the
  // table above it; the two collaterals the module has spent down end at zero.
  const reserveHistory = (() => {
    const launch = Date.UTC(2025, 8, 22)
    const days: string[] = []
    for (let t = launch; t <= HOLLAR_MOCK_ANCHOR; t += DAY) days.push(new Date(t).toISOString().slice(0, 10))
    const series = collaterals.map(c => {
      const r2 = rng(c.asset.assetId)
      const now = Number(c.holdings) / 10 ** c.asset.decimals
      const peak = Math.max(now * 1.6, 60_000)
      return {
        asset: c.asset,
        values: days.map((_, i) => {
          if (i === days.length - 1) return now
          const f = i / Math.max(1, days.length - 1)
          // Ramp up over the first third, then drift toward the current holding.
          const shape = f < 0.33 ? peak * (f / 0.33) : peak + (now - peak) * ((f - 0.33) / 0.67)
          return Math.max(0, Math.round(shape * (0.9 + r2() * 0.2)))
        }),
      }
    })
    return { days, series }
  })()

  // Sparse — most days are quiet, matching the live "last arb 1.8 days ago" norm.
  const arbitrageDaily: HollarArbDay[] = Array.from({ length: 60 }, (_, i) => {
    const daysAgo = 59 - i
    const isEvent = daysAgo % 9 === 2
    return { date: dayIso(daysAgo), hollarIn: isEvent && daysAgo % 18 === 2 ? 8_400 : 0, hollarOut: isEvent && daysAgo % 18 !== 2 ? 5_100 : 0 }
  })
  const tradesDaily: HollarTradeDay[] = Array.from({ length: 60 }, (_, i) => {
    const daysAgo = 59 - i
    const quiet = daysAgo % 11 === 5
    return { date: dayIso(daysAgo), bought: quiet ? 0 : 1_200 + (daysAgo % 7) * 340, sold: quiet ? 0 : 900 + (daysAgo % 5) * 260 }
  })

  const pools: HollarPool[] = [
    { poolId: 110, tvlUsd: 12_056_000, hollar: { amount: 6_000_000, usd: 6_006_000 }, partners: [{ asset: aUSDC, amount: 6_050_000, usd: 6_050_000 }], hollarSharePct: 6_006_000 / 12_056_000 * 100 },
    { poolId: 111, tvlUsd: 4_232_800, hollar: { amount: 2_100_000, usd: 2_102_800 }, partners: [{ asset: aUSDT, amount: 2_130_000, usd: 2_130_000 }], hollarSharePct: 2_102_800 / 4_232_800 * 100 },
    { poolId: 112, tvlUsd: 955_600, hollar: { amount: 480_000, usd: 480_600 }, partners: [{ asset: sUSDS, amount: 475_000, usd: 475_000 }], hollarSharePct: 480_600 / 955_600 * 100 },
    { poolId: 113, tvlUsd: 422_440, hollar: { amount: 210_000, usd: 210_260 }, partners: [{ asset: sUSDe, amount: 206_000, usd: 212_180 }], hollarSharePct: 210_260 / 422_440 * 100 },
    {
      poolId: 105, tvlUsd: 510_842.75, hollar: { amount: 255_000, usd: 255_330 },
      partners: [{ asset: USDC, amount: 128_000, usd: 128_000 }, { asset: USDT, amount: 127_500, usd: 127_512.75 }],
      hollarSharePct: 255_330 / 510_842.75 * 100,
    },
  ]
  const inStablepools = pools.reduce((s, p) => s + p.hollar.amount, 0)
  const inOmnipool = 410_000
  const total = 10_300_000
  const other = total - inStablepools - inOmnipool

  return {
    price, change24h: 0.0006, pegDeviationBps: (price - 1) * 10000,
    peg: { hourly, within25bpsPct, maxDevBps, min30d: Math.min(...closes), max30d: Math.max(...closes) },
    supply: { total, holders: 4_215, inStablepools, inOmnipool, other },
    hsm: {
      totalHoldingsUsd, collaterals, reserveHistory, arbitrageDaily, tradesDaily,
      lastArb: { ts: '2026-07-08 20:05:00', direction: 'in', asset: sUSDe, hollarAmount: 4_200 },
    },
    pools,
    stablepoolTvlUsd: pools.reduce((s, p) => s + (p.tvlUsd ?? 0), 0),
    trends: (() => {
      // 49 launch-era weeks, deterministic via the local rng like the rest.
      const r = rng(222)
      const N = 49
      const week = (i: number) => { const d = new Date(Date.UTC(2025, 8, 22) + i * 7 * 86_400_000); return d.toISOString().slice(0, 10) }
      const weeks = Array.from({ length: N }, (_, i) => week(i))
      const ramp = (from: number, to: number, startAt = 0, jitter = 0) =>
        weeks.map((_, i) => (i < startAt ? null : Math.round(from + (to - from) * ((i - startAt) / Math.max(1, N - 1 - startAt)) + (r() - 0.5) * jitter)))
      return {
        weeks,
        composition: {
          stableswap: ramp(2.4e6, 4.6e6, 0, 4e5).map(v => v ?? 0),
          omnipool: ramp(0, 2.3e6, 11, 3e5).map(v => v ?? 0),
          protocol: ramp(1.5e5, 1.66e6, 0, 1e5).map(v => v ?? 0),
          bridged: ramp(0, 3.7e6, 10, 0).map(v => v ?? 0),
          wallets: ramp(2e4, 3.4e5, 0, 5e4).map(v => v ?? 0),
        },
        holders: ramp(57, 326, 0, 8),
        peg: {
          close: weeks.map((_, i) => +(1 - 0.001 + 0.0008 * Math.sin(i / 5) + (r() - 0.5) * 0.0006).toFixed(6)),
          low: weeks.map((_, i) => +(1 - 0.003 + 0.001 * Math.sin(i / 5)).toFixed(6)),
          high: weeks.map((_, i) => +(1 + 0.0005 + 0.0004 * Math.cos(i / 4)).toFixed(6)),
        },
        debt: weeks.map((_, i) => Math.round(i < 12 ? 2e6 + i * 3.5e5 : i < 20 ? 6.2e6 - (i - 12) * 6e5 : 1.4e6 + (i - 20) * 4e5)),
        borrowers: ramp(118, 281, 0, 10),
        revenueCumUsd: ramp(1_400, 266_600, 0, 0),
        depth: { stableswap: ramp(2.4e6, 4.6e6, 0, 3e5), omnipool: ramp(0, 2.3e6, 11, 2e5) },
        months: Array.from({ length: 12 }, (_, i) => { const d = new Date(Date.UTC(2025, 8 + i, 1)); return d.toISOString().slice(0, 10) }),
        stableSharePct: Array.from({ length: 12 }, (_, i) => +(5.1 + i * 2.7 + r()).toFixed(1)),
        pegStats: { uptime50Pct: 97.9, uptime25Pct: 81.4, maxAbsDevBps: 97.5 },
        // One card per isolated market that lists HOLLAR, named as the
        // money-market pages name them — three of them, so the mock carries the
        // multi-market shape rather than the two-market special case.
        rates: [
          { label: 'Money Market', pct: 4.402, prevPct: 4.879, since: '2026-03-03' },
          { label: 'GIGAHDX', pct: 8.618, prevPct: null, since: '2026-07-01' },
          { label: 'BIL', pct: 9.531, prevPct: null, since: '2026-08-31' },
        ],
      }
    })(),
  }
}

// Asset-pinned activities (the unified /explorer/activity with ?asset=N). Applies
// the same min filter the server does so filter e2e flows behave identically.
function assetScopedActivityRows(qs: URLSearchParams): ActivityRow[] {
  const a = assetById.get(Number(qs.get('asset'))) ?? ASSETS[0]
  const activityType = qs.get('type') ?? 'all'; const limit = Number(qs.get('limit') ?? 40)
  const min = qs.get('min') ? Number(qs.get('min')) : null
  const out: ActivityRow[] = []; let h = TIP
  const types: ActivityRow['type'][] = ['trade', 'transfer', 'xcm', 'liquidity', 'mm', 'dca']
  while (out.length < limit && h > TIP - 1200) {
    const r = rng(h * 2654435761 + a.assetId); const t = types[h % types.length]
    if (activityType !== 'all' && t !== activityType) { h -= 1 + Math.floor(r() * 3); continue }
    const other = ASSETS[Math.floor(r() * ASSETS.length)]
    // ~1 in 4 rows is smol so the "$ from" filter has something to drop
    const amt = r() < 0.25 ? +((0.5 + r() * 8) / a.price).toFixed(6) : +(10 + r() * 4000).toFixed(2)
    const who = ACCS[Math.floor(r() * ACCS.length)]
    const base = { blockHeight: h, timestamp: tsAt(h), eventIndex: h % 100, extrinsicIndex: 2 + Math.floor(r() * 3), who, to: null as AccountRef | null, asset: null as AssetRef | null, assetIn: null as AssetRef | null, assetOut: null as AssetRef | null, amount: null as string | null, amountIn: null as string | null, amountOut: null as string | null, valueUsd: amt * a.price }
    if (min != null && base.valueUsd < min) { h -= 1 + Math.floor(r() * 3); continue }
    if (t === 'trade' || t === 'dca') out.push({ ...base, type: t, assetIn: aref(a), assetOut: aref(other), amountIn: raw(amt, a.decimals), amountOut: raw(amt * a.price / other.price, other.decimals) })
    else if (t === 'xcm' && h % 2 === 0) out.push({ ...base, type: t, extrinsicIndex: null, asset: aref(a), amount: raw(amt, a.decimals), xcmDir: 'in', fromChain: 'AssetHub', fromAccount: xcmExternalAccount(h) })
    else if (t === 'transfer' || t === 'xcm') out.push({ ...base, type: t, to: ACCS[Math.floor(r() * ACCS.length)], asset: aref(a), amount: raw(amt, a.decimals), destChain: t === 'xcm' ? 'Moonbeam' : undefined, xcmDir: t === 'xcm' ? 'out' : undefined })
    else out.push({ ...base, type: t, asset: aref(a), amount: raw(amt, a.decimals), mmAction: t === 'mm' ? (['Supply', 'Borrow', 'Repay', 'Withdraw'][Math.floor(r() * 4)]) : undefined, ...(t === 'mm' ? { mmMarketKey: 'gigahdx', mmMarket: 'GIGAHDX' } : {}) })
    h -= 1 + Math.floor(r() * 3)
  }
  return out.slice(0, limit)
}

/* ---------- liquidity pools ---------- */
// One deterministic pool world shared by the Liquidity tab, /pool/:id and
// /omnipool, so a card and the page it links to always carry the same numbers:
// the Omnipool holds HDX/DOT/USDT/vDOT/WETH, pool 690 is the pegged GDOT
// stableswap (vDOT + GDOT, Bifrost-oracle peg on the vDOT leg), and one
// HDX/DOT XYK pair.
const XYK_LP_ID = 1000194
const MOCK_LRNA_PRICE = 5.0
const POOL_DAYS = 120
const POOL_BUCKETS = Array.from({ length: POOL_DAYS }, (_, i) => new Date(MOCK_NOW_MS - (POOL_DAYS - i) * 86_400_000).toISOString().slice(0, 10))
const OMNI_POOL_ACCOUNT = acc('0x6d6f646c6f6d6e69706f6f6c0000000000000000000000000000000000000000', '7L53bUTBUvKnCVGKLM83Ch3wm3RNFbctFCxSHQwUJgLNsGVU', '💧', { id: 'omnipool', name: 'Omnipool', color: '#57a5ec', icon: '💧' })
const POOL_690_ACCOUNT = acc(hx(690, 64), '167UdiHenqFRhRoXHwh6MBu9YV6NPkbCJx3MC71bfz9YTdzs', '💧', { id: 'stableswap-pools', name: 'Stableswap Pool', color: '#57a5ec', icon: '💧' })
const XYK_PAIR_ACCOUNT = acc(hx(694, 64), '1XyKHdxDotPairAccountX1111111111111111111111111', '💧', { id: 'xyk-pools', name: 'XYK Pool', color: '#57a5ec', icon: '💧' })

const OMNI_ASSETS: { id: number; reserve: number; capPct: number; tradable: string[] }[] = [
  { id: 0, reserve: 48_000_000, capPct: 3.5, tradable: ['Sell', 'Buy', 'Add', 'Remove'] },
  { id: 5, reserve: 610_000, capPct: 30, tradable: ['Sell', 'Buy', 'Add', 'Remove'] },
  { id: 10, reserve: 1_650_000, capPct: 20, tradable: ['Sell', 'Buy', 'Add', 'Remove'] },
  { id: 15, reserve: 92_000, capPct: 10, tradable: ['Sell', 'Buy', 'Add', 'Remove'] },
  { id: 20, reserve: 310, capPct: 10, tradable: ['Sell'] },
]
const SS_690 = {
  poolId: 690,
  assets: [
    { id: 15, reserve: 139_000, peg: { num: '13147', den: '10000', price: 1.3147 }, pegSource: { kind: 'oracle' as const, source: 'Bifrost', period: 'LastBlock', oracleAsset: aref(assetById.get(5)!) } },
    { id: 5, reserve: 219_000, peg: { num: '1', den: '1', price: 1 }, pegSource: { kind: 'value' as const } },
  ],
  feePermill: 690, amplification: { current: 222, initial: 100, final: 222, initialBlock: TIP - 900_000, finalBlock: TIP - 880_000 },
  maxPegUpdatePerbill: 120, issuance: 4_150_000, createdBlock: TIP - 1_000_000,
}
const XYK_POOL = { lpAssetId: XYK_LP_ID, assetA: 0, assetB: 5, reserveA: 5_200_000, reserveB: 25_500, createdBlock: TIP - 2_000_000, totalShares: 3_100_000 }

const priceof = (id: number) => assetById.get(id)!.price
const compEntry = (id: number, amount: number, tvlUsd: number): PoolCompositionEntry => {
  const a = assetById.get(id)!
  const usd = amount * a.price
  return { asset: aref(a), amount: raw(amount, a.decimals), usd, sharePct: tvlUsd > 0 ? usd / tvlUsd * 100 : null }
}
const omniTvlUsd = () => OMNI_ASSETS.reduce((s, o) => s + o.reserve * priceof(o.id), 0)
const ss690TvlUsd = () => SS_690.assets.reduce((s, x) => s + x.reserve * priceof(x.id), 0)
const xykTvlUsd = () => XYK_POOL.reserveA * priceof(XYK_POOL.assetA) + XYK_POOL.reserveB * priceof(XYK_POOL.assetB)

// A source's daily amount history: a gentle deterministic walk ending at the
// current reserve, so the chart's right edge agrees with the cards above it.
function poolAmountSeries(seed: number, current: number): number[] {
  return series(seed, POOL_DAYS, current, 0.05)
}

function buildAssetLiquidity(assetId: number): AssetLiquidity {
  const a = assetById.get(assetId) ?? ASSETS[0]
  const sources: AssetLiquiditySource[] = []
  const histSeries: AssetLiquidity['history']['series'] = []
  const omni = OMNI_ASSETS.find(o => o.id === assetId)
  if (omni) {
    const usd = omni.reserve * a.price
    sources.push({
      kind: 'omnipool', poolId: null, name: 'Omnipool', tvlUsd: omniTvlUsd(),
      assetAmount: raw(omni.reserve, a.decimals), assetUsd: usd, assetSharePct: usd / omniTvlUsd() * 100,
      composition: [], hasPegs: false,
    })
    const amounts = poolAmountSeries(assetId * 31 + 7, omni.reserve)
    histSeries.push({ key: 'omnipool', label: 'Omnipool', amounts, usd: amounts.map(v => v * a.price) })
  }
  const ss = SS_690.assets.find(x => x.id === assetId)
  if (ss) {
    const tvl = ss690TvlUsd()
    sources.push({
      kind: 'stableswap', poolId: 690, name: '2-Pool-GDOT', tvlUsd: tvl,
      assetAmount: raw(ss.reserve, a.decimals), assetUsd: ss.reserve * a.price, assetSharePct: ss.reserve * a.price / tvl * 100,
      composition: SS_690.assets.map(x => compEntry(x.id, x.reserve, tvl)),
      hasPegs: true,
    })
    const amounts = poolAmountSeries(assetId * 31 + 11, ss.reserve)
    histSeries.push({ key: 'ss:690', label: '2-Pool-GDOT', amounts, usd: amounts.map(v => v * a.price) })
  }
  if (assetId === XYK_POOL.assetA || assetId === XYK_POOL.assetB) {
    const tvl = xykTvlUsd()
    const amount = assetId === XYK_POOL.assetA ? XYK_POOL.reserveA : XYK_POOL.reserveB
    sources.push({
      kind: 'xyk', poolId: XYK_LP_ID, name: 'HDX / DOT', tvlUsd: tvl,
      assetAmount: raw(amount, a.decimals), assetUsd: amount * a.price, assetSharePct: amount * a.price / tvl * 100,
      composition: [compEntry(XYK_POOL.assetA, XYK_POOL.reserveA, tvl), compEntry(XYK_POOL.assetB, XYK_POOL.reserveB, tvl)],
      hasPegs: false,
    })
    const amounts = poolAmountSeries(assetId * 31 + 13, amount)
    histSeries.push({ key: `xyk:${XYK_LP_ID}`, label: 'HDX / DOT', amounts, usd: amounts.map(v => v * a.price) })
  }
  sources.sort((x, y) => (y.assetUsd ?? -1) - (x.assetUsd ?? -1))
  const totalAmountNum = sources.reduce((s, x) => s + Number(BigInt(x.assetAmount)) / 10 ** a.decimals, 0)
  return {
    asset: aref(a),
    totalAmount: raw(totalAmountNum, a.decimals),
    totalUsd: totalAmountNum * a.price,
    sources,
    // DOT keeps one former pool so the section renders deterministically.
    former: assetId === 5 ? [{ kind: 'xyk', poolId: 1000044, name: 'DOT / GLMR', lastActiveBlock: TIP - 400_000, lastActiveAt: tsAt(TIP - 400_000) }] : [],
    history: { buckets: POOL_BUCKETS, series: histSeries },
  }
}

function buildPoolDetail(poolId: number): PoolDetail | undefined {
  if (poolId === 690) {
    const tvl = ss690TvlUsd()
    const share = assetById.get(690)!
    const compAmounts = SS_690.assets.map((x, i) => poolAmountSeries(690 * 7 + i, x.reserve))
    const pegWalk = series(69017, POOL_DAYS, SS_690.assets[0].peg.price, 0.004)
    return {
      kind: 'stableswap', poolId: 690, name: '2-Pool-GDOT', account: POOL_690_ACCOUNT, shareToken: aref(share),
      createdBlock: SS_690.createdBlock, createdAt: tsAt(SS_690.createdBlock), destroyed: false,
      tvlUsd: tvl, totalIssuance: raw(SS_690.issuance, share.decimals),
      feePermill: SS_690.feePermill, amplification: SS_690.amplification, maxPegUpdatePerbill: SS_690.maxPegUpdatePerbill,
      assets: SS_690.assets.map(x => ({ ...compEntry(x.id, x.reserve, tvl), peg: x.peg, pegSource: x.pegSource })),
      paramEvents: [
        { blockHeight: TIP - 880_000, timestamp: tsAt(TIP - 880_000), kind: 'max-peg-update', summary: 'Max peg update set to 0.000012% per block' },
        { blockHeight: TIP - 900_000, timestamp: tsAt(TIP - 900_000), kind: 'amplification', summary: `Amplification changing from 100 to 222 over blocks ${TIP - 900_000}–${TIP - 880_000}` },
        { blockHeight: SS_690.createdBlock, timestamp: tsAt(SS_690.createdBlock), kind: 'created', summary: 'Pool created with vDOT, GDOT — amplification 100, fee 0.069%, with price pegs' },
      ],
      history: {
        buckets: POOL_BUCKETS,
        tvlUsd: POOL_BUCKETS.map((_, i) => SS_690.assets.reduce((s, x, k) => s + compAmounts[k][i] * priceof(x.id), 0)),
        composition: SS_690.assets.map((x, k) => ({ asset: aref(assetById.get(x.id)!), amounts: compAmounts[k], usd: compAmounts[k].map(v => v * priceof(x.id)) })),
        pegs: [{ asset: aref(assetById.get(15)!), prices: pegWalk }],
        issuance: poolAmountSeries(69019, SS_690.issuance),
      },
    }
  }
  if (poolId === XYK_LP_ID) {
    const tvl = xykTvlUsd()
    const legs = [[XYK_POOL.assetA, XYK_POOL.reserveA], [XYK_POOL.assetB, XYK_POOL.reserveB]] as const
    const compAmounts = legs.map(([id, reserve]) => poolAmountSeries(id * 5 + 194, reserve))
    return {
      kind: 'xyk', poolId: XYK_LP_ID, name: 'HDX / DOT', account: XYK_PAIR_ACCOUNT,
      shareToken: { assetId: XYK_LP_ID, symbol: 'HDX/DOT LP', name: 'HDX/DOT share token', decimals: 12, parachainId: null },
      createdBlock: XYK_POOL.createdBlock, createdAt: tsAt(XYK_POOL.createdBlock), destroyed: false,
      tvlUsd: tvl, totalIssuance: raw(XYK_POOL.totalShares, 12), feePermill: 3000,
      amplification: null, maxPegUpdatePerbill: null,
      assets: legs.map(([id, reserve]) => ({ ...compEntry(id, reserve, tvl), peg: null, pegSource: null })),
      paramEvents: [],
      history: {
        buckets: POOL_BUCKETS,
        tvlUsd: POOL_BUCKETS.map((_, i) => legs.reduce((s, [id], k) => s + compAmounts[k][i] * priceof(id), 0)),
        composition: legs.map(([id], k) => ({ asset: aref(assetById.get(id)!), amounts: compAmounts[k], usd: compAmounts[k].map(v => v * priceof(id)) })),
        pegs: null,
        issuance: null,
      },
    }
  }
  return undefined
}

function buildOmnipool(): OmnipoolDetail {
  const tvl = omniTvlUsd()
  const rows = OMNI_ASSETS.map(o => {
    const a = assetById.get(o.id)!
    const usd = o.reserve * a.price
    return {
      asset: aref(a), reserve: raw(o.reserve, a.decimals), reserveUsd: usd,
      hubReserve: raw(usd / MOCK_LRNA_PRICE, 12), weightPct: usd / tvl * 100, capPct: o.capPct, tradable: o.tradable,
    }
  }).sort((x, y) => (y.reserveUsd ?? 0) - (x.reserveUsd ?? 0))
  const amountsById = new Map(OMNI_ASSETS.map(o => [o.id, poolAmountSeries(o.id * 31 + 7, o.reserve)]))
  const composition = rows.map(r => ({
    asset: r.asset,
    usd: amountsById.get(r.asset.assetId)!.map(v => v * priceof(r.asset.assetId)),
  }))
  return {
    account: OMNI_POOL_ACCOUNT,
    tvlUsd: tvl, assetCount: OMNI_ASSETS.length,
    hubReserveTotal: raw(tvl / MOCK_LRNA_PRICE, 12), lrnaPrice: MOCK_LRNA_PRICE,
    assets: rows,
    history: {
      buckets: POOL_BUCKETS,
      tvlUsd: POOL_BUCKETS.map((_, i) => composition.reduce((s, c) => s + (c.usd[i] ?? 0), 0)),
      composition,
    },
  }
}

// Pools currently holding an asset (the Liquidity tab's count chip).
function mockLiquiditySourceCount(assetId: number): number {
  return (OMNI_ASSETS.some(o => o.id === assetId) ? 1 : 0)
    + (SS_690.assets.some(x => x.id === assetId) ? 1 : 0)
    + (assetId === XYK_POOL.assetA || assetId === XYK_POOL.assetB ? 1 : 0)
}

// The ICE venue as it stands at launch: runtime-443 defaults on the status strip
// and not one intent yet, so every section renders its empty state. The old DCA
// schedules are all still waiting for the migration switch.
function buildIce(): IceDashboard {
  const DAY = 86_400_000
  const today = Math.floor(MOCK_NOW_MS / DAY) * DAY
  const days = Array.from({ length: 30 }, (_, i) => new Date(today - (29 - i) * DAY).toISOString().slice(0, 10))
  return {
    status: { solverMode: 'V4', protocolFeePpm: 200, dcaMigrationEnabled: false, uniswapV3: null, asOfBlock: 14362830, routing: [] },
    allTime: { intents: 0, limit: 0, dca: 0, owners: 0 },
    openOrders: { total: 0, limit: 0, dca: 0, byAsset: [] },
    fillsPerDay: days.map(day => ({ day, fills: 0, solutions: 0, usd: 0, matchedUsd: 0, routedUsd: 0 })),
    traders: 0,
    unpricedFills: 0,
    topTraders: [],
    quality: { medianTimeToFillSec: null, medianBlocksToFill: null, partialShare: null, cancelRate: null, expiryRate: null, priceVsLimitBp: { p10: null, p50: null, p90: null }, priceVsLimitBpImmediate: { p10: null, p50: null, p90: null, fills: 0 }, priceVsLimitBpResting: { p10: null, p50: null, p90: null, fills: 0 } },
    feeRevenue: { perDay: days.map(day => ({ day, usd: 0 })), potHoldings: [] },
    migration: { migrated: 0, cancelled: 0, byReason: [], remainingSchedules: 1_240, perDay: days.map(day => ({ day, migrated: 0, cancelled: 0 })) },
    topPairs: [],
    generatedAt: new Date(MOCK_NOW_MS).toISOString(),
  }
}

const ROUTES: { re: RegExp; fn: (m: RegExpMatchArray, qs: URLSearchParams) => unknown }[] = [
  // Orders · Liquidity · Borrow tab reads, ahead of the address/tag catch-alls.
  ...POSITIONS_ROUTES,
  { re: /^\/explorer\/stats$/, fn: () => ({ headBlock: TIP, finalizedBlock: TIP - 2, headTime: tsAt(TIP), avgBlockSec: 5.7, nominalBlockSec: 6, transfers24h: 18204, extrinsics24h: 42318, activeAccounts24h: 7120, hdxPrice: 0.02184 } satisfies ExplorerStats) },
  // Two shapes off one directory, exactly as the API serves them: the full rows the
  // Assets page renders, and `fields=filter`'s id/symbol/name projection in the same
  // order, which is all a token combo shows and searches.
  { re: /^\/explorer\/assets$/, fn: (_m, qs) => qs.get('fields') === 'filter' ? buildAssets().map(a => ({ assetId: a.assetId, symbol: a.symbol, name: a.name, price: a.price })) : buildAssets() },
  // The call/event name catalogue behind the name filters and the alert form's
  // pallet/name pickers.
  { re: /^\/explorer\/filter-names$/, fn: () => MOCK_FILTER_NAMES },
  { re: /^\/explorer\/hdx$/, fn: () => buildHdx() },
  { re: /^\/explorer\/hollar$/, fn: () => buildHollar() },
  { re: /^\/explorer\/ice$/, fn: () => buildIce() },
  { re: /^\/explorer\/intents\/open$/, fn: () => ({ summary: { total: 0, limit: 0, dca: 0, byAsset: [] }, limitOrders: [], limitOrdersTotal: 0, dcaIntents: [], dcaIntentsTotal: 0, generatedAt: new Date(MOCK_NOW_MS).toISOString() } satisfies IceOpenIntents) },
  { re: /^\/explorer\/security$/, fn: () => buildSecurity() },
  { re: /^\/explorer\/oracles\/watch$/, fn: () => ({ watch: buildOracleWatch() }) },
  { re: /^\/explorer\/security\/wormhole$/, fn: () => buildSecurityWormhole() },
  { re: /^\/explorer\/security\/withdraw-limit$/, fn: (_m, qs) => buildWithdrawBreakdown(qs) },
  { re: /^\/explorer\/accounts$/, fn: (_m, qs) => buildAccounts(Number(qs.get('offset') ?? 0), Number(qs.get('limit') ?? 50), qs.get('sort') ?? 'value') },
  // On-demand activity totals for rows the swept ranking has not counted: every key
  // is answered at once with a total derived from the key, so a row keeps its number.
  { re: /^\/explorer\/accounts\/activity-counts$/, fn: (_m, qs) => ({
    counts: Object.fromEntries((qs.get('keys') ?? '').split(',').filter(Boolean).map(key => [key, { total: 10 + [...key].reduce((s, c) => s + c.charCodeAt(0), 0) % 900, complete: true }])),
    pending: [],
  }) },
  { re: /^\/explorer\/contracts$/, fn: (_m, qs) => buildContracts(Number(qs.get('offset') ?? 0), Number(qs.get('limit') ?? 50), qs.get('sort') ?? 'created') },
  { re: /^\/explorer\/contract\/compiler-versions$/, fn: () => ({ versions: ['v0.8.19+commit.7dd6d404', 'v0.8.10+commit.fc410830'] }) },
  // Artifacts exist only for the verified contract; anything else falls through
  // to the harness 404, exactly like the real endpoints.
  { re: /^\/explorer\/contract\/([^/]+)\/abi$/, fn: m => {
    const address = decodeURIComponent(m[1]).toLowerCase()
    if (address === VERIFIED_CONTRACT_ADDRESS) return MOCK_CONTRACT_ABI
    if (address === PROXY_CONTRACT_ADDRESS) return MOCK_PROXY_ABI
    return undefined
  } },
  { re: /^\/explorer\/contract\/([^/]+)\/sources$/, fn: m => decodeURIComponent(m[1]).toLowerCase() === VERIFIED_CONTRACT_ADDRESS ? MOCK_CONTRACT_SOURCES : undefined },
  { re: /^\/explorer\/contract\/([^/]+)\/transactions$/, fn: (m, qs) => buildContractTransactions(decodeURIComponent(m[1]).toLowerCase(), Number(qs.get('offset') ?? 0), Number(qs.get('limit') ?? 25)) },
  { re: /^\/explorer\/contract\/([^/]+)\/events$/, fn: (m, qs) => buildContractEvents(decodeURIComponent(m[1]).toLowerCase(), Number(qs.get('offset') ?? 0), Number(qs.get('limit') ?? 25)) },
  { re: /^\/explorer\/daily\/(\w+)(?:\?.*)?$/, fn: (m) => Array.from({ length: 45 }, (_, i) => { const d = new Date(MOCK_NOW_MS - (44 - i) * 86400000); const r = rng(i + m[1].length * 7); return { date: d.toISOString().slice(0, 10), value: Math.round((m[1] === 'events' ? 60000 : m[1] === 'extrinsics' ? 12000 : 4000) * (0.5 + r())) } as DailyPoint }) },
  { re: /^\/explorer\/accounts-daily$/, fn: () => Array.from({ length: 30 }, (_, i) => { const d = new Date(MOCK_NOW_MS - (29 - i) * 86400000); const r = rng(i * 31 + 5); return { date: d.toISOString().slice(0, 10), active: Math.round(6000 * (0.6 + r() * 0.8)), new: Math.round(350 * (0.4 + r())) } }) },
  // events is deliberately longer than MOCK_LIST_MAX_OFFSET can page, so the mock
  // reproduces the real shape: a total whose last pages the API will not serve.
  { re: /^\/explorer\/counts$/, fn: () => ({ blocks: 567764, extrinsics: 132771, events: 302863213, transfers: 410000, maxOffset: MOCK_LIST_MAX_OFFSET }) },
  // The global Activity feed's bounds. Vote is the one category the real API counts
  // (it pages in SQL over a single source); everything else publishes only how deep
  // it serves, exactly as the API does.
  {
    re: /^\/explorer\/activity\/count$/, fn: (_m, qs) => {
      const type = qs.get('type') ?? 'all'
      const countable = type === 'vote' && !qs.get('action')
      return {
        total: countable ? MOCK_VOTE_ACTIVITY_TOTAL : null,
        complete: countable,
        maxOffset: type === 'vote' ? MOCK_NARROW_ACTIVITY_MAX_OFFSET : MOCK_ACTIVITY_MAX_OFFSET,
      }
    },
  },
  {
    re: /^\/explorer\/blocks$/, fn: (_m, qs) => {
      const limit = Number(qs.get('limit') ?? 25); const offset = Number(qs.get('offset') ?? 0)
      return Array.from({ length: limit }, (_, i) => { const h = TIP - offset - i; return { height: h, timestamp: tsAt(h), hash: hx(h, 64), author: h > TIP - 2 ? null : COLLATORS[0], specVersion: 428, extrinsicCount: blockExtrinsicCount(h), eventCount: blockExtrinsicCount(h) * 3 + (h % 5), ...mockFinal(h) } satisfies BlockSummary })
    },
  },
  {
    re: /^\/explorer\/block\/(\d+)$/, fn: (m) => {
      const h = Number(m[1]); const n = blockExtrinsicCount(h)
      const exts = Array.from({ length: n }, (_, i) => genExtrinsic(h, i))
      const events: BlockDetail['events'] = []
      exts.forEach(x => x.events.forEach(e => events.push({ eventIndex: events.length, extrinsicIndex: x.index, name: e.name, args: e.args })))
      return {
        height: h, timestamp: tsAt(h), hash: hx(h, 64), author: COLLATORS[0], specVersion: 428, extrinsicCount: n, eventCount: events.length,
        parentHash: hx(h - 1, 64), stateRoot: hx(h * 3, 64), extrinsicsRoot: hx(h * 5, 64),
        extrinsics: exts.map(x => ({ blockHeight: x.blockHeight, index: x.index, hash: x.hash, timestamp: x.timestamp, signer: x.signer, success: x.success, callName: x.callName, fee: x.fee })),
        events,
      } satisfies BlockDetail
    },
  },
  // Under way: one transfer, and only chain-wide, so an account's page stays its own.
  { re: /^\/explorer\/journeys\/under-way$/, fn: (_m, qs) => (qs.get('address') || qs.get('tag') ? [] : [mockFlightRow()]) },
  { re: /^\/explorer\/journey\/([0-9a-z/]+)$/, fn: (m) => mockJourney(m[1]) },
  { re: /^\/explorer\/cross-chain\/([0-9a-z/]+)$/, fn: (m) => mockCrosschain(m[1]) },
  { re: /^\/explorer\/block\/(\d+)\/activity$/, fn: (m) => mockBlockActivity(Number(m[1])) },
  { re: /^\/explorer\/extrinsics$/, fn: (_m, qs) => {
    const limit = Number(qs.get('limit') ?? 25)
    const rows = recentExtrinsics(limit, qs.get('signedOnly') === '1')
    // Page 0 leads with the pool transaction, mirroring the api's merge.
    return Number(qs.get('offset') ?? 0) === 0 ? [mempoolExtrinsicSummary(), ...rows].slice(0, limit) : rows
  } },
  // Past the block's last index there is no extrinsic, so the fixture answers as the
  // API does — nothing, which the callers turn into a 404. Handing back an invented
  // extrinsic would make every block look endless to anything that pages or probes.
  { re: /^\/explorer\/extrinsic-at\/(\d+)\/(\d+)$/, fn: (m) => Number(m[2]) < blockExtrinsicCount(Number(m[1])) ? { ...genExtrinsic(Number(m[1]), Number(m[2])), ...mockFinal(Number(m[1])) } : undefined },
  { re: /^\/explorer\/extrinsic-at\/(\d+)\/(\d+)\/activity$/, fn: (m) => mockExtrinsicActivity(Number(m[1]), Number(m[2])) },
  // An Ethereum transaction hash resolves to the extrinsic that carries it — the
  // same object /extrinsic-at/<height>/<index> answers, which is what lets the page
  // canonicalize the URL. Ahead of the generic 64-hex rule below, which stands in
  // for "any substrate extrinsic hash".
  { re: /^\/explorer\/extrinsic\/(0x[0-9a-f]{64})$/, fn: (m) => m[1] === MOCK_MEMPOOL_HASH ? mempoolExtrinsicDetail() : m[1] === MOCK_EVM_TX_HASH ? genExtrinsic(MOCK_EVM_TX.height, MOCK_EVM_TX.index) : genExtrinsic(12_848_613, 4) },
  { re: /^\/explorer\/extrinsic\/(0x[0-9a-f]{64})\/activity$/, fn: (m) => m[1] === MOCK_MEMPOOL_HASH ? [] : m[1] === MOCK_EVM_TX_HASH ? mockExtrinsicActivity(MOCK_EVM_TX.height, MOCK_EVM_TX.index) : mockExtrinsicActivity(12_848_613, 4) },
  // Gas comes from the node, per transaction. Unknown hash → undefined → 404, the
  // same answer the api gives when the node cannot produce a receipt.
  { re: /^\/explorer\/evm-tx\/(0x[0-9a-f]{64})\/receipt$/, fn: (m) => m[1] === MOCK_EVM_TX_HASH ? MOCK_EVM_TX_RECEIPT : undefined },
  {
    re: /^\/explorer\/trade\/(\d+)\/(\d+)$/, fn: (m) => {
      const h = Number(m[1]), i = Number(m[2]); const r = rng(h * 7 + i + 3)
      const aIn = ASSETS[2], mid = ASSETS[3], aOut = ASSETS[1]
      const amtIn = +(500 + r() * 3000).toFixed(2), amtMid = amtIn * aIn.price / mid.price, amtOut = amtIn * aIn.price / aOut.price
      return {
        blockHeight: h, timestamp: tsAt(h), extrinsicIndex: i, eventIndex: 42, hash: '0x' + 'ab'.repeat(32), success: true,
        who: ACCS[Math.floor(r() * ACCS.length)], venue: 'Router', direction: 'Sell',
        assetIn: aref(aIn), assetOut: aref(aOut), amountIn: raw(amtIn, aIn.decimals), amountOut: raw(amtOut, aOut.decimals),
        valueUsd: amtIn * aIn.price, executionPrice: aIn.price / aOut.price,
        limit: { kind: 'minReceived', amount: raw(amtOut * 0.985, aOut.decimals), asset: aref(aOut), marginPct: 1.52 },
        extrinsicFee: '12000000000000',
        extrinsicTip: '3000000000000',
        route: [
          { pool: 'Aave', poolId: null, assetIn: aref(aIn), assetOut: aref(mid), amountIn: null, amountOut: null, fee: null },
          { pool: 'Omnipool', poolId: null, assetIn: aref(mid), assetOut: aref(aOut), amountIn: raw(amtMid, mid.decimals), amountOut: raw(amtOut, aOut.decimals), fee: { amount: raw(amtOut * 0.0025, aOut.decimals), asset: aref(aOut) } },
        ],
        dca: false,
      } satisfies TradeDetailResponse
    },
  },
  {
    re: /^\/explorer\/trade-event\/(\d+)\/(\d+)$/, fn: (m) => {
      const h = Number(m[1]), e = Number(m[2])
      const aIn = ASSETS[2], aOut = ASSETS[1]
      const amtIn = 1234.56
      const amtOut = amtIn * aIn.price / aOut.price
      return {
        blockHeight: h, timestamp: tsAt(h), extrinsicIndex: null, eventIndex: e, hash: null, success: true,
        who: A.fox, venue: 'Router', direction: 'Sell',
        assetIn: aref(aIn), assetOut: aref(aOut), amountIn: raw(amtIn, aIn.decimals), amountOut: raw(amtOut, aOut.decimals),
        valueUsd: amtIn * aIn.price, executionPrice: aIn.price / aOut.price,
        limit: null, extrinsicFee: null, extrinsicTip: null,
        route: [{ pool: 'Router', poolId: null, assetIn: aref(aIn), assetOut: aref(aOut), amountIn: raw(amtIn, aIn.decimals), amountOut: raw(amtOut, aOut.decimals), fee: null }],
        dca: false,
      } satisfies TradeDetailResponse
    },
  },
  { re: /^\/explorer\/extrinsic\/(0x[0-9a-f]+)$/, fn: () => genExtrinsic(TIP - 3, 2) },
  { re: /^\/explorer\/extrinsic\/(0x[0-9a-f]+)\/activity$/, fn: () => mockExtrinsicActivity(TIP - 3, 2) },
  {
    re: /^\/explorer\/transfers$/, fn: (_m, qs) => {
      const limit = Number(qs.get('limit') ?? 25)
      return recentExtrinsics(200, true).filter(x => /transfer/i.test(x.callName)).slice(0, limit).map((x, i) => {
        const as = ASSETS[(x.blockHeight + i) % ASSETS.length]; const amt = +(10 + (x.blockHeight % 4000)).toFixed(2)
        return { blockHeight: x.blockHeight, timestamp: x.timestamp, eventIndex: i, extrinsicIndex: x.index, from: x.signer ?? A.fox, to: ACCS[(i + 1) % ACCS.length], amount: raw(amt, as.decimals), asset: aref(as), valueUsd: amt * as.price } satisfies TransferRow
      })
    },
  },
  {
    re: /^\/explorer\/events$/, fn: (_m, qs) => {
      const limit = Number(qs.get('limit') ?? 25)
      // Page 0 leads with the pool transaction's PROJECTED events.
      const out: EventRow[] = Number(qs.get('offset') ?? 0) === 0 ? mempoolEventRows() : []
      let h = TIP
      while (out.length < limit && h > TIP - 200) {
        const n = blockExtrinsicCount(h)
        for (let i = n - 1; i >= 0 && out.length < limit; i--) { const x = genExtrinsic(h, i); for (const e of x.events) { out.push({ blockHeight: h, eventIndex: out.length, extrinsicIndex: x.index, timestamp: x.timestamp, name: e.name, args: e.args, decoded: !!(e as { decoded?: boolean }).decoded, ...mockFinal(h) }); if (out.length >= limit) break } }
        h--
      }
      return out.slice(0, limit)
    },
  },
  {
    re: /^\/explorer\/trades$/, fn: (_m, qs) => {
      const limit = Number(qs.get('limit') ?? 25)
      return recentExtrinsics(200, true).filter(x => /Omnipool\.(sell|buy)|Router/i.test(x.callName)).slice(0, limit).map((x, i) => {
        const aIn = ASSETS[(x.blockHeight) % ASSETS.length], aOut = ASSETS[(x.blockHeight + 3) % ASSETS.length]
        const amtIn = +(10 + (x.blockHeight % 5000)).toFixed(2), usd = amtIn * aIn.price
        return { blockHeight: x.blockHeight, timestamp: x.timestamp, eventIndex: i, extrinsicIndex: x.index, who: x.signer, assetIn: aref(aIn), assetOut: aref(aOut), amountIn: raw(amtIn, aIn.decimals), amountOut: raw(usd / aOut.price, aOut.decimals), valueUsd: usd, venue: x.callName.split('.')[0] } satisfies TradeRow
      })
    },
  },
  {
    re: /^\/explorer\/activity$/, fn: (_m, qs) => {
      if (qs.get('asset') != null) return assetScopedActivityRows(qs)   // unified endpoint, asset-pinned form
      const limit = Number(qs.get('limit') ?? 25); const out: ActivityRow[] = []
      const requestedType = qs.get('type') ?? 'all'
      const min = qs.get('min') ? Number(qs.get('min')) : null
      let h = TIP
      if (requestedType === 'all' || requestedType === 'trade') {
        // Ahead of everything: a transaction still in the pool — a dry-run
        // projection, specially highlighted and non-navigable.
        out.push(mempoolActivityRow())
        // The newest trade rides an unfinalized block: no detail link yet, the
        // row is dimmed and non-navigable until finality.
        out.push({
          type: 'trade', blockHeight: h + 1, timestamp: tsAt(h + 1), eventIndex: 77, extrinsicIndex: null,
          who: A.fox, to: null, asset: null, assetIn: aref(ASSETS[2]), assetOut: aref(ASSETS[1]),
          amount: null, amountIn: raw(1234.56, ASSETS[2].decimals), amountOut: raw(1234.56 * ASSETS[2].price / ASSETS[1].price, ASSETS[1].decimals),
          valueUsd: 1234.56 * ASSETS[2].price, finalized: false,
        })
      }
      // The vote category has its own generator: votes are not part of the
      // per-height type cycle, so without this the tab renders empty and nothing
      // exercises how a vote row reads.
      if (requestedType === 'vote') {
        // Every fifth row is a committee vote: the feed merges the collective votes
        // into the same category, so the tab has to render both shapes.
        while (out.length < limit && h > TIP - 400) {
          out.push(h % 5 === 0 ? collectiveVoteRowAtHeight(h) : voteRowAtHeight(h))
          h -= 1 + (h % 3)
        }
        return out.slice(0, limit)
      }
      const types: ActivityRow['type'][] = ['trade', 'transfer', 'xcm', 'liquidity', 'mm', 'dca', 'otc']
      while (out.length < limit && h > TIP - 400) {
        const r = rng(h * 2654435761 + 13); const t = types[h % types.length]
        const aIn = ASSETS[Math.floor(r() * ASSETS.length)], aOut = ASSETS[Math.floor(r() * ASSETS.length)]
        // ~1 in 4 rows is "smol" (< $10) so the dim treatment / smol toggle show in mock.
        const amt = r() < 0.25 ? +((0.5 + r() * 8) / aIn.price).toFixed(6) : +(10 + r() * 4000).toFixed(2)
        const who = ACCS[Math.floor(r() * ACCS.length)]
        const base = { blockHeight: h, timestamp: tsAt(h), eventIndex: h % 100, extrinsicIndex: 2 + Math.floor(r() * 3), who, to: null as AccountRef | null, asset: null as AssetRef | null, assetIn: null as AssetRef | null, assetOut: null as AssetRef | null, amount: null as string | null, amountIn: null as string | null, amountOut: null as string | null, valueUsd: amt * aIn.price }
        const skip = min != null && base.valueUsd < min   // mirrors the server-side min filter
        // otc folds under the trade filter (mirrors the real API's family merge).
        const typeMatches = requestedType === 'all' || requestedType === t || (requestedType === 'trade' && (t === 'dca' || t === 'otc'))
        if (skip || !typeMatches) { /* filtered out */ }
        else if (t === 'trade' || t === 'dca') out.push({ ...base, type: t, assetIn: aref(aIn), assetOut: aref(aOut), amountIn: raw(amt, aIn.decimals), amountOut: raw(amt * aIn.price / aOut.price, aOut.decimals), ...(t === 'dca' ? { dca: true, dcaScheduleId: 33546 } : {}) })
        else if (t === 'otc') {
          const f = otcFields(h, aIn, aOut, amt)
          if (f.action === 'Pull') out.push({ ...base, type: t, valueUsd: null, otcAction: f.action, otcOrderId: f.orderId })
          else out.push({ ...base, type: t, assetIn: aref(aIn), assetOut: aref(aOut), amountIn: raw(amt, aIn.decimals), amountOut: raw(amt * aIn.price / aOut.price, aOut.decimals), otcAction: f.action, otcOrderId: f.orderId, otcPartiallyFillable: f.partiallyFillable, otcPartial: f.partial, otcFee: f.fee })
        }
        else if (t === 'xcm' && h % 2 === 0) out.push({ ...base, type: t, extrinsicIndex: null, asset: aref(aIn), amount: raw(amt, aIn.decimals), xcmDir: 'in', fromChain: 'AssetHub', fromAccount: xcmExternalAccount(h) })
        else if (t === 'transfer' || t === 'xcm') out.push({ ...base, type: t, to: ACCS[Math.floor(r() * ACCS.length)], asset: aref(aIn), amount: raw(amt, aIn.decimals), destChain: t === 'xcm' ? 'Moonbeam' : undefined, xcmDir: t === 'xcm' ? 'out' : undefined })
        else out.push({ ...base, type: t, asset: aref(aIn), amount: raw(amt, aIn.decimals), mmAction: t === 'mm' ? (['Supply', 'Borrow', 'Repay', 'Withdraw'][Math.floor(r() * 4)]) : undefined, ...(t === 'mm' ? { mmMarketKey: 'gigahdx', mmMarket: 'GIGAHDX' } : {}) })
        h -= 1 + Math.floor(r() * 3)
      }
      return out.slice(0, limit)
    },
  },
  {
    re: /^\/explorer\/asset\/(\d+)$/, fn: (m) => {
      const a = assetById.get(Number(m[1])) ?? ASSETS[0]
      const totalUsd = ACCS.reduce((s, _ac, i) => s + (i + 1) * 12000, 0)
      const priceSeries = series(a.assetId * 13 + 1, 180, a.price)
      const priceDates = priceSeries.map((_, i) => new Date(MOCK_NOW_MS - (priceSeries.length - 1 - i) * 86_400_000).toISOString().slice(0, 10))
      const days = mockLiquidationDays(a, priceDates)
      return {
        asset: { ...aref(a), price: a.price, change24h: a.ch / 100, change7d: a.ch7d / 100, type: a.type, amountUsd: totalUsd },
        holderCount: ACCS.length, totalUsd, priceSeries, priceDates,
        liquidations: MOCK_MM_RESERVES.has(a.assetId) ? { decimals: a.decimals, days, total: mockLiquidationTotal(days) } : null,
        liquiditySourceCount: mockLiquiditySourceCount(a.assetId),
      } satisfies AssetDetail
    },
  },
  { re: /^\/explorer\/asset-families$/, fn: () => {
    const member = (id: number, label: string) => ({ asset: aref(assetById.get(id)!), label })
    return { families: [
      { path: '/hdx', title: 'HDX', product: 'hdx', leadId: 0, poolId: null, members: [member(0, 'Token')], related: [{ title: 'HDX Bonds', path: '/hdx-bonds' }] },
      { path: '/asset/1001', title: 'GDOT', product: null, leadId: 1001, poolId: 690, members: [member(1001, 'Token'), member(690, 'Pool share')], related: [] },
      { path: '/asset/10', title: 'USDT', product: null, leadId: 10, poolId: null, members: [member(10, 'Token'), member(1002, 'Money-market supply')], related: [] },
    ] satisfies AssetFamily[] }
  } },
  { re: /^\/explorer\/asset\/(\d+)\/liquidity$/, fn: m => buildAssetLiquidity(Number(m[1])) },
  // Unknown pool ids fall through to the harness 404, like the real endpoint.
  // The /liquidity index: every pool largest first, including the long tail of
  // XYK dust the page folds away by default.
  { re: /^\/explorer\/pools$/, fn: () => {
    const entry = (kind: 'omnipool' | 'stableswap' | 'xyk', poolId: number | null, name: string, legs: [number, number][], hasPegs = false) => {
      const composition = legs.map(([id, usd]) => ({ asset: aref(assetById.get(id) ?? ASSETS[0]), amount: raw(usd, 12), usd, sharePct: 0 }))
      const tvlUsd = composition.reduce((s, c) => s + (c.usd ?? 0), 0)
      for (const c of composition) c.sharePct = tvlUsd > 0 ? ((c.usd ?? 0) / tvlUsd) * 100 : 0
      return { kind, poolId, name, tvlUsd, sharePct: 0, composition, hasPegs }
    }
    const pools = [
      entry('omnipool', null, 'Omnipool', [[0, 4_100_000], [5, 3_300_000], [20, 2_600_000], [10, 1_200_000], [222, 900_000]]),
      entry('stableswap', 690, '2-Pool-GDOT', [[15, 2_517_611], [5, 1_141_173]], true),
      entry('stableswap', 102, '2-Pool-HUSDT', [[222, 1_242_632], [10, 976_354]]),
      entry('xyk', 1_000_081, 'HDX / DOT', [[0, 41_205], [5, 39_884]]),
      // The tail: folded behind one line until a reader asks for it.
      ...Array.from({ length: 6 }, (_, i) => entry('xyk', 1_000_100 + i, `LONGTAIL${i} / HDX`, [[0, i], [5, 0]])),
    ]
    const totalTvlUsd = pools.reduce((s, p) => s + (p.tvlUsd ?? 0), 0)
    for (const p of pools) p.sharePct = totalTvlUsd > 0 ? ((p.tvlUsd ?? 0) / totalTvlUsd) * 100 : 0
    return { totalTvlUsd, pools }
  } },
  { re: /^\/explorer\/pool\/(\d+)$/, fn: m => buildPoolDetail(Number(m[1])) },
  // A pool's own activity: the swaps that happened IN it (between its member
  // assets) ahead of what its share token did. The member-asset swaps are the
  // half the share token's own activity feed can never show, and their absence
  // is what made a busy pool look idle.
  { re: /^\/explorer\/pool\/(\d+)\/activity$/, fn: (m, qs) => {
    const poolId = Number(m[1])
    const detail = buildPoolDetail(poolId)
    if (!detail) return []
    const limit = Number(qs.get('limit') ?? 25)
    const members = detail.assets.map(a => a.asset.assetId)
    const rows: ActivityRow[] = []
    for (let i = 0; i < 6 && rows.length < limit; i++) {
      const h = TIP - i * 3
      const [a, b] = i % 2 === 0 ? members : [...members].reverse()
      const aIn = assetById.get(a)!, aOut = assetById.get(b)!
      const amt = 120 + i * 37
      rows.push({
        type: 'trade', blockHeight: h, timestamp: tsAt(h), eventIndex: 40 + i, extrinsicIndex: 2,
        who: ACCS[i % ACCS.length], to: null, asset: null,
        assetIn: aref(aIn), assetOut: aref(aOut),
        amount: null, amountIn: raw(amt, aIn.decimals), amountOut: raw(amt * aIn.price / aOut.price, aOut.decimals),
        valueUsd: amt * aIn.price, linkBlock: h, linkIndex: 2,
      })
    }
    return rows.slice(0, limit)
  } },
  { re: /^\/explorer\/omnipool$/, fn: () => buildOmnipool() },
  {
    re: /^\/explorer\/holders\/(\d+)$/, fn: (m, qs) => {
      const a = assetById.get(Number(m[1])) ?? ASSETS[0]
      const offset = Number(qs.get('offset') ?? 0), limit = Number(qs.get('limit') ?? 100)
      const all = ACCS.map((ac, i) => { const bal = (i + 1) * 12000 / a.price; return { rank: i + 1, account: ac.tag ? null : ac, tag: ac.tag ? { tagId: ac.tag.id, name: ac.tag.name, color: ac.tag.color, icon: ac.tag.icon, memberCount: 2 } : null, balance: raw(bal, a.decimals), lastBlock: TIP - i * 100, valueUsd: bal * a.price } })
      const totalUsd = all.reduce((s, h) => s + (h.valueUsd ?? 0), 0)
      const holders = all.map(h => ({ ...h, share: totalUsd > 0 ? (h.valueUsd ?? 0) / totalUsd : 0 })).slice(offset, offset + limit)
      return { asset: aref(a), holders, total: all.length, totalUsd } satisfies HoldersResponse
    },
  },
  {
    re: /^\/explorer\/address\/(.+)\/activity$/, fn: (m, qs) => {
      const rows = filteredMockActivity(accountActivityRows(m[1]), qs)
      const offset = Number(qs.get('offset') ?? 0)
      return rows.slice(offset, offset + Number(qs.get('limit') ?? 25))
    },
  },
  // The exact length of whichever list a pager is sizing itself against, under the
  // filters it is showing. Counted from the same rows the feed above returns, so the
  // fixture cannot advertise a page the mocked feed does not hold.
  { re: /^\/explorer\/address\/(.+)\/list-count$/, fn: (m, qs) => ({ total: mockListTotal(qs, () => accountActivityRows(m[1])) }) },
  { re: /^\/explorer\/address\/(.+)\/extrinsics$/, fn: (_m, qs) => recentExtrinsics(Number(qs.get('limit') ?? 25), true) },
  {
    re: /^\/explorer\/address\/(.+)\/events$/, fn: (_m, qs) => {
      const limit = Number(qs.get('limit') ?? 25); const out: EventRow[] = []
      let h = TIP
      while (out.length < limit && h > TIP - 200) {
        const n = blockExtrinsicCount(h)
        for (let i = n - 1; i >= 0 && out.length < limit; i--) { const x = genExtrinsic(h, i); for (const e of x.events) { out.push({ blockHeight: h, eventIndex: out.length, extrinsicIndex: x.index, timestamp: x.timestamp, name: e.name, args: e.args, decoded: !!(e as { decoded?: boolean }).decoded }); if (out.length >= limit) break } }
        h--
      }
      return out.slice(0, limit)
    },
  },
  // The page's first reads in one (the api's services/scopeOverview.ts): each part is
  // this mock's own answer for that part's route, so the two can never disagree.
  { re: /^\/explorer\/(address|tag)\/([^/]+)\/overview$/, fn: m => mockOverview(`/explorer/${m[1]}/${m[2]}`) },
  { re: /^\/explorer\/address\/(.+)\/counts$/, fn: () => ({ extrinsics: 1451, extrinsicsOnBehalf: 0, events: 26787, votes: 0 }) },
  // Per-account balance/portfolio history, keyed by the account it names.
  // `series=1` is the Overview's shape: the value series without the per-asset
  // history the Balances treemap reads (98-99% of the real payload).
  { re: /^\/explorer\/address\/(.+)\/history$/, fn: (m, qs) => { const built = buildAddress(decodeURIComponent(m[1])); return { portfolioSeries: built.portfolioSeries ?? [], portfolioDates: built.portfolioDates ?? [], balanceHistory: qs.get('series') === '1' ? [] : built.balanceHistory ?? [] } } },
  // Public lists that list this address as owner or tagged member.
  { re: /^\/explorer\/address\/(.+)\/lists$/, fn: (m) => addressLists(m[1]) },
  { re: /^\/explorer\/address\/(.+)\/tagged-in$/, fn: (m) => addressTaggedIn(m[1]) },
  {
    re: /^\/explorer\/address\/(.+)\/close-accounts$/, fn: () => ({
      accounts: [
        {
          account: A.binance,
          score: 0.91,
          confidence: 'strong',
          lastSeen: '2026-07-09 18:42:00',
          reasons: [
            { type: 'direct_transfers', count: 7, days: 4, valueUsd: 128_400, bidirectional: true },
            { type: 'near_signing', days: 9 },
          ],
        },
        {
          account: A.krakenEvm,
          score: 0.68,
          confidence: 'moderate',
          lastSeen: '2026-07-06 09:15:00',
          reasons: [{ type: 'shared_cex', name: 'Kraken' }],
        },
      ],
      lookbackDays: null,
      disclaimer: 'Behavioral signals are not proof of common ownership. System and high-volume protocol accounts are excluded.',
    } satisfies CloseAccountsResponse),
  },
  { re: /^\/explorer\/dca-at\/(\d+)\/(\d+)/, fn: () => ({ scheduleId: 33546 }) },
  {
    // One DCA execution attempt by its event: the failed-attempt rows of the
    // cancelled schedule (33573) live at TIP-20/TIP-40 — same identity as its
    // schedule-page rows; other eventIndex-4 addresses are executed 33546 rows.
    // Anything else 404s (legacy event-form links must fall back to the
    // schedule resolver, mirroring the real API).
    re: /^\/explorer\/dca\/exec\/(\d+)\/(\d+)$/, fn: (m) => {
      const h = Number(m[1]), i = Number(m[2])
      if (i !== 4) return undefined
      const failed = h === TIP - 20 || h === TIP - 40
      if (failed) {
        const assetIn = aref(assetById.get(5)!), assetOut = aref(assetById.get(10)!)
        return {
          scheduleId: 33573, status: 'failed', who: A.fox,
          blockHeight: h, timestamp: tsAt(h), eventIndex: i, extrinsicIndex: null,
          assetIn, assetOut, amountIn: raw(975, assetIn.decimals), amountOut: null,
          valueUsd: 975, executionPrice: null, period: 6,
          failureReason: { label: 'pool trade limit reached', docs: 'The trade exceeds the pool trade volume limit for this block.' },
        }
      }
      const assetIn = aref(assetById.get(5)!), assetOut = aref(assetById.get(0)!)
      return {
        scheduleId: 33546, status: 'executed', who: A.fox,
        blockHeight: h, timestamp: tsAt(h), eventIndex: i, extrinsicIndex: null,
        assetIn, assetOut, amountIn: raw(12.5, 10), amountOut: raw(12.5 * 4.4422 / 0.02184, 12),
        valueUsd: 55.5, executionPrice: 4.4422 / 0.02184, period: 300,
        failureReason: null,
      }
    },
  },
  {
    re: /^\/explorer\/dca\/(\d+)/, fn: (m) => {
      const scheduleId = Number(m[1])
      if (scheduleId === 33573) {
        const assetIn = aref(assetById.get(5)!), assetOut = aref(assetById.get(10)!)
        const rows = [20, 40].map((ago) => ({
          type: 'dca', blockHeight: TIP - ago, timestamp: tsAt(TIP - ago), eventIndex: 4, extrinsicIndex: null,
          who: A.fox, to: null, asset: null, assetIn, assetOut,
          amount: null, amountIn: raw(975, assetIn.decimals), amountOut: null, valueUsd: 975,
          dca: true, dcaStatus: 'failed', dcaScheduleId: scheduleId, linkBlock: TIP - ago, linkIndex: null,
        })) as ActivityRow[]
        return {
          scheduleId, who: A.fox,
          createdAt: { blockHeight: TIP - 60, timestamp: tsAt(TIP - 60), extrinsicIndex: 2 },
          assetIn, assetOut, direction: 'Sell', amountPer: raw(975, assetIn.decimals), totalAmount: raw(3900, assetIn.decimals), period: 6, maxRetries: 0,
          status: 'cancelled', statusAt: tsAt(TIP - 1),
          executions: { count: 0, failed: 2, attempts: 2, totalIn: '0', totalOut: '0' }, rows,
        }
      }
      const execs = Array.from({ length: 25 }, (_, i) => ({
        type: 'dca', blockHeight: TIP - 300 - i * 100, timestamp: tsAt(TIP - 300 - i * 100), eventIndex: 4, extrinsicIndex: null,
        who: A.fox, to: null, asset: null, assetIn: aref(assetById.get(5)!), assetOut: aref(assetById.get(0)!),
        amount: null, amountIn: raw(12.5, 10), amountOut: raw(12.5 * 4.4422 / 0.02184, 12),
        valueUsd: 55.5, dca: true, dcaScheduleId: scheduleId, linkBlock: TIP - 300 - i * 100, linkIndex: null,
      })) as ActivityRow[]
      return {
        scheduleId,
        who: A.fox,
        createdAt: { blockHeight: TIP - 40000, timestamp: tsAt(TIP - 40000), extrinsicIndex: 2 },
        assetIn: aref(assetById.get(5)!), assetOut: aref(assetById.get(0)!),
        direction: 'Sell', amountPer: raw(12.5, 10), totalAmount: raw(5000, 10), period: 300, maxRetries: 3,
        status: 'active', statusAt: null,
        executions: { count: 132, failed: 0, attempts: 132, totalIn: raw(1650, 10), totalOut: raw(1650 * 4.4422 / 0.02184, 12) },
        rows: execs,
      }
    },
  },
  // An ICE intent's order page. Any decimal id answers; the low 64 bits are its #seq
  // and an odd seq is a DCA intent, so both kinds have a page under the mock.
  { re: /^\/explorer\/intent\/(\d+)$/, fn: (m, qs) => mockIntentOrder(m[1], Number(qs.get('offset') ?? 0), Number(qs.get('limit') ?? 25)) },
  // Sub-resources the address page reads beside its detail. Each answers in its
  // own shape: the catch-all below takes one path segment only, so an unmocked
  // sub-resource 404s instead of reading the detail object.
  { re: /^\/explorer\/address\/([^/]+)\/volume-history$/, fn: (m, qs) => { const a = decodeURIComponent(m[1]); return mockVolumeHistory(buildAddress(a).tradingVolumeUsd, a, qs) } },
  { re: /^\/explorer\/address\/([^/]+)\/value-events$/, fn: () => [] as ValueEvent[] },
  { re: /^\/explorer\/address\/([^/]+)\/votes$/, fn: () => [] },
  { re: /^\/explorer\/address\/([^/]+)$/, fn: (m) => buildAddress(decodeURIComponent(m[1])) },
  { re: /^\/explorer\/tag\/(.+)\/counts$/, fn: () => ({ extrinsics: 1451, extrinsicsOnBehalf: 0, events: 26787, votes: 0 }) },
  {
    re: /^\/explorer\/tag\/(.+)\/close-accounts$/, fn: () => ({
      accounts: [
        {
          account: A.binance,
          score: 0.87,
          confidence: 'strong',
          lastSeen: '2026-07-08 11:20:00',
          reasons: [
            { type: 'direct_transfers', count: 12, days: 6, valueUsd: 402_300, bidirectional: true },
            { type: 'near_signing', days: 5 },
          ],
        },
        {
          account: A.fox,
          score: 0.61,
          confidence: 'moderate',
          lastSeen: '2026-07-03 22:41:00',
          reasons: [{ type: 'direct_transfers', count: 3, days: 2, valueUsd: 9_800, bidirectional: false }],
        },
      ],
      lookbackDays: null,
      disclaimer: 'Behavioral signals are not proof of common ownership. System and high-volume protocol accounts are excluded.',
    } satisfies CloseAccountsResponse),
  },
  {
    re: /^\/explorer\/tag\/(.+)\/activity$/, fn: (_m, qs) => {
      const rows = filteredMockActivity(tagActivityRows(), qs)
      const offset = Number(qs.get('offset') ?? 0)
      return rows.slice(offset, offset + Number(qs.get('limit') ?? 25))
    },
  },
  { re: /^\/explorer\/tag\/(.+)\/list-count$/, fn: (_m, qs) => ({ total: mockListTotal(qs, tagActivityRows) }) },
  { re: /^\/explorer\/tag\/(.+)\/extrinsics$/, fn: (_m, qs) => recentExtrinsics(Number(qs.get('limit') ?? 25), true) },
  {
    re: /^\/explorer\/tag\/(.+)\/events$/, fn: (_m, qs) => {
      const limit = Number(qs.get('limit') ?? 25); const out: EventRow[] = []
      let h = TIP
      while (out.length < limit && h > TIP - 200) {
        const n = blockExtrinsicCount(h)
        for (let i = n - 1; i >= 0 && out.length < limit; i--) { const x = genExtrinsic(h, i); for (const e of x.events) { out.push({ blockHeight: h, eventIndex: out.length, extrinsicIndex: x.index, timestamp: x.timestamp, name: e.name, args: e.args, decoded: !!(e as { decoded?: boolean }).decoded }); if (out.length >= limit) break } }
        h--
      }
      return out.slice(0, limit)
    },
  },
  // A tag's members as DIRECTORY rows: the same shape /explorer/accounts
  // returns, one row per member and never folded under the tag itself.
  { re: /^\/explorer\/tag\/(.+)\/members$/, fn: () => {
    const { rows } = buildAccounts(0, 50, 'value')
    const members = rows.filter(r => r.account).slice(0, 3).map(r => ({ ...r, tag: null }))
    return { rows: members, total: members.length }
  } },
  { re: /^\/explorer\/tag\/([^/]+)\/volume-history$/, fn: (m, qs) => mockVolumeHistory(buildTagDetail().tradingVolumeUsd, decodeURIComponent(m[1]), qs) },
  { re: /^\/explorer\/tag\/([^/]+)\/history$/, fn: (_m, qs) => { const d = buildTagDetail(); return { portfolioSeries: d.portfolioSeries ?? [], portfolioDates: d.portfolioDates ?? [], balanceHistory: qs.get('series') === '1' ? [] : d.balanceHistory ?? [] } } },
  { re: /^\/explorer\/tag\/([^/]+)\/value-events$/, fn: () => [] as ValueEvent[] },
  { re: /^\/explorer\/tag\/([^/]+)\/votes$/, fn: () => [] },
  { re: /^\/explorer\/tag\/([^/]+)\/votes-by-referendum$/, fn: () => ({ rows: [], total: 0, complete: true }) satisfies VotesByReferendumPage },
  // One path segment only, like the address catch-all above.
  // `series=1` leaves out the balance history the Balances treemap reads, as the api does.
  { re: /^\/explorer\/tag\/([^/]+)$/, fn: (_m, qs) => { const d = buildTagDetail(); return qs.get('series') === '1' ? { ...d, balanceHistory: [] } : d } },
  {
    re: /^\/explorer\/search$/, fn: (_m, qs) => {
      const q = (qs.get('q') ?? '').trim(); const out: SearchResult[] = []
      if (/^\d+$/.test(q)) out.push({ type: 'block', value: q })
      if (/^\d+-\d+$/.test(q)) out.push({ type: 'extrinsic', value: q })
      if (q === MOCK_DIGEST || q === MOCK_JOURNEY_ID) out.push({ type: 'crosschain', value: MOCK_JOURNEY_ID, label: 'Ethereum → Hydration', desc: 'ETH' })
      // An EVM transaction hash offers the extrinsic and NOTHING else: it is 64-hex
      // like an AccountId32, and the fallback that reads it as one offered a
      // fabricated account page (see searchUncached's hash branch).
      if (q.toLowerCase() === MOCK_EVM_TX_HASH) out.push({ type: 'extrinsic', value: MOCK_EVM_TX_HASH })
      const sym = ASSETS.find(a => a.symbol.toLowerCase() === q.toLowerCase()); if (sym) out.push({ type: 'asset', value: String(sym.assetId), label: sym.symbol })
      if (/kraken/i.test(q)) out.push({ type: 'tag', value: 'kraken', label: 'Kraken', icon: '/tag-icons/kraken.jpg', color: '#7b6cf6' })
      const acc = ACCS.find(a => a.address.toLowerCase() === q.toLowerCase() || a.accountId.toLowerCase() === q.toLowerCase()); if (acc) out.push({ type: 'address', value: acc.accountId, label: acc.address, emoji: acc.emoji, identity: acc.identity })
      if (/^0x[0-9a-f]{40}$/i.test(q) && !acc) out.push({ type: 'address', value: q, label: q })
      // identity-name substring match
      if (/[a-z]/i.test(q)) {
        for (const a of ACCS) {
          if (a === acc || !a.identity?.display) continue
          if (a.identity.display.toLowerCase().includes(q.toLowerCase())) out.push({ type: 'address', value: a.accountId, label: a.address, emoji: a.emoji, identity: a.identity })
        }
      }
      // Referendum index or title, e.g. "263" or "treasury spend" — mirrors the
      // real search's two referendum matchers.
      if (/^\d+$/.test(q)) for (const r of MOCK_REFERENDA) if (String(r.index) === q) out.push(r)
      if (/[a-z]/i.test(q)) for (const r of MOCK_REFERENDA) if (r.label?.toLowerCase().includes(q.toLowerCase())) out.push(r)
      return out
    },
  },
  {
    re: /^\/explorer\/tags$/, fn: () => mockTags,
  },
  { re: /^\/explorer\/lists$/, fn: () => MOCK_LISTS },
  // Public detail of another user's list carries only the statistics —
  // tag names/members stay with the owner (mirrors listDetailResponse).
  { re: /^\/explorer\/list\/(.+)$/, fn: (m) => { const d = MOCK_LIST_DETAILS[decodeURIComponent(m[1])]; return d ? { ...d, tags: [] } : d } },
  // Connect-dialog display refs: echo known fixture accounts (matched on either
  // form), null for anything unknown — same contract as the real endpoint.
  {
    re: /^\/explorer\/account-refs$/,
    fn: (_m, qs) => (qs.get('addresses') ?? '').split(',').filter(Boolean).map(addr =>
      ACCS.find(a => a.address === addr || a.accountId === addr) ?? null),
  },
  // Authed detail — same objects as the public endpoint above (the mock has no
  // private-only list, so there is nothing the anonymous route wouldn't see).
  { re: /^\/user\/lists\/(.+)$/, fn: (m) => MOCK_LIST_DETAILS[decodeURIComponent(m[1])] },
  { re: /^\/user\/me$/, fn: () => MOCK_ME },
  // Notifications. GET-only here, like every other mockSync route — the
  // stateful create/patch/delete surface lives in the Playwright userMock
  // (e2e/fixtures/test.ts), which owns /user/** for specs that mutate.
  { re: /^\/user\/notifications\/overview$/, fn: () => MOCK_NOTIFICATIONS_OVERVIEW },
  { re: /^\/user\/notifications\/inbox$/, fn: (_m, qs) => {
    const limit = Number(qs.get('limit') ?? 50)
    const offset = Number(qs.get('offset') ?? 0)
    return { rows: MOCK_NOTIFICATION_INBOX.slice(offset, offset + limit), unread: MOCK_NOTIFICATION_UNREAD, total: MOCK_NOTIFICATION_INBOX.length }
  } },
  { re: /^\/user\/tag-map$/, fn: () => MOCK_TAG_MAP },
  { re: /^\/user\/invites$/, fn: () => MOCK_INVITES },
  // A list tag's own aggregate page. Feeds answer empty (deterministic, and
  // enough for the page to render its header + empty tables); the detail carries
  // the same tag the tag-map's 'personal-watch' entry resolves pills to, so a
  // pill and its own aggregate page agree on name/color/icon.
  { re: /^\/user\/list-tag\/[^/]+\/[^/]+\/members$/, fn: () => {
    const { rows } = buildAccounts(0, 50, 'value')
    const members = rows.filter(r => r.account).slice(0, 2).map(r => ({ ...r, tag: null }))
    return { rows: members, total: members.length }
  } },
  { re: /^\/user\/list-tag\/[^/]+\/[^/]+\/counts$/, fn: () => ({ extrinsics: 0, extrinsicsOnBehalf: 0, events: 0, votes: 0 }) },
  { re: /^\/user\/list-tag\/[^/]+\/[^/]+\/list-count$/, fn: () => ({ total: 0, complete: true }) },
  { re: /^\/user\/list-tag\/[^/]+\/[^/]+\/activity$/, fn: () => [] as ActivityRow[] },
  { re: /^\/user\/list-tag\/[^/]+\/[^/]+\/extrinsics$/, fn: () => [] as ExtrinsicSummary[] },
  { re: /^\/user\/list-tag\/[^/]+\/[^/]+\/events$/, fn: () => [] as EventRow[] },
  { re: /^\/user\/list-tag\/[^/]+\/[^/]+\/votes$/, fn: () => [] },
  { re: /^\/user\/list-tag\/[^/]+\/[^/]+\/value-events$/, fn: () => [] as ValueEvent[] },
  // The list tag's volume follows its detail (none traded: an empty history).
  { re: /^\/user\/list-tag\/[^/]+\/([^/]+)\/volume-history$/, fn: (m, qs) => decodeURIComponent(m[1]) === MOCK_LIST_TAG_DETAIL.tagId ? mockVolumeHistory(MOCK_LIST_TAG_DETAIL.tradingVolumeUsd, MOCK_LIST_TAG_DETAIL.tagId, qs) : undefined },
  { re: /^\/explorer\/list-tag\/([^/]+)\/volume-history$/, fn: (m, qs) => decodeURIComponent(m[1]) === MOCK_LIST_TAG_DETAIL.tagId ? mockVolumeHistory(MOCK_LIST_TAG_DETAIL.tradingVolumeUsd, MOCK_LIST_TAG_DETAIL.tagId, qs) : undefined },
  { re: /^\/user\/list-tag\/([^/]+)\/([^/]+)$/, fn: (m) => decodeURIComponent(m[2]) === MOCK_LIST_TAG_DETAIL.tagId ? MOCK_LIST_TAG_DETAIL : undefined },
]

/* ---------- ICE intents (runtime 443) ---------- */
// The same order the mock's intent Place row names (see mockExtrinsicActivity):
// 2^64 is limit order #0, filled in two solutions, with the callback its fill queued.
// 2^64 + 1 is DCA intent #1, the order DCA schedule 33546 was migrated onto, still
// open with most of its budget ahead of it. Fills are DcaTrade/Fill rows with their
// own event coordinates, so the page's row links resolve like the schedule page's.
const U64 = 1n << 64n
function mockIntentOrder(id: string, offset: number, limit: number): IntentOrderDetail | undefined {
  if (!/^\d+$/.test(id)) return undefined
  const seq = Number(BigInt(id) & (U64 - 1n))
  const dot = aref(assetById.get(5)!)
  if (seq % 2 === 1) {
    const hdx = aref(assetById.get(0)!)
    const budget = raw(5000, 10)
    const trades = [100, 400].map((ago, i) => ({
      type: 'intent', blockHeight: TIP - ago, timestamp: tsAt(TIP - ago), eventIndex: 6, extrinsicIndex: 1,
      who: A.fox, to: null, asset: null, assetIn: dot, assetOut: hdx, amount: null,
      amountIn: raw(12.5, 10), amountOut: raw(12.5 * 4.4422 / 0.02184, 12), valueUsd: 55.5,
      intentId: id, intentSeq: seq, intentKind: 'dca', intentAction: 'DcaTrade',
      intentRemainingBudget: raw(5000 - 12.5 * (2 - i), 10),
    })) as ActivityRow[]
    return {
      order: {
        intentId: id, seq, owner: A.fox.accountId, kind: 'dca', assetIn: 5, assetOut: 0,
        // One period's trade and the floor it must fetch — NOT the budget: a DCA
        // intent's limit binds each trade, which is what the fills above spend.
        amountIn: raw(12.5, 10), amountOut: raw(2500, 12), partial: false, partialMin: null, slippagePpm: 30_000,
        budget, period: 300, deadlineMs: null, forwardContract: null,
        blockHeight: TIP - 600, extrinsicIndex: null, timestamp: tsAt(TIP - 600),
      },
      owner: A.fox, assetIn: dot, assetOut: hdx, status: 'open',
      filledIn: raw(25, 10), filledOut: raw(25 * 4.4422 / 0.02184, 12),
      fills: trades.slice(offset, offset + limit), fillsTotal: trades.length,
      dca: { remainingBudget: raw(4975, 10), lastExecutionBlock: TIP - 100, nextEligibleBlock: TIP + 200 },
      callbacks: [], migratedFrom: 33546,
      // 12.5 DOT for at least 2500 HDX: 200 HDX per DOT, or 0.005 DOT per HDX.
      limitPriceOutPerIn: '200.000000000000', limitPriceInPerOut: '0.005000000000', limitMarketRatio: 1.02,
      links: { submission: { block: TIP - 600, extrinsicIndex: null }, solutions: [{ block: TIP - 100, extrinsicIndex: 1 }, { block: TIP - 400, extrinsicIndex: 1 }] },
    }
  }
  const usdt = aref(assetById.get(10)!)
  const fills = [
    { ago: 470, eventIndex: 6, amountIn: 600, amountOut: 2715, action: 'Fill' as const },
    { ago: 480, eventIndex: 5, amountIn: 400, amountOut: 1810, action: 'PartialFill' as const },
  ].map(f => ({
    type: 'intent', blockHeight: TIP - f.ago, timestamp: tsAt(TIP - f.ago), eventIndex: f.eventIndex, extrinsicIndex: 1,
    who: A.fox, to: null, asset: null, assetIn: dot, assetOut: usdt, amount: null,
    amountIn: raw(f.amountIn, 10), amountOut: raw(f.amountOut, 6), valueUsd: f.amountOut,
    intentId: id, intentSeq: seq, intentKind: 'swap', intentAction: f.action,
  })) as ActivityRow[]
  return {
    order: {
      intentId: id, seq, owner: A.fox.accountId, kind: 'swap', assetIn: 5, assetOut: 10,
      amountIn: raw(1000, 10), amountOut: raw(4500, 6), partial: true, partialMin: raw(100, 10), slippagePpm: 0,
      budget: null, period: 0, deadlineMs: MOCK_NOW_MS + 3 * 86_400_000, forwardContract: null,
      blockHeight: TIP - 500, extrinsicIndex: 2, timestamp: tsAt(TIP - 500),
    },
    owner: A.fox, assetIn: dot, assetOut: usdt, status: 'filled',
    filledIn: raw(1000, 10), filledOut: raw(4525, 6),
    fills: fills.slice(offset, offset + limit), fillsTotal: fills.length,
    dca: null,
    callbacks: [{
      queueId: (U64 + 84n).toString(),
      queuedAt: { block: TIP - 470, extrinsicIndex: 1, timestamp: tsAt(TIP - 470) },
      fees: raw(0.35, 12),
      executed: { block: TIP - 469, result: 'ok', error: null },
    }],
    // 1000 DOT for at least 4500 USDT: 4.5 USDT per DOT, or 0.2222… DOT per USDT.
    // Far above market: the flag says the slippage band is the real constraint.
    migratedFrom: null, limitPriceOutPerIn: '4.500000000000', limitPriceInPerOut: '0.222222222222', limitMarketRatio: 670,
    links: { submission: { block: TIP - 500, extrinsicIndex: 2 }, solutions: [{ block: TIP - 470, extrinsicIndex: 1 }, { block: TIP - 480, extrinsicIndex: 1 }] },
  }
}
// What one `ICE.submit_solution` did: the limit order's two fills above matched
// against each other's counter-flow, the pot routing the remainder through the
// Omnipool, and the fee it swept. Not wired to any mock extrinsic — the mock's
// extrinsic identities are fixed — so a test attaches it to one itself.
export function mockIceSolution(): IceSolutionPanel {
  const order = mockIntentOrder(U64.toString(), 0, 25)!
  const dot = aref(assetById.get(5)!), usdt = aref(assetById.get(10)!)
  const potTrades: ActivityRow[] = [{
    type: 'trade', blockHeight: TIP - 470, timestamp: tsAt(TIP - 470), eventIndex: 3, extrinsicIndex: 1,
    who: A.treasury, to: null, asset: null, assetIn: dot, assetOut: usdt, amount: null,
    amountIn: raw(150, 10), amountOut: raw(666, 6), valueUsd: 666,
  }]
  return {
    intentsExecuted: 2, tradesExecuted: 1, score: '1000000000000', builtAt: TIP - 471,
    fills: order.fills, potTrades,
    feeSwept: [{ asset: usdt, amount: raw(2.26, 6), valueUsd: 2.26 }],
    matchedInUsd: 4525 - 666, routedInUsd: 666,
  }
}

/* ---------- tag detail + volume history ---------- */
// The system tag page's detail ('kraken' answers for any tag id).
// A holding's balance history up to its current amount.
function heldHistory({ asset, total }: { asset: AssetRef; total: string }) {
  const current = Number(total) / 10 ** asset.decimals
  const ser = series(asset.assetId * 17 + 3, 30, Math.max(current, 1))
  return { asset, current, points: ser.map((v, i) => ({ ts: tsAt(TIP - (29 - i) * 18000), blockHeight: TIP - (29 - i) * 18000, balance: v })) }
}

function buildTagDetail(): TagDetail {
  const members = [A.krakenEvm, A.krakenSub]
  const balances = ASSETS.slice(0, 5).map((as, i) => {
    const bal = (i + 2) * 40000 / as.price
    // The tag's HDX row carries the members' summed lock breakdown so the
    // tag balances view exercises the same panel as accounts.
    if (as.assetId === 0) {
      return { asset: aref(as), total: raw(bal, as.decimals), free: raw(bal * 0.92, as.decimals), reserved: raw(bal * 0.08, as.decimals), lastBlock: TIP - i * 80, valueUsd: bal * as.price, ...hdxBreakdown(bal, as.decimals) }
    }
    return { asset: aref(as), total: raw(bal, as.decimals), free: raw(bal, as.decimals), reserved: '0', lastBlock: TIP - i * 80, valueUsd: bal * as.price }
  })
  const portfolioUsd = balances.reduce((s, b) => s + (b.valueUsd ?? 0), 0)
  const built = buildAddress(A.krakenEvm.accountId)
  const moneyMarket = built.moneyMarket.map(p => p.defiSimSupported ? { ...p, simAccount: A.krakenEvm.address } : p)
  return { tagId: 'kraken', name: 'Kraken', color: '#7b6cf6', note: 'Exchange — hot + deposit wallets', icon: '/tag-icons/kraken.jpg', members, balances, portfolioUsd, tradingVolumeUsd: portfolioUsd * 24, liquidationVolumeUsd: portfolioUsd * 0.08, moneyMarket, liquidityPositions: built.liquidityPositions ?? [], activeDcas: built.activeDcas ?? [], portfolioSeries: series(77, 52, portfolioUsd), balanceHistory: balances.map(heldHistory) } satisfies TagDetail
}

// A scope's trading volume on weekly buckets ending at the tip. The buckets sum
// to `totalUsd` exactly — the detail's tradingVolumeUsd, so the Volume headline
// and the header's Trading figure agree — and the last 52 of 60 make the 12M
// window. `seed` varies the bar shape per scope; a block window keeps the
// buckets whose end falls inside it.
const VOLUME_STEP_SEC = 7 * 86_400
const VOLUME_BUCKETS = 60
export function mockVolumeHistory(totalUsd: number | undefined, seed: string, qs?: URLSearchParams): VolumeHistory {
  const total = totalUsd ?? 0
  if (!(total > 0)) return { stepSec: VOLUME_STEP_SEC, buckets: [], totals: { d1: 0, d7: 0, d30: 0, d365: 0, all: 0 }, asOfBlock: null }
  const salt = [...seed].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 9973, 7)
  const weights = Array.from({ length: VOLUME_BUCKETS }, (_, i) => 1 + ((salt + i * 17) % 13) / 4)
  const wSum = weights.reduce((a, b) => a + b, 0)
  const vols = weights.map(w => total * w / wSum)
  vols[vols.length - 1] = total - vols.slice(0, -1).reduce((a, b) => a + b, 0)
  const stepBlocks = VOLUME_STEP_SEC / 6
  const buckets = vols.map((volumeUsd, i) => {
    const endBlock = TIP - (VOLUME_BUCKETS - 1 - i) * stepBlocks
    return { ts: tsAt(endBlock - stepBlocks), endTs: tsAt(endBlock), blockHeight: endBlock, volumeUsd, trades: 3 + ((salt + i * 7) % 40) }
  })
  const sumLast = (n: number) => vols.slice(-n).reduce((a, b) => a + b, 0)
  const totals = { d1: vols[vols.length - 1] / 7, d7: sumLast(1), d30: sumLast(4) + vols[vols.length - 5] * 2 / 7, d365: sumLast(52), all: total }
  const from = Number(qs?.get('fromBlock') ?? NaN), to = Number(qs?.get('toBlock') ?? NaN)
  const windowed = Number.isFinite(from) && Number.isFinite(to) ? buckets.filter(b => b.blockHeight > from && b.blockHeight <= to) : buckets
  return { stepSec: VOLUME_STEP_SEC, buckets: windowed, totals, asOfBlock: TIP - 3 }
}

const mockTags: Tag[] = [
  { tagId: 'kraken', name: 'Kraken', color: '#7b6cf6', note: 'Exchange — hot + deposit wallets', icon: '/tag-icons/kraken.jpg', memberCount: 2 },
  { tagId: 'treasury', name: 'Treasury', color: '#74C742', note: '', icon: '🏦', memberCount: 1 },
]

// Same index (263), two pallets — mirrors the real Democracy/OpenGov collision
// the search dropdown and its route must keep distinct.
const MOCK_REFERENDA: SearchResult[] = [
  { type: 'referendum', value: 'opengov:263', label: 'Treasury spend for Bifrost integration', pallet: 'opengov', index: 263, status: 'deciding' },
  { type: 'referendum', value: 'democracy:263', label: 'Treasury Council election', pallet: 'democracy', index: 263, status: 'passed' },
]

function mockOverview(base: string) {
  const part = (path: string) => {
    const value = mockSync<unknown>(path)
    return value === undefined ? { state: 'failed' as const } : { state: 'ready' as const, value }
  }
  return {
    counts: part(`${base}/counts`),
    listCounts: { activity: part(`${base}/list-count?tab=activity&type=all`), votes: part(`${base}/list-count?tab=votes`) },
    positionsPresence: part(`${base}/positions-presence`),
  }
}

export function mockSync<T>(path: string): T | undefined {
  const [p, query] = path.split('?')
  const qs = new URLSearchParams(query ?? '')
  for (const route of ROUTES) {
    const m = p.match(route.re)
    if (m) return route.fn(m, qs) as T
  }
  return undefined
}
