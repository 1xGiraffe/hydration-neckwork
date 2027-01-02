/* eslint-disable react-refresh/only-export-components -- exports routing/rendering helpers the tests exercise directly, alongside <SearchBar> */
import { useState, useRef, useEffect, useId, useMemo } from 'react'
import { api } from '../api/explorer'
import { navigate, paths } from '../router'
import { forumPostPath } from '../governanceSubjects'
import type { SearchResult } from '../types'
import { forgetAllSearches, forgetSearch, hitKey, rememberSearch, useRecentSearches } from '../recentSearches'
import { mixSearchHits, type Hit } from '../searchMix'
import { resolveTag, searchUserTags, useTagMapVersion } from '../userTags'
import { AccountEmoji, AssetIcon, F, ShortAddr, TagIcon, noAutofill } from './ui'

// `value` is the canonical AccountId32 (public-key hex); `label` carries the
// human SS58/EVM form. Account links and display must use the latter.
const srLooksAddr = (s?: string) => !!s && (s.startsWith('0x') || /^[1-9A-HJ-NP-Za-km-z]{40,}$/.test(s))

// Exported for direct unit testing (routing + labelling are the durable behavior;
// the debounced input above them needs a real DOM to exercise).
export function routeFor(r: Hit): string {
  if (r.type === 'user-tag') return paths.tag(r.tagId)
  switch (r.type) {
    case 'block': return paths.block(r.value)
    case 'extrinsic': return paths.extrinsic(r.value)
    // Never link to the raw public key — use the SS58/EVM address from `label`.
    case 'address': return paths.account(srLooksAddr(r.label) ? r.label! : r.value)
    case 'asset': return paths.asset(Number(r.value))
    case 'tag': return paths.tag(r.value)
    // Pallet is part of the referendum's identity (Democracy and OpenGov both
    // index from 0), so both fields are needed to build its route.
    case 'referendum': return r.pallet && r.index != null ? paths.referendum(r.pallet, r.index) : paths.dashboard()
    case 'pool': return r.value === 'omnipool' ? paths.omnipool() : r.poolKind === 'uniswapv3' ? paths.v3Pool(r.value) : paths.pool(Number(r.value))
    case 'xcDestination': return paths.xcDestination(r.value)
    // An ICE intent's order page; `value` is the u128 id.
    case 'intent': return paths.intent(r.value)
    // A cross-chain transfer: its place in a block, or its message id while it has none.
    case 'crosschain': return paths.journey(r.value)
    // A forum discussion; `value` is its post id ('42' native, 's248' imported).
    case 'discussion': return paths.discussion(r.value)
    // A treasury spend: its own page (its record and discussion); `value` is the spend index.
    case 'spend': return forumPostPath(`spend:${r.value}`) ?? paths.dashboard()
    default: return paths.dashboard()
  }
}
// Exported alongside routeFor: a referendum's `value` is already pallet-qualified
// (see referendumTitleKey server-side), which is what keeps a same-numbered
// Democracy and OpenGov referendum from colliding on the same React key.
export { hitKey }
const hitName = (r: Hit): string => (r.type === 'user-tag' ? r.name : r.identity?.display ?? r.label ?? r.value)
export const TYPE_LABEL: Record<Hit['type'], string> = {
  block: 'Block', extrinsic: 'Extrinsic', address: 'Account', asset: 'Asset', tag: 'Tag', 'user-tag': 'Tag', referendum: 'Referendum', pool: 'Pool',
  xcDestination: 'Cross-chain', intent: 'Intent', discussion: 'Discussion', spend: 'Treasury spend', crosschain: 'Cross-chain',
}

