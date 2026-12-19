import { useState, useEffect, useRef, useCallback, useId, useMemo, type MutableRefObject } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { Asset, AssetMarketStats } from '../types'
import { getDefaultPairs, searchPairs, displayLabel, pairKeyString, samePair } from '../utils/pairs'
import type { PairKey, PairResult } from '../utils/pairs'
import { useMediaQuery } from '../hooks/useMediaQuery'
import PairIcons from './PairIcons'
import Sparkline from './Sparkline'
import { CloseIcon } from './icons'
import { formatPrice, formatChange } from '../utils/format'
import { changeTone, crossChange } from '../utils/change'
import { useStatsById } from '../hooks/useStatsById'

interface AssetPickerDialogProps {
  isOpen: boolean
  onClose: () => void
  onSelect: (pair: PairResult) => void
  assets: Asset[]
  current: PairKey
  keyBufferRef: MutableRefObject<string>
  marketStats: AssetMarketStats[] | undefined
  // Offer stablecoin-quoted pairs (PRIMEUSDT, PRIMEUSDC) in search results.
  stableQuotes: boolean
}

interface ResolvedRow {
  pairResult: PairResult
  isCurrent: boolean
  price: number | null
  change1h: number | null
  change24h: number | null
  change7d: number | null
  sparkline: number[]
}

function rowKey(p: PairResult): PairKey {
  return { baseId: p.base.assetId, quoteId: p.quote.assetId, quoteAsset: p.quoteAsset ?? false }
}

function buildRows(
  pairs: PairResult[],
  statsById: Map<number, AssetMarketStats>,
  current: PairKey
): ResolvedRow[] {
  return pairs.map(p => {
    // A stablecoin quote is not automatically a dollar one: EURC tracks the
    // euro, so a EURC-quoted row is a real cross pair.
    const isUsd = p.quote.isUsdPegged ?? false
    const bs = statsById.get(p.base.assetId)
    const qs = statsById.get(p.quote.assetId)
    let price: number | null = null
    let sparkline: number[] = []

    if (isUsd) {
      price = bs?.price ?? null
      sparkline = bs?.sparkline ?? []
    } else {
      if (bs?.price != null && qs?.price != null && qs.price !== 0) {
        price = bs.price / qs.price
      }
      if (bs && qs && bs.sparkline.length > 0 && qs.sparkline.length > 0) {
        const len = Math.min(bs.sparkline.length, qs.sparkline.length)
        const cross: number[] = []
        for (let i = 0; i < len; i++) {
          const q = qs.sparkline[i]
          if (q !== 0) cross.push(bs.sparkline[i] / q)
        }
        sparkline = cross
      }
    }

    // The sparkline is a 7-day series of four-hourly closes, so its last two
    // points are four hours apart and its 24th-from-last is ~four days back —
    // neither is a 1H or a 24H move. Both columns come from the per-asset USD
    // changes instead, exactly as the chart header derives them.
    const change1h = isUsd ? (bs?.change1h ?? null) : crossChange(bs, qs, '1h', false)
    const change24h = isUsd ? (bs?.change24h ?? null) : crossChange(bs, qs, '24h', false)
    const change7d = isUsd ? (bs?.change7d ?? null) : crossChange(bs, qs, '7d', false)

    return {
      pairResult: p,
      isCurrent: samePair(current, rowKey(p)),
      price,
      change1h,
      change24h,
      change7d,
      sparkline,
    }
  })
}

// Long enough to swallow a fast typist's burst, short enough that the list
// still feels like it answers the keystroke.
const SEARCH_DEBOUNCE_MS = 120

function suggestedIndexFor(pairs: PairResult[], query: string): number {
  if (pairs.length === 1) return 0
  const q = query.trim().toUpperCase()
  if (!q) return -1
  const exactIdx = pairs.findIndex(r => r.base.symbol.toUpperCase() === q)
  return exactIdx >= 0 ? exactIdx : -1
}

