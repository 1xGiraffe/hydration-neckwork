import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { viewerFoldWithSql } from '../src/services/explorerService.ts'

const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')

function accountsPageBody(): string {
  const at = explorerService.indexOf('async function accountsPage(')
  expect(at).toBeGreaterThan(-1)
  return explorerService.slice(at, explorerService.indexOf('\n}\n', at))
}

// The accounts directory's anonymous path (getAccounts → accountsPage with no
// viewerFold) is REQUIRED to stay byte-identical: same SQL string, same cache
// key, same snapshot/prewarm behaviour. Every fold-specific addition is
// written as a conditional whose FALSE branch is exactly the original
// expression — these pin that branch, one splice at a time, so a future edit
// that widens the "absent" case fails here instead of only showing up as a
// production behaviour change for logged-out traffic.
describe('the accounts-directory viewer fold cannot drift the anonymous path', () => {
  it('accountsPage takes viewerFold and the member scope as additive, optional parameters', () => {
    // `members` scopes the same query to one tag's accounts (getAccountsForMembers).
    // Both extras are optional and trailing, so every existing caller — and the
    // anonymous path these tests guard — is unchanged.
    expect(explorerService).toContain(
      "async function accountsPage(offset: number, limit: number, sort: AccountSort, refresh: boolean, viewerFold?: ViewerFold, members?: string[], { rankOnly = false, rowStore, joint }: { rankOnly?: boolean; rowStore?: 'read' | 'write'; joint?: JointDirectoryBuild } = {}): Promise<AccountsPage> {",
    )
  })

  // Every CTE's own group-by key used to be `if(t.lid = '', <id>, t.lid)`
  // inline; gkeySql(idExpr) now builds it, but its no-fold branch is required
  // to reduce to that exact string — not an equivalent-looking rewrite.
  it('gkeySql degrades to the original inline expression when no fold is passed', () => {
    const body = accountsPageBody()
    const at = body.indexOf('const gkeySql = ')
    expect(at).toBeGreaterThan(-1)
    const fn = body.slice(at, body.indexOf('\n    }', at) + 6)
    expect(fn).toContain(`if (!viewerFold) return \`if(t.lid = '', \${idExpr}, t.lid)\``)
  })

  // Every site that used to spell out `if(t.lid = '', <id>, t.lid) AS gkey`
  // inline now calls the one shared helper instead — never a second, divergent
  // copy of the fold-aware expression. The reward sums and the money-market side
  // are per account and join into `grouped`, so they add no gkey site of their own.
  it('every gkey site in the query routes through gkeySql, and none still inlines the old expression', () => {
    const body = accountsPageBody()
    const calls = [...body.matchAll(/\$\{gkeySql\('([a-zA-Z_.]+)'\)\} AS gkey/g)].map(m => m[1])
    expect(calls.sort()).toEqual(['latest.account_id', 'p.account_id', 'v.account_id', 'v.account_id', 'v.account_id', 'v.account_id'].sort())
    expect(body).not.toContain("if(t.lid = '', v.account_id, t.lid) AS gkey")
    expect(body).not.toContain("if(t.lid = '', p.account_id, t.lid) AS gkey")
    expect(body).not.toContain("if(t.lid = '', latest.account_id, t.lid) AS gkey")
    expect(body).not.toContain("if(t.lid = '', a.account_id, t.lid) AS gkey")
  })

  // `grouped`'s OTHER half of the same grouping key. gkeySql alone
  // only overrides `gkey` — but directoryFoldFor can legitimately fold an
  // account that STILL carries a real system label_id (a personal list
  // outranks the reserved 'system' slot by default), and `grouped` groups by
  // `(gkey, label_id)`. Without also neutralizing label_id, one fold key
  // would split into one row per distinct label_id among its members, and
  // the gkey-only satellite joins (lp_grouped, trade_volume,
  // liquidation_volume) would then hand EACH split row the whole group's
  // totals — see the mixed-membership suite below for the concrete proof.
  it('labelIdSql degrades to the original bare `t.lid` when no fold is passed, and grouped routes through it', () => {
    const body = accountsPageBody()
    const at = body.indexOf('const labelIdSql = ')
    expect(at).toBeGreaterThan(-1)
    const fn = body.slice(at, body.indexOf('\n    }', at) + 6)
    expect(fn).toContain('if (!viewerFold) return \'t.lid\'')
    expect(body).toContain('${labelIdSql(\'latest.account_id\')} AS label_id,')
    expect(body).not.toContain('t.lid AS label_id,')
    // Still the exact original grouping clause — only the SELECTed label_id
    // expression feeding it changed, not the GROUP BY itself.
    expect(body).toContain('GROUP BY gkey, label_id')
  })

  // The extra `gkey` projection and the disp_name/has_identity overrides are
  // pure additive splices: each one's ABSENT-fold branch has to be the exact
  // original text, not merely something that happens to evaluate the same.
  it('the extra gkey column and the disp_name/has_identity overrides are empty-string splices absent a fold', () => {
    const body = accountsPageBody()
    // Also spliced for the shared directory's ranked paging (keys/rank modes), which
    // reorders a page by it; still absent from a fold-less legacy read's grouping.
    expect(body).toContain("const gkeySelect = viewerFold || rankedPaging ? 'g.gkey AS gkey,\\n            ' : ''")
    expect(body).toContain(
      "? \`if(\${groupNameExpr} != '' OR g.label_id != '' OR ident.account_id != '', 1, 0) AS has_identity\`\n      : \`if(g.label_id != '' OR ident.account_id != '', 1, 0) AS has_identity\`",
    )
    expect(body).toContain(
      "? \`multiIf(\${groupNameExpr} != '', \${groupNameExpr}, g.label_id != '', g.lname, ident.display != '', ident.display, '') AS disp_name\`\n      : \`multiIf(g.label_id != '', g.lname, ident.display != '', ident.display, '') AS disp_name\`",
    )
    // Spliced into the SELECT list exactly where the two literals used to sit.
    expect(body).toContain('${gkeySelect}g.label_id, g.lname, g.color, g.icon, g.members, g.sample, g.last_block, g.usd AS usd,')
    expect(body).toContain('${hasIdentitySql},\n            ${dispNameSql},')
  })

  // The fold's arrays must NOT be query_params. @clickhouse/client puts those in
  // the request URI, whose 1 MiB max_uri_size is server config rather than a
  // per-request setting — that transport is what held MAX_DIRECTORY_FOLD_PAIRS
  // down to a few thousand and silently disabled folding for a heavy tagger.
  // They ride the query text (POST body) as WITH aliases instead, with
  // max_query_size raised per call. query_params carries only the small scalars.
  it('sends the fold in the query text, never as query_params', () => {
    const body = accountsPageBody()
    const at = body.indexOf('query_params: {', body.indexOf('const directoryQuery = '))
    const params = body.slice(at, body.indexOf('format:', at))
    expect(params).toContain('{ limit, offset,')
    expect(params).not.toContain('fold_ids')
    expect(params).not.toContain('fold_group_keys')
    // The arrays are named once, as WITH aliases prepended to the query's own WITH.
    expect(body).toContain('${viewerFoldWithSql(viewerFold)}${looperWithSql}tags AS (')
    // And the setting that lets a body past the 256 KiB default reach the parser.
    expect(body).toContain(': viewerFoldSettings(viewerFold),')
  })

  // One alias per array, however many expressions reference it: gkeySql and
  // labelIdSql alone name fold_ids/fold_keys four times between them, and
  // inlining the literal at each site would multiply the payload by the number
  // of REFERENCES rather than the number of accounts.
  it('references the fold arrays by alias so each appears in the text once', () => {
    const body = accountsPageBody()
    expect(body).toContain("transform(${idExpr}, fold_ids, fold_keys, '')")
    expect(body).toContain("transform(g.gkey, fold_group_keys, fold_group_names, '')")
    expect(body).not.toContain('{fold_ids:Array(String)}')
  })

  // The shared snapshot load/persist is skipped by an early branch, not a
  // rewrite — the anonymous call (`!viewerFold`) still runs the exact same
  // two lines it always did.
  it('the persisted snapshot load/persist is skipped only by wrapping the ORIGINAL lines in `if (!viewerFold)`', () => {
    const body = accountsPageBody()
    // The whole-directory snapshot is skipped for a member-scoped page too: it
    // ranks every account under the shared grouping, which is a different row
    // set entirely, not a page of this one.
    expect(body).toContain("if (!viewerFold && !members && !rankOnly && !joint) {\n      const current = await loadAccountDirectorySnapshot(snapshotKey, true).catch(() => null)\n      if (current) return current.page\n    }")
    // The persist mirrors the load: a member-scoped page (a private list tag's
    // included) keyed (model, sort, 0, n) would otherwise take a shared page's key.
    expect(body).toContain('if (!viewerFold && !members && !rankOnly) await persistAccountDirectorySnapshot(snapshotKey, page, stageAt).catch(err => console.error(\'[accounts] snapshot persist failed:\', err))')
  })

  // A viewer's fold never touches the shared entry (own key prefix), but DOES
  // reuse the shared stale-while-revalidate mechanism — a hard-TTL cached()
  // equal to the client's own poll interval would force a blocking rebuild on
  // nearly every poll. `generation` is passed to cachedSwr rather than
  // folded into the key, so a generation advance marks the entry stale
  // (served immediately, refreshed in the background) rather than absent.
  it('a viewerFold request returns via cachedSwr(..., generation) before the shared cacheRefresh/cachedSwr calls, on its own key prefix without generation baked in', () => {
    const body = accountsPageBody()
    const foldReturn = body.indexOf('if (viewerKey) return cachedSwr(viewerKey,')
    const cacheRefreshCall = body.indexOf('if (refresh) return cacheRefresh(key,')
    expect(foldReturn).toBeGreaterThan(-1)
    expect(cacheRefreshCall).toBeGreaterThan(foldReturn)
    expect(body).toContain('const viewerKey = viewerFold ? `user-accounts:${modelVersion}:${viewerFold.fingerprint}:${sort}:${offset}:${limit}` : null')
    expect(body).toContain('return cachedSwr(viewerKey, ACCOUNTS_FRESH_MS, ACCOUNTS_VIEWER_STALE_MS, build, generation)')
  })

  // N1: per-viewer keys fan out by (fingerprint × sort × offset × limit)
  // inside the SAME bounded, shared LRU every anonymous key also lives in —
  // reusing the shared path's own 30-minute ACCOUNTS_STALE_MS there would let
  // ordinary logged-in traffic evict the shared directory/hot keys that
  // store exists to protect. The per-viewer branch gets its OWN, much
  // shorter constant instead; the shared path's own constant is untouched.
  it('the per-viewer stale window is its own constant, on the order of the 5-minute account-value generation — never the shared path\'s 30-minute one', () => {
    expect(explorerService).toContain('const ACCOUNTS_STALE_MS = 30 * 60_000')
    expect(explorerService).toContain('const ACCOUNTS_VIEWER_STALE_MS = 5 * 60_000')
    const body = accountsPageBody()
    // The shared path's two callers keep the shared stale windows.
    expect(body).toContain('if (refresh) return cacheRefresh(key, ACCOUNTS_FRESH_MS, ACCOUNTS_STALE_MS, build, generation)')
    expect(body).toContain('return cachedSwr(key, ACCOUNTS_FRESH_MS, ACCOUNTS_STALE_MS, build, generation)')
    // The per-viewer caller never references the shared constant at all.
    expect(body).not.toContain('cachedSwr(viewerKey, ACCOUNTS_FRESH_MS, ACCOUNTS_STALE_MS,')
  })

  // Pinned so the shared cache-key/generation wiring test (accountDirectoryGenerations.test.ts)
  // keeps meaning what it says: the shared `explorer:accounts:...` key is
  // built in exactly the one place it always was, and the viewer key never
  // uses that prefix (so it can never be counted as a second site there).
  it('the per-viewer key never shares the shared directory\'s `explorer:accounts:` prefix', () => {
    expect(explorerService).not.toContain('`explorer:accounts:${modelVersion}:${sort}:${offset}:${limit}:${viewerFold')
    const viewerKeySites = [...explorerService.matchAll(/`user-accounts:[^`]*`/g)]
    expect(viewerKeySites).toHaveLength(1)
  })

  // The best-effort enrichment passes (volume columns, full and wallet-only
  // sparklines, top-asset refinement) each re-derive "which accounts does this
  // row cover" — a viewer-fold row carries no system label, so without this
  // they would silently narrow a multi-member fold down to its one sampled
  // account. All of them take the SAME foldMembersByKey map.
  it('every per-row enrichment pass accepts foldMembersByKey and is called with it', () => {
    expect(explorerService).toContain('function rowMemberAccounts(r: { label_id: string; sample: string; gkey?: string }, foldMembersByKey: Map<string, string[]> | null): string[] {')
    for (const fn of ['enrichTopAssets', 'enrichAccountRows', 'enrichAccountSparklines', 'enrichWalletSparklines']) {
      const at = explorerService.indexOf(`async function ${fn}(`)
      expect(at, fn).toBeGreaterThan(-1)
      const sig = explorerService.slice(at, explorerService.indexOf('): Promise<', at))
      expect(sig, fn).toContain('foldMembersByKey: Map<string, string[]> | null = null')
    }
    const body = accountsPageBody()
    expect(body).toContain('enrichAccountRows(partRaw, partRows, foldMembersByKey)')
    expect(body).toContain('await enrichAccountSparklines(partRaw, partRows, foldMembersByKey, deferred, rowValues)')
    expect(body).toContain('await enrichWalletSparklines(walletOnly.map(i => partRaw[i]), walletOnly.map(i => partRows[i]), foldMembersByKey)')
    expect(body).toContain('await enrichTopAssets(partRaw, partRows, prices, foldMembersByKey, deferred, rowValues)')
  })

  // getAccountsForViewerFold falls back to the plain shared path — not a
  // parallel per-viewer computation of the same thing — whenever the fold has
  // no pairs, so a defensive/empty fold costs exactly what the shared
  // endpoint already costs.
  it('getAccountsForViewerFold falls back to getAccounts for an empty fold', () => {
    const at = explorerService.indexOf('export function getAccountsForViewerFold(')
    expect(at).toBeGreaterThan(-1)
    const body = explorerService.slice(at, explorerService.indexOf('\n}\n', at))
    expect(body).toContain('if (!fold.ids.length) return getAccounts(offset, limit, sort)')
    expect(body).toContain('return accountsPage(offset, limit, sort, false, fold)')
  })
})

// A mixed-membership fold (one user tag holding both a
// system-tagged account and a system-tagless one) must collapse to exactly
// one (gkey, label_id) group, not one per distinct label_id among its
// members. There is no fake-ClickHouse harness for accountsPage's assembled
// SQL (accountDirectoryGenerations.test.ts pins its source text instead), and the e2e mock's buildAccountsForViewer is
// structurally unable to reproduce this (no label_id notion at all — see its
// own comment in tests/fixtures/mockApi.ts). So this transcribes gkeySql's
// and labelIdSql's real fold-branch semantics (`if`, and ClickHouse
// `transform(id, from, to, '')`, whose default is '' on no match) 1:1 and
// runs them against a synthetic `latest ⋈ tags` row set shaped exactly like
// the real query's inputs — exercising the actual decision function, not
// just pinning more source text.
describe('C1 — a mixed-membership fold groups to exactly one row', () => {
  const TAG = 'tag-uuid'
  const TREASURY = '0x' + '11'.repeat(32)
  const WHALE = '0x' + '22'.repeat(32)
  const foldIds = [TREASURY, WHALE]
  const foldKeys = [`u:${TAG}`, `u:${TAG}`]

  // ClickHouse `transform(id, from, to, '')`: '' (the declared default) on
  // no match — never null, never an error.
  function transform(id: string, from: string[], to: string[]): string {
    const i = from.indexOf(id)
    return i === -1 ? '' : to[i]
  }
  // gkeySql's fold-present branch, transcribed from the pinned source above.
  function gkey(id: string, lid: string): string {
    const userKey = transform(id, foldIds, foldKeys)
    return userKey !== '' ? userKey : (lid === '' ? id : lid)
  }
  // labelIdSql's fold-present branch, transcribed from the pinned source above.
  function labelId(id: string, lid: string): string {
    const userKey = transform(id, foldIds, foldKeys)
    return userKey !== '' ? '' : lid
  }

  const rows = [
    { id: TREASURY, lid: 'treasury', usd: 980_000 },   // carries a real system label_id
    { id: WHALE, lid: '', usd: 250_000 },               // no system tag at all
  ]

  it('the fix: gkey AND label_id both route through the fold, so the two members share one (gkey, label_id) pair', () => {
    const grouped = rows.map(r => ({ gkey: gkey(r.id, r.lid), labelId: labelId(r.id, r.lid), usd: r.usd }))
    const pairs = new Set(grouped.map(g => `${g.gkey}|${g.labelId}`))

    expect(pairs.size).toBe(1)
    expect([...pairs][0]).toBe(`u:${TAG}|`)
    // The SUM a `GROUP BY gkey, label_id` would compute over this one group —
    // the real total, not half of it.
    expect(grouped.reduce((s, g) => s + g.usd, 0)).toBe(1_230_000)
  })

  it('proves the bug was real: gkey-only folding (label_id left as bare t.lid) splits the same two members into two groups', () => {
    // The pre-fix shape: only `gkey` is fold-aware; `label_id` is still the
    // bare `t.lid`, exactly as `grouped`'s SELECT read before labelIdSql.
    const buggyPairs = new Set(rows.map(r => `${gkey(r.id, r.lid)}|${r.lid}`))
    expect(buggyPairs.size).toBe(2)
    expect(buggyPairs).toEqual(new Set([`u:${TAG}|treasury`, `u:${TAG}|`]))
  })
})

// A viewer's fold groups are keyed by `u:<tagId>`, which the activity leaderboard
// can never contain — verified against both persisted generations, whose gkeys are
// only system tag ids and bare account ids. So a subscribed list was the one kind
// of directory row whose Activity cell stayed empty while every row around it
// showed a number. Counting them means grouping the fold's parallel ids/keys
// arrays back into member sets, which is what this pins; the count itself goes
// through getListTagListTotal, the same call the group's own page makes.
describe('viewerFoldMembers — the fold\'s member set per group', () => {
  const A = '0x' + 'aa'.repeat(32), B = '0x' + 'bb'.repeat(32), C = '0x' + 'cc'.repeat(32)

  it('groups the parallel ids/keys arrays by group key, order preserved', async () => {
    const { viewerFoldMembers } = await import('../src/services/explorerService.ts')
    expect(viewerFoldMembers({ ids: [A, B, C], keys: ['u:one', 'u:two', 'u:one'] }))
      .toEqual(new Map([['u:one', [A, C]], ['u:two', [B]]]))
  })

  it('is empty for the anonymous path, and skips an id with no key', async () => {
    const { viewerFoldMembers } = await import('../src/services/explorerService.ts')
    expect(viewerFoldMembers({ ids: [], keys: [] }).size).toBe(0)
    expect(viewerFoldMembers({ ids: [A, B], keys: ['u:one'] })).toEqual(new Map([['u:one', [A]]]))
  })
})

// The deadline on the fold's activity counting bounds how long the page WAITS. It
// must never bound how many groups are counted: guarding the START of each group
// against the budget meant all N workers began at once, every count outlived the
// budget, and the loop then stopped — so a viewer got numbers for exactly their
// first `concurrency` groups and dashes for every group after them, permanently.
describe('the viewer-fold activity budget bounds waiting, not coverage', () => {
  function body(): string {
    const at = explorerService.indexOf('function viewerFoldActivityEntries')
    expect(at).toBeGreaterThan(-1)
    return explorerService.slice(at, explorerService.indexOf('\n}\n', at))
  }

  it('computes nothing on the request path — it only registers work and reads', () => {
    // The hard-won rule. A curated list's count reads 2.7-4.8 GiB and takes 3-4.3s;
    // starting a dozen per page build saturated ClickHouse and made /accounts take
    // 15s. The reader must never call the counting function.
    expect(body()).not.toContain('getListTagListTotal')
    expect(body()).not.toContain('await')
    expect(body()).toContain('foldGroupsSeen.set')
    expect(body()).toContain('foldTotals.get')
  })

  it('counts on a single-file background lane instead — one group per tick', () => {
    const at = explorerService.indexOf('async function sweepOneFoldGroup')
    expect(at).toBeGreaterThan(-1)
    const sweep = explorerService.slice(at, explorerService.indexOf('\n}\n', at))
    expect(sweep).toContain('getListTagListTotal')
    // Exactly one count per tick: concurrency is what saturated ClickHouse before,
    // so the lane must never fan out. The tick reschedules itself after a cooldown.
    expect(sweep.match(/getListTagListTotal/g)!).toHaveLength(1)
    expect(sweep).not.toContain('Promise.all')
    expect(explorerService).toContain('worked ? FOLD_COUNT_COOLDOWN_MS : FOLD_SWEEP_IDLE_MS')
    // Bounded memory: a viewer cannot grow the tracked set without limit.
    expect(explorerService).toContain('foldGroupsSeen.size < FOLD_GROUPS_TRACKED_MAX')
  })

  it('keeps its counts across restarts and re-counts each group at most every day or two', () => {
    // Thousands of groups at a multi-GiB read each: an in-memory map re-counted all of
    // them after every deploy, hours of ClickHouse. The totals persist in a private
    // user_* table, and a count is redone only past the TTL or on a membership change.
    const n = (name: string) => Number(new RegExp(`const ${name} = ([\\d_ *]+)`).exec(explorerService)![1].replace(/_/g, '').split('*').reduce((a, b) => a * Number(b.trim()), 1))
    expect(n('FOLD_TOTAL_TTL_MS')).toBeGreaterThanOrEqual(24 * 3_600_000)
    expect(n('FOLD_COUNT_COOLDOWN_MS')).toBeGreaterThanOrEqual(10_000)
    expect(explorerService).toContain("const FOLD_TOTALS_TABLE = 'price_data.user_fold_activity_totals'")
    // A total belongs to one membership variant, so viewers with different winning
    // members never take turns invalidating one entry.
    expect(explorerService).toContain('const vkey = foldVariantKey(gkey, membershipFingerprint(members))')
  })

  it('never logs anything identifying from a viewer\'s own lists', () => {
    // user_* contents may not reach a log line (AGENTS.md), and they must not reach
    // the shared totals table either — only in-memory maps. The sweep's summary
    // counts groups; its failure logs the error. Neither carries an id or a name.
    const at = explorerService.indexOf('async function sweepOneFoldGroup')
    const sweep = explorerService.slice(at, explorerService.indexOf('\n}\n', at))
    const logs = [...body().match(/console\.\w+\([^)]*\)/g) ?? [], ...sweep.match(/console\.\w+\([^)]*\)/g) ?? []]
    expect(logs.length).toBeGreaterThan(0)
    for (const line of logs) {
      for (const leak of ['gkey', 'spec.', 'group.name', 'group.tagId', 'group.listId', 'fold.ids']) {
        expect(line, line).not.toContain(leak)
      }
    }
    // Fold totals never reach the shared account_activity_totals; only the private
    // user_fold_activity_totals table holds them.
    expect(sweep).not.toContain('persistActivityTotals')
    expect(sweep).toContain('table: FOLD_TOTALS_TABLE')
    expect(sweep).toContain('foldTotals.set')
  })
})

// The fold's arrays are SQL literals now, and one of them — the group names —
// is arbitrary user text a viewer types when they name a tag. That is the one
// place a tag name reaches a query as anything other than a bound parameter,
// so the escaping is pinned here rather than left to reading the builder.
describe('viewerFoldWithSql escaping', () => {
  const fold = (name: string) => ({
    ids: ['0x' + '11'.repeat(32)],
    keys: ['u:tag-1'],
    fingerprint: 'f',
    groups: new Map([['u:tag-1', { tagId: 'tag-1', listId: 'l', name, color: '', icon: '', memberCount: 1 }]]),
  })

  it('emits one WITH alias per array, each named once', () => {
    const sql = viewerFoldWithSql(fold('Whales'))
    expect(sql).toContain("['0x1111111111111111111111111111111111111111111111111111111111111111'] AS fold_ids")
    expect(sql).toContain("['u:tag-1'] AS fold_keys")
    expect(sql).toContain("['u:tag-1'] AS fold_group_keys")
    expect(sql).toContain("['Whales'] AS fold_group_names")
  })

  it('escapes a quote in a tag name instead of closing the literal', () => {
    const sql = viewerFoldWithSql(fold("O'Brien"))
    expect(sql).toContain("['O\\'Brien'] AS fold_group_names")
    // The names literal still opens and closes exactly once: the only unescaped
    // quotes left in that tail are its own delimiters.
    expect(sql.slice(sql.indexOf('AS fold_group_keys')).match(/(?<!\\)'/g)).toHaveLength(2)
  })

  it('escapes a backslash so it cannot escape the closing quote', () => {
    // `\'` would end the string early if the backslash were passed through.
    expect(viewerFoldWithSql(fold("a\\"))).toContain("['a\\\\'] AS fold_group_names")
  })

  it('escapes newlines, so a name cannot introduce its own SQL', () => {
    const sql = viewerFoldWithSql(fold("x\n-- drop"))
    expect(sql).toContain("['x\\n-- drop'] AS fold_group_names")
    expect(sql).not.toMatch(/\n-- drop/)
  })

  // Absent a fold the query is character-for-character what it always was, and
  // `transform` never sees an empty array (whose element type it cannot infer).
  it('is empty absent a fold, or for a fold naming no accounts', () => {
    expect(viewerFoldWithSql(undefined)).toBe('')
    expect(viewerFoldWithSql({ ...fold('x'), ids: [], keys: [] })).toBe('')
  })
})