// Account results use the same avatar and shortened-address treatment as account
// pills. Identity names remain secondary so the address stays visible in compact
// dropdowns.
export function SearchResultBody({ r }: { r: Hit }) {
  if (r.type === 'user-tag') {
    return (
      <span className="sr-acct">
        <TagIcon icon={r.icon} title={r.name} />
        <span className="sr-acct-name">
          <span className="mono" style={r.color ? { color: r.color } : undefined}>{r.name}</span>
          <span className="sr-desc">· {r.listName}</span>
        </span>
      </span>
    )
  }
  if (r.type === 'address') {
    // `label` is the SS58 for a direct address hit, or the identity display for
    // an identity-name hit; `value` is the canonical accountId32.
    const addr = srLooksAddr(r.label) ? r.label! : r.value
    const ident = r.identity
    const tag = resolveTag({ accountId: r.value, tag: null })
    return (
      <span className="sr-acct">
        <AccountEmoji account={{ emoji: r.emoji, emojiName: r.emojiName, emojiUrl: r.emojiUrl, accountId: r.value }} className="sr-emoji" />
        <span className="sr-val mono"><ShortAddr addr={addr} /></span>
        {ident?.display
          ? <span className="sr-acct-identity">{ident.display}{ident.verified && <span className="id-verified" title="Verified identity"> ✓</span>}</span>
          : null}
        {tag && <span className="sr-desc" style={tag.color ? { color: tag.color } : undefined}>{tag.name}</span>}
      </span>
    )
  }
  if (r.type === 'asset') {
    const asset = r.asset
    return (
      <span className="sr-acct">
        <AssetIcon assetId={Number(r.value)} iconAssetId={asset?.iconAssetId} iconAssetIds={asset?.iconAssetIds} symbol={r.label || r.value} size={20} parachainId={asset?.parachainId} origin={asset?.origin} />
        <span className="sr-acct-name"><span className="mono">{r.label || r.value}</span>{r.desc && r.desc !== r.label && <span className="sr-desc">{r.desc}</span>}</span>
      </span>
    )
  }
  if (r.type === 'xcDestination') {
    // Not a registry asset, but it carries the same `origin` every foreign asset
    // does, so its icon resolves through the ordinary CDN path — the /assets
    // directory already renders these. The chain tag stays beside it: it is the
    // marker the destination's activity rows carry, and it is what places a hit
    // whose artwork the CDN happens not to hold.
    return (
      <span className="sr-acct">
        {r.asset
          ? <AssetIcon assetId={r.asset.assetId} iconAssetId={r.asset.iconAssetId} iconAssetIds={r.asset.iconAssetIds} symbol={r.asset.symbol} size={20} parachainId={r.asset.parachainId} origin={r.asset.origin} />
          : <span className="xc-chain">{r.value}</span>}
        <span className="sr-acct-name"><span className="mono">{r.label || r.value}</span>{r.desc && <span className="sr-desc">{r.desc}</span>}</span>
      </span>
    )
  }
  if (r.type === 'tag') {
    return (
      <span className="sr-acct">
        <TagIcon icon={r.icon ?? ''} title={r.label || r.value} />
        <span className="sr-acct-name"><span className="mono">{r.label || r.value}</span></span>
      </span>
    )
  }
  if (r.type === 'pool') {
    const venue = r.poolKind === 'omnipool' ? 'Omnipool' : r.poolKind === 'stableswap' ? 'Stableswap' : r.poolKind === 'uniswapv3' ? 'Concentrated pool' : 'Isolated pool'
    return (
      <span className="sr-acct">
        {r.asset && <AssetIcon assetId={r.asset.assetId} iconAssetId={r.asset.iconAssetId} iconAssetIds={r.asset.iconAssetIds} symbol={r.asset.symbol} size={20} parachainId={r.asset.parachainId} origin={r.asset.origin} />}
        <span className="sr-acct-name">
          <span className="mono">{r.label || r.value}</span>
          <span className="sr-desc">{venue}{r.tvlUsd != null ? ` · ${F.usd(r.tvlUsd)} TVL` : ''}</span>
        </span>
      </span>
    )
  }
  // A discussion's title is user-authored text: rendered as React text, never markup.
  if (r.type === 'discussion') {
    return (
      <span className="sr-acct">
        <span className="sr-acct-name">
          <span>{r.label || `Discussion ${r.value}`}</span>
          {r.desc && <span className="sr-desc">{r.desc}</span>}
        </span>
      </span>
    )
  }
  if (r.type === 'intent' || r.type === 'spend' || r.type === 'crosschain') {
    return (
      <span className="sr-acct">
        <span className="sr-acct-name">
          <span className="mono">{r.label ?? r.value}</span>
          {r.desc && <span className="sr-desc">{r.desc}</span>}
        </span>
      </span>
    )
  }
  if (r.type === 'referendum') {
    return (
      <span className="sr-acct">
        <span className="sr-acct-name">
          <span className="mono">{r.label ?? `Referendum #${r.index}`}</span>
          <span className="sr-desc">#{r.index}{r.status ? ` · ${r.status}` : ''}</span>
        </span>
      </span>
    )
  }
  // A block hit that the chain has not reached yet says so: the page behind it is
  // a countdown, not a block, and the reader asked for a height rather than an
  // event they know happened.
  if (r.type === 'block' && r.desc) {
    return (
      <span className="sr-acct">
        <span className="sr-acct-name">
          <span className="mono">{F.int(Number(r.value))}</span>
          <span className="sr-desc">{r.desc}</span>
        </span>
      </span>
    )
  }
  return <span className="sr-val mono">{r.label || r.value}</span>
}

