import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  activityRowMatchesAction,
  exactActivityMismatch,
  isLocatedActivityRequest,
  liqActionFor,
  liquidityActionEventNames,
  POOL_LIFECYCLE_EVENTS,
} from '../src/services/explorerService.ts'
import type { ActivityRow } from '../src/services/explorerService.ts'

const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')
const routes = readFileSync(new URL('../src/routes/explorer.ts', import.meta.url), 'utf8')

// A page is located by counting the feed per block in SQL and then classifying only
// the blocks that hold its ranks. The two halves have to be reconciled BEFORE a page
// is served, and reconciled per block: the failure worth guarding against is a read
// that returns the right NUMBER of rows for the wrong blocks, which leaves every
// total intact. (The ANY-join analyzer bug did exactly that — right count, wrong
// blocks — and so did counting DCA failures in both an arm and an enumerated source.)
describe('exactActivityMismatch', () => {
  it('accepts a page whose blocks each hold the counted number of rows', () => {
    expect(exactActivityMismatch([7, 7, 9], new Map([[7, 2], [9, 1]]))).toBeNull()
  })

  it('names the block a read under-delivered', () => {
    expect(exactActivityMismatch([7, 9], new Map([[7, 2], [9, 1]]))).toBe('block 7 counted 2, built 1')
  })

  it('names the block a read over-delivered', () => {
    expect(exactActivityMismatch([7, 7, 7], new Map([[7, 2]]))).toBe('block 7 counted 2, built 3')
  })

  it('catches a block the count never mentioned', () => {
    expect(exactActivityMismatch([7, 8], new Map([[7, 1]]))).toBe('block 8 counted 0, built 1')
  })

  it('catches a block that vanished entirely', () => {
    expect(exactActivityMismatch([7], new Map([[7, 1], [4, 1]]))).toBe('block 4 counted 1, built 0')
  })

  // The whole point: the same rows in the wrong blocks.
  it('sees the right row count spread over the wrong blocks', () => {
    expect(exactActivityMismatch([7, 7], new Map([[7, 1], [4, 1]]))).not.toBeNull()
  })
})

