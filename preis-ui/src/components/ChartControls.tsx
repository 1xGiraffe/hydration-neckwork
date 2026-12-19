import { useId } from 'react'
import type { ToolId } from '../chart-tools/types'
import ScaleControl from './ScaleControl'
import { TrendlineIcon } from './icons'
import { TOOLS_SHORTCUT } from '../hooks/useToolsShortcut'

/**
 * The drawing tools' state and actions, the price-scale mode, and whether the
 * controls are expanded. Collapsing hides the tools, so the chart returns to the
 * cursor (see Chart's `toolsEnabled`) and no tool is left armed out of sight.
 */
export interface ChartControlsProps {
  tool: ToolId
  hasSelection: boolean
  onTool: (tool: ToolId) => void
  onDelete: () => void
  logScale: boolean
  onToggleScale: () => void
  expanded: boolean
  onToggleExpanded: () => void
}

/** Title of the expand/collapse button, naming the shortcut. */
function toggleTitle(expanded: boolean): string {
  return `${expanded ? 'Hide' : 'Show'} chart tools (${TOOLS_SHORTCUT})`
}

const TOOLS: ReadonlyArray<{ id: ToolId; title: string; icon: React.ReactNode }> = [
  {
    id: 'cursor',
    title: 'Cursor',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <path d="M3 3l7.07 16.97 2.51-7.39 7.39-2.51L3 3z" />
        <path d="M13 13l6 6" />
      </svg>
    ),
  },
  {
    id: 'trendline',
    title: 'Trendline — drag or click two points',
    icon: <TrendlineIcon />,
  },
  {
    id: 'channel',
    title: 'Channel — draw the base line, then set the offset',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <line x1="3" y1="15" x2="15" y2="3" />
        <line x1="9" y1="21" x2="21" y2="9" />
      </svg>
    ),
  },
  {
    id: 'measure',
    title: 'Measure — press and drag',
    icon: (
      // Diagonal ruler: rotated rounded rectangle with tick marks.
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <rect x="7.4" y="-1.4" width="6" height="20" rx="1.5" transform="rotate(45 12 12)" />
        <path d="M8.5 11.3l2.1 2.1" />
        <path d="M11.3 8.5l2.1 2.1" />
        <path d="M14.1 5.7l2.1 2.1" />
      </svg>
    ),
  },
]

function ChevronIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="15 6 9 12 15 18" />
    </svg>
  )
}

// The tool cells share one accent highlight that travels to the active tool
// (the interval picker's and the scale switch's vocabulary); the delete action
// appears with a selection.
const TOOLS_CSS = `
  .ct-tools {
    --ct-cell: 32px; --ct-gap: 2px;
    position: relative; display: flex; gap: var(--ct-gap);
  }
  .ct-tool-indicator {
    position: absolute; top: 0; left: 0; width: var(--ct-cell); height: var(--ct-cell);
    border-radius: 6px; background: var(--accent); pointer-events: none;
    transform: translateX(calc(var(--tool-index) * (var(--ct-cell) + var(--ct-gap))));
    transition: transform var(--dur) var(--ease-out-soft), background var(--dur-fast);
  }
  .ct-btn {
    position: relative; z-index: 1; flex-shrink: 0;
    width: var(--ct-cell, 32px); height: var(--ct-cell, 32px); border-radius: 6px;
    display: inline-flex; align-items: center; justify-content: center;
    color: var(--text-medium);
    transition: color var(--dur-fast), background var(--dur-fast), transform var(--dur-fast) var(--ease-out-soft);
  }
  .ct-btn svg { width: 16px; height: 16px; }
  .ct-btn:not(.active):hover { color: var(--text-high); background: var(--panel-hover); }
  .ct-btn:not(.active):active { transform: scale(0.94); }
  .ct-btn.active { color: var(--accent-on); }
  .ct-btn.delete { color: var(--red); }
  .ct-btn.delete:hover { color: var(--red); background: var(--red-soft); }
  .ct-sep { flex-shrink: 0; background: var(--separator); }
`

/** The four tools as one group, with the travelling highlight behind the active one. */
function ToolButtons({ tool, onTool }: Pick<ChartControlsProps, 'tool' | 'onTool'>) {
  const index = Math.max(0, TOOLS.findIndex(item => item.id === tool))
  return (
    <div
      className="ct-tools"
      role="group"
      aria-label="Chart drawing tools"
      style={{ '--tool-index': index } as React.CSSProperties}
    >
      <span className="ct-tool-indicator" aria-hidden="true" />
      {TOOLS.map(item => (
        <button
          key={item.id}
          type="button"
          title={item.title}
          aria-pressed={tool === item.id}
          className={'ct-btn' + (tool === item.id ? ' active' : '')}
          onClick={() => onTool(item.id)}
        >
          {item.icon}
        </button>
      ))}
    </div>
  )
}