export function SearchBar({ variant }: { variant: 'hero' | 'topbar' }) {
  const tagMapVersion = useTagMapVersion()
  const [value, setValue] = useState('')
  const [results, setResults] = useState<SearchResult[]>([])
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const [searched, setSearched] = useState(false)
  const [failed, setFailed] = useState(false)
  // The query `results` describes. While it differs from the input, the hits belong
  // to text the user has already replaced: they must not render, be clickable, or be
  // what Enter opens.
  const [resultsQuery, setResultsQuery] = useState('')
  const debounce = useRef<number | undefined>(undefined)
  const blurTimeout = useRef<number | undefined>(undefined)
  const searchAbort = useRef<AbortController | null>(null)
  const searchSequence = useRef(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const resultsId = useId()
  const recent = useRecentSearches()

  // `openFirst` is Enter's path: the hits on screen belong to older text, so the
  // search runs first and navigates to what the typed query actually resolves to.
  async function runSearch(qRaw: string, options: { openFirst?: boolean } = {}) {
    const q = qRaw.trim()
    const sequence = ++searchSequence.current
    // Enter can come before the typing pause is over; that later search must not cancel this one.
    window.clearTimeout(debounce.current)
    searchAbort.current?.abort()
    if (!q) { setResults([]); setResultsQuery(''); setOpen(false); setSearched(false); return }
    const controller = new AbortController()
    searchAbort.current = controller
    try {
      const r = await api.search(q, controller.signal)
      if (controller.signal.aborted || sequence !== searchSequence.current) return
      const first = options.openFirst ? mixSearchHits(searchUserTags(q), r)[0] : undefined
      if (first) { go(first); return }
      setResults(r); setResultsQuery(q); setActive(0); setOpen(true); setSearched(true); setFailed(false)
    } catch {
      if (controller.signal.aborted || sequence !== searchSequence.current) return
      setResults([]); setResultsQuery(q); setOpen(true); setSearched(true); setFailed(true)
    } finally {
      if (searchAbort.current === controller) searchAbort.current = null
    }
  }
  function onChange(v: string) {
    setValue(v)
    // Invalidate the in-flight query immediately. Waiting for the next debounce
    // would leave a short window where an old response can paint under new text.
    searchSequence.current++
    searchAbort.current?.abort()
    window.clearTimeout(debounce.current)
    if (!v.trim()) {
      // Emptied again: back to the recent items, none of them picked yet.
      setResults([]); setResultsQuery(''); setOpen(true); setActive(-1); setSearched(false)
      return
    }
    setSearched(false); setActive(0)
    debounce.current = window.setTimeout(() => runSearch(v), 180)
  }
  function go(r: Hit) {
    searchSequence.current++
    searchAbort.current?.abort()
    rememberSearch(r)
    navigate(routeFor(r)); setOpen(false); setValue(''); setResults([]); setResultsQuery(''); setSearched(false)
    // Left focused, the bar would open its recent items over the page on the next return to the window.
    inputRef.current?.blur()
  }
  // Server hits for the text currently in the box; empty while a keystroke is still
  // debouncing. The viewer's own tags need no request, so they are matched at once,
  // and again when the tag map arrives or changes under the same text.
  const answered = resultsQuery === value.trim()
  const currentResults: Hit[] = useMemo(
    () => { void tagMapVersion; return mixSearchHits(searchUserTags(value), answered ? results : []) },
    [value, answered, results, tagMapVersion],
  )
  // Entered empty, the bar offers the items last opened from it.
  const showsRecent = !value.trim()
  const shown = showsRecent ? recent : currentResults
  const expanded = open && (!showsRecent || recent.length > 0)
  function enter() {
    window.clearTimeout(blurTimeout.current)
    if (showsRecent && !open) setActive(-1)
    if (showsRecent || currentResults.length) setOpen(true)
  }
  function forget(r: Hit, i: number) {
    forgetSearch(hitKey(r))
    // The highlight stays in place, on the row that moves up; past the end, on the last one.
    setActive(a => (a > i || a === recent.length - 1 ? a - 1 : a))
    inputRef.current?.focus()
  }
  function onRecentKey(e: React.KeyboardEvent) {
    const picked = expanded ? recent[active] : undefined
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive(a => (expanded ? Math.min(a + 1, recent.length - 1) : 0)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(a => Math.max(a - 1, 0)) }
    else if (e.key === 'Enter' && picked) go(picked)
    else if (e.key === 'Delete' && picked) { e.preventDefault(); forget(picked, active) }
  }
  function onKey(e: React.KeyboardEvent) {
    if (showsRecent) { onRecentKey(e); return }
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(a => Math.min(a + 1, currentResults.length - 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(a => Math.max(a - 1, 0)) }
    else if (e.key === 'Enter') { if (answered && currentResults[active]) go(currentResults[active]); else void runSearch(value, { openFirst: true }) }
  }

  useEffect(() => () => {
    window.clearTimeout(debounce.current)
    window.clearTimeout(blurTimeout.current)
    searchSequence.current++
    searchAbort.current?.abort()
  }, [])

  return (
    <div className={`search ${variant === 'hero' ? 'xl' : ''} search-wrap`} id={variant === 'hero' ? 'heroSearch' : undefined}
      onKeyDown={e => { if (e.key === 'Escape') setOpen(false) }}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) blurTimeout.current = window.setTimeout(() => setOpen(false), 160) }}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" /></svg>
      <input {...noAutofill} ref={inputRef}
        id={variant === 'hero' ? 'heroSearchInput' : 'topbarSearchInput'}
        value={value}
        onChange={e => onChange(e.target.value)}
        onKeyDown={onKey}
        onFocus={enter}
        onClick={enter}
        placeholder={variant === 'hero' ? 'Search by account, asset, block, hash or tag' : 'Search'}
        aria-label="Search explorer"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={expanded}
        aria-controls={resultsId}
        aria-activedescendant={expanded && shown[active] ? `${resultsId}-option-${active}` : undefined}
        spellCheck={false}
      />
      {variant === 'hero' && <span className="hint">↵</span>}
      {variant === 'topbar' && <span className="kbd-slash" title="Press / to search">/</span>}
      {/* A press inside never takes the focus from the input, so the list stays open. */}
      <div className={`search-results${showsRecent ? ' recent' : ''}`} hidden={!expanded} onMouseDown={e => { if (e.button === 0) e.preventDefault() }}>
        {showsRecent && (
          <div className="sr-head">Recent
            <button type="button" className="sr-clear" onClick={() => { forgetAllSearches(); inputRef.current?.focus() }}>Clear</button>
          </div>
        )}
        <div id={resultsId} role="listbox" aria-label={showsRecent ? 'Recent searches' : 'Search results'}>
          {shown.length ? shown.map((r, i) => (
            <div key={hitKey(r)} role="presentation" className="sr-row">
              <a id={`${resultsId}-option-${i}`} role="option" aria-selected={i === active} tabIndex={-1} className={`sr-item${i === active ? ' on' : ''}`} href={routeFor(r)}
                onClick={e => {
                  // A new tab or window is the browser's to open; the item counts as opened all the same.
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) { rememberSearch(r); return }
                  e.preventDefault(); go(r)
                }}
                onAuxClick={e => { if (e.button === 1) rememberSearch(r) }}
                onMouseEnter={() => setActive(i)}>
                <span className="sr-type">{TYPE_LABEL[r.type]}</span>
                <SearchResultBody r={r} />
              </a>
              {showsRecent && (
                <button type="button" className="sr-x" tabIndex={-1} title="Remove from this list" aria-label={`Remove ${hitName(r)} from recent searches`} onClick={() => forget(r, i)}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
                </button>
              )}
            </div>
          )) : <div className="sr-empty" role="status">{!searched ? 'Searching…' : failed ? 'The search did not work. Try again in a moment.' : `Nothing found for “${value.trim()}”. Try an address, asset name, block number or hash.`}</div>}
        </div>
      </div>
    </div>
  )
}