// Which requests page by locating their ranks decides the route's offset bound, so the
// two must agree on the vocabulary — including that `dca` is a kind of trade, and that
// a filter no count arm states puts the request back on the candidate window however
// countable its category is.
describe('isLocatedActivityRequest', () => {
  it('covers every category, under either spelling of DCA', () => {
    for (const type of ['all', 'transfer', 'trade', 'dca', 'liquidity', 'mm', 'xcm', 'vote', 'staking', 'otc']) {
      expect(isLocatedActivityRequest(type), type).toBe(true)
    }
  })

  it('excludes a category the vocabulary does not know', () => {
    expect(isLocatedActivityRequest('extrinsics')).toBe(false)
  })

  // Two filters are still decided outside SQL: a min-USD floor needs the row's event-time
  // valuation over an amount that, for one liquidity row in eight, is not in the read
  // model at all, and an identity filter needs whether the row's account is named. Either
  // keeps the window, and the window says what it covers.
  it('excludes only the request whose filter no arm states', () => {
    expect(isLocatedActivityRequest('all', { min: 10 })).toBe(false)
    expect(isLocatedActivityRequest('all', { min: 10, token: 'DOT' })).toBe(false)
    expect(isLocatedActivityRequest('all', { identity: 'named' })).toBe(false)
    expect(isLocatedActivityRequest('all', { identity: 'unnamed' })).toBe(false)
    expect(isLocatedActivityRequest('transfer', { identity: 'named', token: 'DOT' })).toBe(false)
  })

  // This test and planExactActivity are one decision read in two places: the route grants
  // the deep-offset bound from this one and then asks the planner to actually serve it.
  // If this admits what the planner refuses, the request pays for a full candidate-window
  // build to arrive at the 503 the bound could have returned for free — so the planner's
  // refusal list is asserted against, not just this function's behaviour.
  it('refuses exactly what the planner refuses', () => {
    const refusal = explorerService.match(/if \(!EXACTLY_COUNTABLE_ACTIVITY_TYPES\.has\(type\)[^\n]*\) return null/)?.[0]
    expect(refusal, 'planExactActivity refusal line not found — has it been reshaped?').toBeTruthy()
    for (const filter of ['filters.min', 'filters.identity']) {
      expect(refusal).toContain(filter)
      expect(isLocatedActivityRequest('all', { [filter.split('.')[1]]: filter.endsWith('min') ? 10 : 'named' })).toBe(false)
    }
  })

  // A token is mirrored by every counted arm now, so it must not send the request back
  // to the window — and the route must not be able to reintroduce that by passing an
  // action, which is why the action is no longer a parameter at all.
  it('keeps a token-filtered request on the located path', () => {
    expect(isLocatedActivityRequest('all', { token: 'DOT' })).toBe(true)
    expect(isLocatedActivityRequest('trade', { token: '0' })).toBe(true)
  })

  it('takes no action argument, so no caller can make one a fallback', () => {
    expect(explorerService).toContain('export function isLocatedActivityRequest(type: string, filters: ValueListFilters = {})')
    const calls = routes.match(/isLocatedActivityRequest\(.*/g) ?? []
    expect(calls).toEqual(['isLocatedActivityRequest(type, valueFilters(q))'])
  })
})

// The action filter is exact only if the events an arm counts are exactly the events
// whose rows carry that action label. Both mappings below are therefore derived by
// APPLYING the labelling function, never by restating it backwards.
describe('action filters invert their labelling exactly', () => {
  const LIQUIDITY_ACTIONS = ['Add', 'Remove', 'Create', 'Claim', 'Destroy']

  it('selects every liquidity event under exactly one action', () => {
    const all = liquidityActionEventNames()
    expect(all.length).toBe(11)
    const selected = LIQUIDITY_ACTIONS.flatMap(action => liquidityActionEventNames(action))
    expect([...selected].sort()).toEqual([...all].sort())
    expect(LIQUIDITY_ACTIONS.map(action => liquidityActionEventNames(action).length)).toEqual([4, 3, 1, 2, 1])
  })

  it('gives an action no liquidity event produces an empty selection, not everything', () => {
    expect(liquidityActionEventNames('swap')).toEqual([])
    expect(liquidityActionEventNames('ClaimRewards')).toEqual([])
  })

  // A liquidity row's label is liqActionFor(event_name); a money-market row's IS the
  // event name. Both inverses have to round-trip for every event in the list.
  it('round-trips every liquidity event through its own label', () => {
    const all = liquidityActionEventNames()
    for (const name of all) {
      expect(liquidityActionEventNames(liqActionFor(name)), name).toContain(name)
    }
  })
})

// The arms are only exact if the per-action selections PARTITION the category: an
// action matching a row another action also matches counts it twice across the chips,
// and one matching none of them loses it. This is the same sum the live feeds are
// checked against, stated over the predicate itself.
describe('per-action selections partition their category', () => {
  const row = (fields: Partial<ActivityRow> & Pick<ActivityRow, 'type'>): ActivityRow => fields as ActivityRow
  // Every action the UI offers, next to the rows that category can produce.
  const categories: { actions: string[]; rows: ActivityRow[] }[] = [
    {
      // `dca-failed` is deliberately a SUBSET of `dca`, so the partition is the other
      // five values; the subset is checked separately below.
      actions: ['swap', 'dca', 'otc-place', 'otc-pull', 'otc-fill'],
      rows: [
        row({ type: 'trade' }),
        row({ type: 'trade', dca: true }),
        row({ type: 'trade', dca: true, dcaStatus: 'failed' }),
        row({ type: 'otc', otcAction: 'Place' }),
        row({ type: 'otc', otcAction: 'Pull' }),
        row({ type: 'otc', otcAction: 'Fill' }),
      ],
    },
    {
      actions: ['Add', 'Remove', 'Create', 'Claim', 'Destroy'],
      rows: liquidityActionEventNames().map(name => row({ type: 'liquidity', liqAction: liqActionFor(name) })),
    },
    {
      actions: ['Supply', 'Withdraw', 'Borrow', 'Repay', 'LiquidationCall', 'ClaimRewards'],
      rows: ['Supply', 'Withdraw', 'Borrow', 'Repay', 'LiquidationCall', 'ClaimRewards']
        .map(mmAction => row({ type: 'mm', mmAction })),
    },
    { actions: ['out', 'in'], rows: [row({ type: 'xcm', xcmDir: 'out' }), row({ type: 'xcm', xcmDir: 'in' })] },
    { actions: ['Aye', 'Nay'], rows: [row({ type: 'vote', voteSide: 'Aye' }), row({ type: 'vote', voteSide: 'Nay' })] },
  ]

  it('matches each row under exactly one action of its category', () => {
    let checked = 0
    for (const { actions, rows } of categories) {
      for (const r of rows) {
        const hits = actions.filter(action => activityRowMatchesAction(r, action))
        expect(hits, `${r.type} ${JSON.stringify(r)}`).toHaveLength(1)
        checked += 1
      }
    }
    // Pinned so a category dropped from the table above fails here rather than silently
    // shrinking the check to nothing.
    expect(checked).toBe(27)
  })

  it('treats a failed DCA attempt as a subset of DCA, never a seventh bucket', () => {
    const failed = row({ type: 'trade', dca: true, dcaStatus: 'failed' })
    expect(activityRowMatchesAction(failed, 'dca-failed')).toBe(true)
    expect(activityRowMatchesAction(failed, 'dca')).toBe(true)
    expect(activityRowMatchesAction(row({ type: 'trade', dca: true }), 'dca-failed')).toBe(false)
  })

  it('tells the transfers of the Cross-chain chip from the swaps beside them', () => {
    const rows = [row({ type: 'xcm', xcmDir: 'in' }), row({ type: 'xcm', xcmDir: 'out' }), row({ type: 'xcswap' })]
    expect(rows.map(r => activityRowMatchesAction(r, 'xcm'))).toEqual([true, true, false])
    expect(rows.map(r => activityRowMatchesAction(r, 'xcswap'))).toEqual([false, false, true])
  })

  it('keeps every transfer under every action, which is why no transfer arm filters', () => {
    for (const action of ['swap', 'Add', 'Supply', 'in', 'Aye']) {
      expect(activityRowMatchesAction(row({ type: 'transfer' }), action), action).toBe(true)
    }
  })
})

// Filtering the SUPPRESSION CONTEXT is the failure this whole split exists to avoid: a
// trade the filter excludes still owns its transfer legs, and a narrowed context lets
// those legs surface as transfers the count never counted.
describe('the token filter reaches candidates only', () => {
  const body = (name: string): string => {
    const at = explorerService.indexOf(`function ${name}`)
    expect(at, name).toBeGreaterThan(-1)
    // `\n}\n` rather than `\n}`: an argument object's closing brace is followed by `)`.
    const end = explorerService.indexOf('\n}\n', at)
    expect(end, name).toBeGreaterThan(at)
    return explorerService.slice(at, end)
  }

  it('leaves both transfer-suppression context sets unfiltered', () => {
    for (const name of ['semanticExtrinsicSql', 'hookOwnerSql']) {
      const sql = body(name)
      expect(sql, name).not.toContain('tokenFilter')
      expect(sql, name).not.toContain('asset_refs')
      expect(sql, name).not.toContain('tokenIds')
    }
  })

  it('applies it in each of the five counted arms and nowhere else in them', () => {
    const armed: Record<string, RegExp> = {
      accountSwapTradeArm: /rep_in IN \(\$\{ids\}\) OR rep_out IN \(\$\{ids\}\)/,
      accountLiquidityArm: /hasAny\(asset_refs, \[\$\{ids\}\]\)/,
      accountMoneyMarketArm: /mmAssetIdSql\('asset_address'\)\} IN \(\$\{ids\}\)/,
      accountTransferArm: /potFilters, tokenFilter\)/,
    }
    for (const [name, predicate] of Object.entries(armed)) {
      expect(body(name), name).toMatch(predicate)
    }
    // The DCA arm states it over the swap LEG rather than the schedule (20.6% of
    // executions belong to a schedule whose event carried no order), so it is the one
    // arm whose predicate is not an armTokenFilter call.
    expect(body('accountDcaTradeArm')).toContain('leg_in IN (${ids}) OR leg_out IN (${ids})')
    expect(body('accountDcaTradeArm')).not.toContain('dcaScheduleJoinSql')
    // Counted once per arm. The money-market arm passes the requested tokens widened
    // to the reserves they are held through (mmTokenMatchIds), so it admits exactly the
    // rows the page's assetRefs test keeps — hence the id list, not the bare tokenIds.
    expect((explorerService.match(/armTokenFilter\(tokenIds(?: &&[^,]+)?, /g) ?? []).length).toBe(4)
    expect(body('accountMoneyMarketArm')).toContain('armTokenFilter(tokenIds && mmTokenMatchIds(tokenIds)')
  })

  // Only the candidate read inside the transfer arm is narrowed, and it is narrowed in
  // exactly one place.
  it('threads the transfer arm’s filter into the candidate read alone', () => {
    expect((explorerService.match(/transferCandidateSql\(/g) ?? []).length).toBe(2)   // definition + one call
    expect(body('accountTransferArm')).toContain('transferCandidateSql(accList, bound, potFilters, tokenFilter)')
  })

  // The page half has to make the same split, and under a closed block set it can:
  // there is no LIMIT for the unfiltered context rows to crowd a rare match out of.
  it('drops the page read’s push-downs under an exact plan', () => {
    expect((explorerService.match(/const tokenIds = exact \? undefined : assetIdsForToken\(filters\.token\)/g) ?? []).length).toBe(1)
    expect((explorerService.match(/const mmEventNames = exact \? MONEY_MARKET_EVENT_NAMES : /g) ?? []).length).toBe(1)
  })

  // `!A && A` is false for every A, so this guard never once produced a filter — and the
  // saturation recheck it gates never ran. The fallback read it belongs to is the one
  // that does NOT use the transfer read model.
  it('prefilters the raw transfer fallback instead of guarding itself out', () => {
    expect(explorerService).not.toMatch(/!useTransferReadModel && tokenIds == null/)
    expect((explorerService.match(/const transferRefsFilter = useTransferReadModel \? ''/g) ?? []).length).toBe(1)
    expect((explorerService.match(/if \(transferRefsFilter && rawTransferRows\.length < catFetch\) \{/g) ?? []).length).toBe(1)
    // A short prefiltered read is rechecked and, if the cap cut, taken again over the
    // whole bound — so re-enabling the prefilter can only cost a query, never a row.
    expect((explorerService.match(/transferReadNeedsWholeBound\(/g) ?? []).length).toBe(2)   // definition + one call
    expect((explorerService.match(/await readTransfers\(/g) ?? []).length).toBe(2)
  })
})

// A viewed account can be admitted to a liquidity_activity read through `who` (the LP)
// or `pool_account` (the pool itself), but the pool_account arm must never widen beyond
// the pool's own lifecycle — otherwise a future event that starts carrying a `pool` arg
// would silently attribute every LP's add/remove on that pool to the pool account's own
// feed, and a pool account's page would stop being lifecycle-markers-only.
describe('POOL_LIFECYCLE_EVENTS confines the pool_account admission arm', () => {
  it('names exactly pool creation and destruction', () => {
    expect([...POOL_LIFECYCLE_EVENTS].sort()).toEqual(['XYK.PoolCreated', 'XYK.PoolDestroyed'])
  })

  it('is a subset of the full liquidity event list', () => {
    const all = liquidityActionEventNames()
    for (const name of POOL_LIFECYCLE_EVENTS) expect(all, name).toContain(name)
  })

  it('scopes pool_account inside its own event_name test, not the caller’s', () => {
    const at = explorerService.indexOf('function liquidityScopedSourceSql')
    expect(at).toBeGreaterThan(-1)
    const body = explorerService.slice(at, explorerService.indexOf('\n}\n', at))
    expect(body).toMatch(/pool_account IN \(\$\{list\}\)\s+AND event_name IN \(\$\{sqlEventNameList\(\[\.\.\.POOL_LIFECYCLE_EVENTS\]\)\}\)/)
    // The `who` half reads the account-first twin; the pool half stays on the
    // source and is kept disjoint from it, so the UNION ALL is the OR exactly.
    expect(body).toContain('FROM price_data.liquidity_activity_by_account\n      WHERE ${bound} AND who IN (${list})')
    expect(body).toContain('FROM price_data.liquidity_activity\n      WHERE ${bound} AND who NOT IN (${list}) AND pool_account IN (${list})')
  })

  // The failure this guards: reverting any one of the three sites to the old
  // `(who IN (${list}) OR pool_account IN (${list}))` shape (no inner event_name test)
  // would compile and pass every OTHER test here, since the outer per-call event list
  // often masks it today by coincidence of which events currently populate pool_account.
  it('leaves no liquidity_activity read with an unscoped pool_account arm', () => {
    expect(explorerService).not.toMatch(/who IN \(\$\{list\}\) OR pool_account IN \(\$\{list\}\)\)/)
  })

  // accountLiquidityArm (the liquidity count arm), semanticExtrinsicSql (the transfer
  // count arm's suppression context), and collectAccountActivity's liquidity page read
  // must all call the one shared builder — not three copies that can drift apart.
  it('is shared verbatim by all three liquidity reads that admit a pool account', () => {
    // 5 = the definition, the three reads and the plan's question whether they can hold a
    // row at all. Each read hands its source to routerHopLiquiditySql as the candidate
    // scope too, so the admission is never stated a second time.
    expect((explorerService.match(/liquidityScopedSourceSql\(/g) ?? []).length).toBe(5)
    for (const name of ['accountLiquidityArm', 'semanticExtrinsicSql', 'countedSourcesOf']) {
      const at = explorerService.indexOf(`function ${name}`)
      expect(at, name).toBeGreaterThan(-1)
      const fn = explorerService.slice(at, explorerService.indexOf('\n}\n', at))
      expect(fn, name).toContain('liquidityScopedSourceSql(bound, list)')
    }
    // The page read is a closure inside collectAccountActivity, not a top-level
    // function `body()` can extract by name — assert its call site directly.
    expect(explorerService).toContain('const liquiditySource = liquidityScopedSourceSql(pageBound, list)')
    expect(explorerService).toContain('const routerHop = routerHopLiquiditySql(pageBound, liquidityAssetExpr, { sourceSql: liquiditySource })')
    expect(explorerService).toContain('FROM ${liquiditySource} AS la\n              ${routerHop.joinSql}')
  })

  // The failure this guards: an account read moved back onto the block-keyed
  // source with a `who IN` predicate compiles, returns the same rows, and scans
  // the 5M-row table whole again — five times per exact count.
  it('leaves no account-scoped read on the block-keyed liquidity_activity', () => {
    expect(explorerService).not.toMatch(/FROM price_data\.liquidity_activity(?!_by_account)[\s\S]{0,300}?\bwho IN \(\$\{list\}\)/)
  })
})

// A row counted by an arm AND by an enumerated source is counted twice, which shifts
// every page past it. Failed DCA attempts are the case that actually happened: they
// are trade rows of the same feed, but `getRecentDcaFailures` is one of the sources
// read in full, so the executions arm must not count them.
describe('activity count arms count each row once', () => {
  it('counts DCA executions in the arm and failures only in the enumerated source', () => {
    const at = explorerService.indexOf('function accountDcaTradeArm')
    expect(at).toBeGreaterThan(-1)
    const arm = explorerService.slice(at, explorerService.indexOf('\n}', at))

    expect(arm).toContain(`e.event_name = 'DCA.TradeExecuted'`)
    expect(arm).not.toContain('DCA.TradeFailed')
    expect(explorerService).toContain('getRecentDcaFailures(depth,')
  })

  // The arm and the page read must select the same rows, so they read one event list
  // rather than two copies of it.
  it('counts the liquidity events the page read builds rows from', () => {
    expect((explorerService.match(/event_name IN \(\$\{sqlEventNameList\(LIQUIDITY_EVENTS\)\}\)/g) ?? []).length).toBe(9)
    expect((explorerService.match(/LIQUIDITY_EVENTS\.includes\(/g) ?? []).length).toBe(1)
  })

  // Every selection of liquidity events must name the shared list, because an inline
  // copy is what lets an arm and a page read drift apart. The signature of a copy is
  // a line naming two of the event STRINGS at once, which is matched per line rather
  // than as one literal: the previous form of this guard spelled the pair without the
  // space the source uses, so it passed while an inline copy of all nine names sat in
  // getExtrinsicActivity. Both surviving lines are declarations, and the assertion
  // names them, so a third one fails here with its own line quoted.
  it('leaves exactly two declared liquidity event lists and no inline copy', () => {
    const listing = explorerService.split('\n')
      .map((line, i) => ({ line: i + 1, text: line.trim() }))
      .filter(({ text }) => text.includes(`'Omnipool.LiquidityAdded'`) && text.includes(`'Omnipool.LiquidityRemoved'`))

    expect(listing.map(({ text }) => text)).toHaveLength(2)
    expect(listing.filter(({ text }) => text.startsWith('const LIQUIDITY_EVENTS = ['))).toHaveLength(1)
    // The other is VALUE_EVENT_LIQUIDITY_NAMES, whose first line opens the array; its
    // declaration sits on the line above, so anchor it there.
    const valueList = listing.find(({ text }) => !text.startsWith('const LIQUIDITY_EVENTS = ['))!
    expect(explorerService.split('\n')[valueList.line - 2]).toContain('const VALUE_EVENT_LIQUIDITY_NAMES = [')
  })

  // The two lists are deliberately different, so this is NOT a duplication to collapse:
  // value-chart markers price a flow, and the four events that carry no priceable flow
  // of their own (pool creation, pool destruction, both mining reward claims) have no
  // marker to draw.
  it('keeps the value-marker list a strict, smaller subset of the feed list', () => {
    const names = (decl: string): string[] => {
      const at = explorerService.indexOf(decl)
      expect(at, decl).toBeGreaterThan(-1)
      const body = explorerService.slice(at, explorerService.indexOf(']', at))
      return [...body.matchAll(/'([A-Za-z]+\.[A-Za-z]+)'/g)].map(m => m[1])
    }
    const feed = names('const LIQUIDITY_EVENTS = [')
    const markers = names('const VALUE_EVENT_LIQUIDITY_NAMES = [')

    expect(feed).toHaveLength(11)
    expect(markers).toHaveLength(6)
    expect(markers.filter(name => feed.includes(name))).toHaveLength(6)
    // PositionCreated joins the non-marker complement: only 40 listing grants
    // exist chain-wide, not a priceable flow series worth a marker stream.
    expect(feed.filter(name => !markers.includes(name)))
      .toEqual(['Omnipool.PositionCreated', 'XYK.PoolCreated', 'XYK.PoolDestroyed', 'OmnipoolLiquidityMining.RewardClaimed', 'XYKLiquidityMining.RewardClaimed'])
  })

  // Pool-share membership is asset-registry state ClickHouse does not hold. It is
  // interpolated from the live registry per request precisely so a newly registered
  // share token cannot leave a baked classification stale.
  it('derives the share-asset list from the live registry', () => {
    const at = explorerService.indexOf('function shareAssetIdsSql')
    expect(at).toBeGreaterThan(-1)
    const body = explorerService.slice(at, explorerService.indexOf('\n}', at))

    expect(body).toContain('allExplorerAssets()')
    expect(body).toContain('isShareAssetId')
    expect(body).toContain('SHARE_TOKEN_UNDERLYING_ID')
  })
})
