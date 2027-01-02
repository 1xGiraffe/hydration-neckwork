// Which explorer page file (explorer-ui/src/pages/<Name>.tsx) a page path renders,
// so the head renderer (seo.ts) can name that page's chunks from route-chunks.json
// and a cold load fetches them beside the entry instead of after the app has routed.
//
// It restates, over the path alone, the explorer router's parseRoute
// (explorer-ui/src/router.tsx) and the page App.tsx lazily loads for each route
// kind. It imports only the product table (itself import-free) so the explorer's own tests can load it:
// explorer-ui/tests/route-pages.test.ts walks every route kind the router declares
// and checks this answer against the router and App.tsx, so a route or page added
// there without a line here fails that test. A wrong answer only wastes a few
// preloads; it never breaks the page.

import { productOfToken } from './assetProducts.ts'

/** The router's crosschainId: the message id, digest or transaction's hash a /cross-chain path
 *  names a transfer by; null where it names none. */
export function crosschainId(path: string): string | null {
  const id = /^\/?cross-chain\/([^?#]+?)\/*$/.exec(path)?.[1].toLowerCase() ?? ''
  return /^(0x[0-9a-f]{64}|\d{1,5}\/[0-9a-f]{64}\/\d{1,20})$/.test(id) ? id : null
}

/** The router's ACTIVITY_SLUGS: /<slug>/<height>-<index> is that activity row's page. */
export const ACTIVITY_SLUGS: readonly string[] = [
  'swap', 'dca', 'transfer', 'cross-chain', 'cross-chain-swap', 'add-liquidity', 'remove-liquidity', 'create-pool', 'destroy-pool',
  'claim-rewards', 'claim-referral-rewards', 'collect-fees', 'rebalance', 'compound',
  'lend', 'withdraw', 'borrow', 'repay', 'liquidate', 'staking', 'vote',
  'otc-place', 'otc-pull', 'otc-fill', 'bond-issue', 'bond-redeem',
  'intent-place', 'intent-fill', 'intent-cancel', 'intent-expire', 'intent-dca-trade',
  'juicer-deposit', 'juicer-withdraw', 'juicer-unwind', 'juicer-settle', 'juicer-claim', 'juicer-claim-surplus',
  'juicer-harvest', 'juicer-rebalance', 'juicer-delever', 'juicer-lever', 'juicer-unlever',
  'bil-deposit', 'bil-redeem', 'bil-cancel', 'bil-settle', 'bil-claim', 'bil-reinvest', 'bil-interest',
  'bil-principal', 'bil-draw', 'bil-repay',
]

const ACTIVITY_ID_RE = /^\d+-(?:e)?\d+$/
const SAFE_ID_RE = /^(0|[1-9]\d*)$/
const isSafeId = (v: string | undefined): boolean => !!v && SAFE_ID_RE.test(v) && Number.isSafeInteger(Number(v))

/**
 * The archive subject pages (explorer-ui router: /governance/<route>/<id>) and the
 * forum post that holds each one's imported record (the head renderer's subject
 * pages read it too). The explorer's own copy is governanceSubjects.ts
 * SUBJECT_ROUTES; explorer-ui/tests/route-pages.test.ts pins the two.
 */
export const SUBJECT_ROUTES: Record<string, { kind: string; prefix: string; label: string; idRe: RegExp }> = {
  'motion/council': { kind: 'council', prefix: 'council', label: 'Council motion', idRe: /^\d{1,9}$/ },
  // A TC motion is addressed by its index; the two early ones the chain gave no index
  // are `<hash>@<block>`.
  'motion/tc': { kind: 'tc', prefix: 'tc', label: 'Technical committee motion', idRe: /^(\d{1,9}|0x[0-9a-f]{64}@\d{1,10})$/ },
  tip: { kind: 'tip', prefix: 'tip', label: 'Treasury tip', idRe: /^0x[0-9a-f]{64}@\d{1,10}$/ },
  'treasury/proposal': { kind: 'treasury_proposal', prefix: 'treasury', label: 'Treasury proposal', idRe: /^\d{1,9}$/ },
  'treasury/spend': { kind: 'treasury_spend', prefix: 'spend', label: 'Treasury spend', idRe: /^\d{1,9}$/ },
  'democracy/proposal': { kind: 'democracy_proposal', prefix: 'democracy_proposal', label: 'Democracy proposal', idRe: /^\d{1,9}$/ },
  'democracy/external': { kind: 'external', prefix: 'external', label: 'External proposal', idRe: /^0x[0-9a-f]{64}@\d{1,10}$/ },
}

/** Pages whose route takes no id: the first path segment names the page. */
const FIXED: Record<string, string> = {
  activity: 'Activity', blocks: 'Blocks', extrinsics: 'Extrinsics', events: 'Events', accounts: 'Accounts',
  contracts: 'Contracts', security: 'Security', tags: 'Tags', lists: 'Lists', assets: 'Assets',
  hdx: 'Hdx', hollar: 'Hollar', intents: 'Intents', juicer: 'Juicer', bil: 'Bil', volume: 'Volume', oracles: 'Oracles',
  omnipool: 'Omnipool', liquidity: 'Liquidity', 'link-device': 'LinkDevice', notifications: 'Notifications',
  'api-tokens': 'ApiTokens', mcp: 'Mcp',
}

/**
 * The page file a path renders, or null when it renders none of its own (a
 * redirect to another page, or not found). `path` is the decoded path; a query
 * string is ignored. `bondFamilies` are the keys with a /<key>-bonds page.
 */
export function routePage(path: string, bondFamilies: readonly string[]): string | null {
  const q = path.indexOf('?')
  const parts = (q >= 0 ? path.slice(0, q) : path).split('/').filter(Boolean)
  const [head, a, b] = parts
  if (!head) return 'Dashboard'
  const bondKey = /^([a-z0-9]+)-bonds$/.exec(head)?.[1]
  if (bondKey && bondFamilies.includes(bondKey) && parts.length === 1) return 'Bonds'
  switch (head) {
    case 'block': return isSafeId(a) ? 'BlockDetail' : 'Blocks'
    case 'extrinsic': return a ? 'ExtrinsicDetail' : 'Extrinsics'
    case 'event': return a ? 'EventDetail' : 'Events'
    case 'account': return a ? 'Account' : 'Accounts'
    case 'tag': return a ? 'TagDetail' : 'Tags'
    case 'list': return a ? 'ListDetail' : 'Lists'
    case 'governance': {
      if (parts.length === 1) return 'Governance'
      if (parts.length === 2 && a === 'me') return 'GovernanceMe'
      if (parts.length === 2 && a === 'propose') return 'GovernancePropose'
      if (parts.length === 2 && a === 'moderation') return 'ForumModeration'
      const route = parts.length === 4 ? `${a}/${b}` : parts.length === 3 ? a : ''
      const subject = Object.hasOwn(SUBJECT_ROUTES, route) ? SUBJECT_ROUTES[route] : undefined
      return subject && subject.idRe.test(parts[parts.length - 1]) ? 'Forum' : null
    }
    case 'discussions':
      if (parts.length === 1) return 'Discussions'
      return parts.length === 2 && /^[A-Za-z0-9]{1,40}$/.test(a) ? 'Forum' : null
    case 'referendum':
      return (a === 'opengov' || a === 'democracy') && isSafeId(b) ? 'Referendum' : 'Activity'
    case 'intent': return a && /^\d{1,39}$/.test(a) ? 'Intent' : null
    case 'revenue': return a === 'users' ? 'RevenueUsers' : a === 'protocol' ? 'RevenueProtocol' : 'Revenue'
    case 'oracle': return a ? 'OracleFeed' : 'Oracles'
    case 'asset':
      if (a === 'xc') return b && /^[a-z0-9-]{2,32}$/i.test(b) ? 'XcDestination' : 'Assets'
      if (!isSafeId(a)) return 'Assets'
      // A product's own token opens the product's page (HDX: /hdx).
      { const product = productOfToken(Number(a)); return product ? routePage(product.path, bondFamilies) : 'AssetDetail' }
    case 'holders': return isSafeId(a) ? 'AssetDetail' : 'Assets'
    case 'pool':
      if (a && /^0x[0-9a-fA-F]{40}$/.test(a)) return 'UniswapV3Pool'
      return isSafeId(a) ? 'PoolDetail' : 'Assets'
    case 'admin': return a === 'api' ? 'ApiAdmin' : null
  }
  if (Object.hasOwn(FIXED, head)) return FIXED[head]
  if (!ACTIVITY_SLUGS.includes(head)) return null
  // A DCA is a schedule: /dca/<id> is its page, /dca/<h>-e<i> one execution, and
  // /dca/<h>-<i> the scheduling extrinsic, resolved to its schedule by DcaResolve.
  if (head === 'dca' && a) {
    if (/^\d+$/.test(a)) return 'DcaSchedule'
    const m = /^(\d+)-(e)?(\d+)$/.exec(a)
    if (m) return m[2] ? 'DcaExecution' : 'DcaSchedule'
  }
  if (crosschainId(path)) return 'Journey'
  if (!a || !ACTIVITY_ID_RE.test(a)) return null
  return head === 'swap' ? 'TradeDetail' : 'ActivityDetail'
}