export default function AssetPickerDialog({
  isOpen,
  onClose,
  onSelect,
  assets,
  current,
  keyBufferRef,
  marketStats,
  stableQuotes,
}: AssetPickerDialogProps) {
  const isMobile = useMediaQuery('(max-width: 768px)')
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState<number | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listboxId = useId()

  const statsById = useStatsById(marketStats)

  const volumeUsd24h = useCallback(
    (assetId: number) => statsById.get(assetId)?.volumeUsd24h ?? 0,
    [statsById]
  )

  useEffect(() => {
    if (!isOpen) return
    const timer = window.setTimeout(() => {
      setActiveIndex(null)
      const buffered = keyBufferRef.current
      keyBufferRef.current = ''
      setQuery(buffered)
      inputRef.current?.focus()
    }, 50)
    return () => window.clearTimeout(timer)
  }, [isOpen, keyBufferRef])

  useEffect(() => {
    if (!isOpen) keyBufferRef.current = ''
  }, [isOpen, keyBufferRef])

  // The input stays on `query` so typing never feels laggy; the cross-product
  // search and the whole row list run off this settled copy instead, so a
  // burst of keystrokes builds one list rather than one per character.
  const [settledQuery, setSettledQuery] = useState(query)
  useEffect(() => {
    if (settledQuery === query) return
    const timer = window.setTimeout(() => setSettledQuery(query), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [query, settledQuery])

  const pairs = useMemo(() => {
    if (settledQuery.trim() === '') return getDefaultPairs(assets, volumeUsd24h)
    return searchPairs(settledQuery, assets, { stableQuotes })
  }, [settledQuery, assets, volumeUsd24h, stableQuotes])

  const rows = useMemo(
    () => buildRows(pairs, statsById, current),
    [pairs, statsById, current]
  )

  const suggestedActiveIndex = useMemo(() => suggestedIndexFor(pairs, settledQuery), [pairs, settledQuery])
  const effectiveActiveIndex = activeIndex ?? suggestedActiveIndex

  useEffect(() => {
    if (effectiveActiveIndex < 0 || !listRef.current) return
    const items = listRef.current.querySelectorAll('[role="option"]')
    items[effectiveActiveIndex]?.scrollIntoView({ block: 'nearest' })
  }, [effectiveActiveIndex])

  const handleQueryChange = (value: string) => {
    setQuery(value)
    setActiveIndex(null)
  }

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIndex(prev => Math.min((prev ?? suggestedActiveIndex) + 1, rows.length - 1))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex(prev => Math.max((prev ?? suggestedActiveIndex) - 1, -1))
      return
    }
    if (e.key === 'Enter' && effectiveActiveIndex >= 0 && effectiveActiveIndex < rows.length) {
      e.preventDefault()
      onSelect(rows[effectiveActiveIndex].pairResult)
      onClose()
    }
  }, [rows, effectiveActiveIndex, suggestedActiveIndex, onClose, onSelect])

  const sortLabel = settledQuery.trim() === '' ? 'sorted by 24h volume' : 'sorted by match'

  return (
    <Dialog.Root open={isOpen} onOpenChange={(open) => { if (!open) onClose() }}>
      {/* Outside the portal: the portal drops its children the moment the
          dialog closes, while the overlay and panel still need these rules to
          play their exit. */}
      <style>{`
        .picker-overlay { position: fixed; inset: 0; z-index: 100; background: rgba(13, 4, 26, 0.74); backdrop-filter: blur(8px) saturate(140%); -webkit-backdrop-filter: blur(8px) saturate(140%); display: flex; align-items: flex-start; justify-content: center; padding-top: 8vh; animation: preis-dialog-overlay-in var(--dur-fast) ease-out; }
        .picker-overlay[data-state="closed"] { animation: preis-dialog-overlay-out var(--dur-fast) ease-in both; }
        [data-theme="light"] .picker-overlay { background: rgba(36, 14, 50, 0.34); }
        .picker-modal { width: 880px; max-width: calc(100vw - 32px); max-height: 78vh; background: var(--bg-elev); border: 1px solid var(--border); border-radius: 24px; box-shadow: var(--shadow-modal); overflow: hidden; display: flex; flex-direction: column; outline: none; animation: preis-dialog-panel-in var(--dur-slow) var(--ease-out-soft); }
        .picker-modal[data-state="closed"] { animation: preis-dialog-panel-out var(--dur-fast) var(--ease-standard) both; }
        /* height:100% (not 100svh) — a fixed, top:0 dialog fills the real
           viewport; iOS standalone under-reports svh, which would leave a strip
           at the bottom. padding-top keeps the header clear of the status bar. */
        .picker-modal-mobile { width: 100vw; max-width: 100vw; height: 100%; max-height: 100%; border-radius: 0; animation-name: preis-dialog-panel-mobile-in; padding-top: var(--safe-top); }
        .picker-modal-mobile[data-state="closed"] { animation-name: preis-dialog-panel-mobile-out; }
        .picker-head { padding: 12px 12px 0 12px; background: var(--bg-elev); }
        .picker-head-inner {
          display: flex; align-items: center; gap: 12px;
          padding: 14px 18px; border-radius: 12px;
          background: var(--panel); border: 1px solid var(--border);
          transition: border-color var(--dur-fast), background var(--dur-fast);
        }
        /* The input draws no ring of its own; the field it sits in shows focus. */
        .picker-head-inner:focus-within { border-color: color-mix(in srgb, var(--accent) 55%, var(--border)); background: var(--bg-elev); }
        .picker-head-inner .search-icon { color: var(--text-medium); flex-shrink: 0; transition: color var(--dur-fast); }
        .picker-head-inner:focus-within .search-icon { color: var(--accent); }
        .picker-head-inner input { all: unset; flex: 1; min-width: 0; font-family: 'Geist', sans-serif; font-size: 16px; font-weight: 500; color: var(--text-high); }
        .picker-head-inner input:focus-visible { outline: none; }
        .picker-head-inner input::placeholder { color: var(--text-low); }
        .picker-head-inner .esc { font-family: 'GeistMono', monospace; font-size: 10px; color: var(--text-low); text-transform: uppercase; letter-spacing: 0.1em; white-space: nowrap; }
        .picker-visually-hidden { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
        .picker-divider { height: 1px; background: var(--separator); margin: 12px 0 0; }
        @media (max-width: 768px) {
          .picker-head { padding: 10px 10px 0 10px; }
          .picker-head-inner { padding: 12px 14px; gap: 10px; }
          .picker-head-inner .esc { display: none; }
        }

        .picker-table-head { display: grid; grid-template-columns: 1fr 100px 70px 70px 70px 110px; gap: 16px; padding: 10px 22px; font-family: 'GeistMono', monospace; font-size: 10px; text-transform: uppercase; letter-spacing: 0.1em; color: var(--text-low); border-bottom: 1px solid var(--separator); }
        .picker-table-head > div:not(:first-child) { text-align: right; }
        .picker-table-head > div.center { text-align: center; }

        .picker-table { overflow-y: auto; flex: 1; }
        .picker-row { display: grid; grid-template-columns: 1fr 100px 70px 70px 70px 110px; gap: 16px; align-items: center; padding: 11px 22px; border-bottom: 1px solid var(--separator); cursor: pointer; border-left: 3px solid transparent; transition: background var(--dur-fast) ease, border-color var(--dur-fast); animation: preis-list-row-in var(--dur) var(--ease-out-soft) both; animation-delay: var(--row-delay, 0ms); }
        .picker-row:hover { background: var(--panel-hover); }
        .picker-row.active { background: var(--panel-hover); border-left-color: var(--text-medium); }
        /* The tint and accent edge already mark the current pair — the symbol
           keeps the full-contrast text color so it stays the most readable row. */
        .picker-row.current { background: var(--accent-soft); border-left-color: var(--accent); }
        .picker-asset { display: flex; align-items: center; gap: 12px; min-width: 0; }
        .picker-sym { display: block; font-size: 14px; font-weight: 600; color: var(--text-high); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .picker-name { display: flex; flex-direction: column; gap: 1px; min-width: 0; overflow: hidden; }
        .picker-hint { font-family: 'GeistMono', monospace; font-size: 11px; color: var(--text-low); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .picker-num { font-family: 'GeistMono', monospace; font-size: 13px; font-weight: 500; color: var(--text-high); text-align: right; }
        .picker-chg { font-family: 'GeistMono', monospace; font-size: 12px; text-align: right; color: var(--text-low); }
        .picker-chg.up { color: var(--green); }
        .picker-chg.down { color: var(--red); }
        .picker-spark { display: flex; align-items: center; justify-content: center; }
        .picker-foot { display: flex; align-items: center; justify-content: space-between; padding: 12px 22px; border-top: 1px solid var(--separator); background: var(--bg); font-family: 'GeistMono', monospace; font-size: 10px; text-transform: uppercase; letter-spacing: 0.1em; color: var(--text-low); }
        .picker-foot .hints { display: flex; gap: 16px; flex-wrap: wrap; }
        .picker-foot .hint { display: inline-flex; gap: 6px; align-items: center; }

        .picker-close-btn {
          display: none; width: 32px; height: 32px; border-radius: 9999px;
          align-items: center; justify-content: center;
          color: var(--text-medium); background: transparent; border: none;
          flex-shrink: 0;
          transition: color var(--dur-fast), background var(--dur-fast), transform var(--dur-fast) var(--ease-out-soft);
        }
        .picker-close-btn:hover { color: var(--text-high); background: var(--panel-hover); }
        .picker-close-btn:active { transform: scale(0.94); }
        @media (max-width: 768px) {
          .picker-close-btn { display: inline-flex; }
          .picker-foot .hints { display: none; }
        }

        @media (max-width: 768px) {
          .picker-table-head { grid-template-columns: minmax(0, 1fr) 80px 58px 80px; gap: 8px; padding: 10px 14px; }
          .picker-table-head .col-1h, .picker-table-head .col-7d { display: none; }
          .picker-row { grid-template-columns: minmax(0, 1fr) 80px 58px 80px; gap: 8px; padding: 11px 14px; }
          .picker-row .col-1h, .picker-row .col-7d { display: none; }
          .picker-foot { flex-direction: column; align-items: flex-start; gap: 6px; }
        }
        @media (max-width: 340px) {
          .picker-table-head { grid-template-columns: minmax(0, 1fr) 70px 52px 80px; gap: 8px; padding: 10px 12px; }
          .picker-row { grid-template-columns: minmax(0, 1fr) 70px 52px 80px; gap: 8px; padding: 11px 12px; }
        }
      `}</style>
      <Dialog.Portal>
        <Dialog.Overlay className="picker-overlay" />
        <Dialog.Content
          onKeyDown={handleKeyDown}
          onOpenAutoFocus={(e) => e.preventDefault()}
          className={'picker-modal' + (isMobile ? ' picker-modal-mobile' : '')}
          style={{ position: 'fixed', top: isMobile ? 0 : '8vh', left: isMobile ? 0 : '50%', transform: isMobile ? undefined : 'translateX(-50%)', zIndex: 101 }}
        >
          <Dialog.Title className="picker-visually-hidden">Select trading pair</Dialog.Title>
          <Dialog.Description className="picker-visually-hidden">
            Search for an asset or pair, then choose one to display its price chart.
          </Dialog.Description>
          <div className="picker-head">
            <div className="picker-head-inner">
              <svg className="search-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
              </svg>
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={e => handleQueryChange(e.target.value)}
                placeholder="Type a symbol — e.g. DOT, vDOT, USDT, HDX…"
                autoComplete="off"
                aria-label="Search assets and pairs"
                role="combobox"
                aria-autocomplete="list"
                aria-controls={listboxId}
                aria-expanded="true"
                aria-activedescendant={effectiveActiveIndex >= 0 ? `${listboxId}-option-${effectiveActiveIndex}` : undefined}
              />
              <span className="esc">Esc to close</span>
              <button
                type="button"
                className="picker-close-btn"
                onClick={onClose}
                aria-label="Close pair picker"
                title="Close"
              >
                <CloseIcon />
              </button>
            </div>
            <div className="picker-divider" />
          </div>

          <div className="picker-table-head">
            <div>Asset</div>
            <div>Price</div>
            <div className="col-1h">1H</div>
            <div>24H</div>
            <div className="col-7d">7D</div>
            <div className="center">Last 7 days</div>
          </div>

          <div ref={listRef} id={listboxId} className="picker-table" role="listbox" aria-label="Trading pairs">
            {rows.length === 0 ? (
              <div style={{
                display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-start',
                padding: '48px 24px', color: 'var(--text-low)', fontSize: 14, textAlign: 'center', gap: 8,
              }}>
                <div style={{ color: 'var(--text-medium)', fontWeight: 500 }}>No matches for &ldquo;{settledQuery}&rdquo;</div>
                <div>Try a different symbol — e.g. HDX, DOT, ETH</div>
              </div>
            ) : rows.map((r, i) => {
              const isUsd = r.pairResult.quote.isUsdPegged ?? false
              const label = displayLabel(r.pairResult.display)
              const className = 'picker-row' + (r.isCurrent ? ' current' : (i === effectiveActiveIndex ? ' active' : ''))
              return (
                <div
                  key={pairKeyString(rowKey(r.pairResult))}
                  id={`${listboxId}-option-${i}`}
                  role="option"
                  aria-selected={r.isCurrent}
                  className={className}
                  style={{ '--row-delay': `${Math.min(i * 12, 120)}ms` } as React.CSSProperties}
                  onClick={() => { onSelect(r.pairResult); onClose() }}
                  onMouseEnter={() => setActiveIndex(i)}
                >
                  <div className="picker-asset">
                    <PairIcons base={r.pairResult.base} quote={r.pairResult.quote} isUsdPair={isUsd} size={24} />
                    <div className="picker-name">
                      <span className="picker-sym">{label}</span>
                      {r.pairResult.nameHint && <span className="picker-hint">{r.pairResult.nameHint}</span>}
                    </div>
                  </div>
                  <div className="picker-num">{r.price != null ? formatPrice(r.price, isUsd) : '—'}</div>
                  <div className={`picker-chg col-1h ${changeTone(r.change1h)}`}>{formatChange(r.change1h)}</div>
                  <div className={`picker-chg ${changeTone(r.change24h)}`}>{formatChange(r.change24h)}</div>
                  <div className={`picker-chg col-7d ${changeTone(r.change7d)}`}>{formatChange(r.change7d)}</div>
                  <div className="picker-spark"><Sparkline data={r.sparkline} change7d={r.change7d} width={isMobile ? 80 : 100} height={28} /></div>
                </div>
              )
            })}
          </div>

          <div className="picker-foot">
            <div className="hints">
              <span className="hint"><span className="kbd">↑</span><span className="kbd">↓</span> Navigate</span>
              <span className="hint"><span className="kbd">↵</span> Open</span>
              <span className="hint"><span className="kbd">/</span> Search</span>
              <span className="hint"><span className="kbd">Esc</span> Close</span>
            </div>
            <span>{rows.length} {rows.length === 1 ? 'pair' : 'pairs'} · {sortLabel}</span>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