function DeleteButton({ onDelete }: Pick<ChartControlsProps, 'onDelete'>) {
  return (
    <button type="button" title="Delete drawing (Del)" aria-label="Delete drawing" className="ct-btn delete" onClick={onDelete}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <polyline points="3 6 5 6 21 6" />
        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
        <line x1="10" y1="11" x2="10" y2="17" />
        <line x1="14" y1="11" x2="14" y2="17" />
      </svg>
    </button>
  )
}

// Lives in the chart header's band, which is chrome rather than chart, so it
// covers nothing on the canvas. It renders as two grid items of .chart-head:
// the group (tools + scale switch) and the toggle. On desktop, collapsing tucks
// the group toward the toggle and fades it, holding its place so nothing beside
// it moves. On phones the header is one column with no room beside the price,
// so the toggle takes the price row's end and the group opens as its own row
// below: the chart gives up that row only while the controls are out.
const HEADER_CSS = `
  .chart-head:has(.hc-toggle) { grid-template-columns: auto auto 1fr auto auto; }
  .hc-group { display: flex; align-items: center; gap: 8px; }
  .hc-group > * { transition: opacity var(--dur) var(--ease-standard), transform var(--dur-slow) var(--ease-out-soft), visibility 0s; }
  .hc-tools {
    display: flex; align-items: center; gap: 2px; padding: 3px;
    background: var(--panel); border: 1px solid var(--border); border-radius: 8px;
  }
  .hc-tools .ct-tools { --ct-cell: 28px; }
  .hc-tools .ct-sep { width: 1px; height: 18px; margin: 0 3px; }
  .hc-group .sc-segmented button { --sc-cell-w: 34px; --sc-cell-h: 34px; border-radius: 8px; }
  .hc-toggle {
    height: 36px; padding: 0 8px 0 10px; margin-left: -10px; border-radius: 8px;
    display: inline-flex; align-items: center; gap: 4px;
    color: var(--text-medium);
    transition: color var(--dur-fast), background var(--dur-fast), transform var(--dur-fast) var(--ease-out-soft);
  }
  .hc-toggle:hover { color: var(--text-high); background: var(--panel-hover); }
  .hc-toggle:active { transform: scale(0.96); }
  .hc-toggle svg { width: 16px; height: 16px; }
  .hc-toggle .chev { display: inline-flex; transform: rotate(180deg); transition: transform var(--dur) var(--ease-out-soft); }
  .hc-toggle .chev svg { width: 14px; height: 14px; }
  .hc-toggle[aria-expanded="false"] .chev { transform: rotate(0deg); }
  .hc-toggle[aria-expanded="true"] { color: var(--text-high); }
  .hc-group.collapsed > * {
    opacity: 0; transform: translateX(10px); visibility: hidden;
    transition: opacity var(--dur-fast) var(--ease-standard), transform var(--dur) var(--ease-standard), visibility 0s var(--dur);
  }
  @media (max-width: 980px) {
    .chart-head:has(.hc-toggle) { grid-template-columns: 1fr auto; }
    .hc-toggle { grid-row: 1; grid-column: 2; margin-left: 0; height: 30px; }
    .hc-toggle .chev { transform: rotate(90deg); }
    .hc-toggle[aria-expanded="false"] .chev { transform: rotate(-90deg); }
    .hc-group { grid-row: 2; grid-column: 1 / -1; justify-content: space-between; animation: hc-row-in var(--dur-slow) var(--ease-out-soft); }
    .hc-group.collapsed { display: none; }
  }
  @keyframes hc-row-in {
    from { opacity: 0; transform: translateY(-4px); }
    to { opacity: 1; transform: translateY(0); }
  }
`

/** The chart's drawing tools and price-scale switch, in the chart header's band. */
export default function ChartControls({
  tool, hasSelection, onTool, onDelete, logScale, onToggleScale, expanded, onToggleExpanded,
}: ChartControlsProps) {
  const groupId = useId()
  return (
    <>
      <style>{TOOLS_CSS}{HEADER_CSS}</style>
      <div id={groupId} className={'hc-group' + (expanded ? '' : ' collapsed')}>
        <div className="hc-tools">
          <ToolButtons tool={tool} onTool={onTool} />
          {hasSelection && (
            <>
              <span className="ct-sep" aria-hidden="true" />
              <DeleteButton onDelete={onDelete} />
            </>
          )}
        </div>
        <ScaleControl logarithmic={logScale} onToggle={onToggleScale} />
      </div>
      <button
        type="button"
        className="hc-toggle"
        aria-label="Chart tools"
        aria-expanded={expanded}
        aria-controls={groupId}
        title={toggleTitle(expanded)}
        onClick={onToggleExpanded}
      >
        <TrendlineIcon />
        <span className="chev"><ChevronIcon /></span>
      </button>
    </>
  )
}
