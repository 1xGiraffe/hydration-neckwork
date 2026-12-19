interface ScaleControlProps {
  logarithmic: boolean
  onToggle: () => void
}

// Same moving highlight as the interval picker: one indicator that travels,
// rather than two backgrounds crossfading. The host sizes the cells
// (--sc-cell-w, --sc-cell-h) and may restyle the frame. The frame's
// `overflow: hidden` clips the highlight into its rounded corners, so the
// highlight needs no radius of its own at either stop. Hover brightens the idle
// label only; the frame stays neutral, because the highlight already reports the
// state and an accent border on top of it read as a stuck focus ring.
const SCALE_CSS = `
  .sc-segmented { display: inline-flex; flex-shrink: 0; }
  .sc-segmented button {
    --sc-cell-w: 34px; --sc-cell-h: 26px;
    position: relative;
    display: grid; grid-template-columns: repeat(2, var(--sc-cell-w)); grid-auto-rows: var(--sc-cell-h);
    background: var(--panel);
    border: 1px solid var(--border); border-radius: 6px;
    overflow: hidden;
    transition: border-color var(--dur-fast);
  }
  .sc-indicator {
    position: absolute; top: 0; left: 0; width: var(--sc-cell-w); height: var(--sc-cell-h);
    background: var(--accent);
    transform: translateX(calc(var(--active-index) * var(--sc-cell-w)));
    transition: transform var(--dur) var(--ease-out-soft), background var(--dur-fast);
    pointer-events: none;
  }
  .sc-cell {
    position: relative; z-index: 1;
    display: inline-flex; align-items: center; justify-content: center;
    font-family: 'GeistMono', monospace; font-size: 9.5px; font-weight: 500;
    letter-spacing: 0.08em;
    color: var(--text-medium);
    transition: color var(--dur);
  }
  .sc-cell.on { color: var(--accent-on); }
  .sc-segmented button:hover .sc-cell:not(.on) { color: var(--text-high); }
  .sc-segmented button:active { filter: brightness(0.94); }
`

// The chart's price-scale switch: both scales are always on screen, so the
// control answers "which scale am I on" without being operated, and clicking
// either label switches. One button rather than two, because it is one setting —
// the two words are labels for the ends of a switch, not separate targets.
export default function ScaleControl({ logarithmic, onToggle }: ScaleControlProps) {
  return (
    <div className="sc-segmented">
      <style>{SCALE_CSS}</style>
      <button
        type="button"
        role="switch"
        aria-checked={logarithmic}
        aria-label="Logarithmic price scale"
        title={logarithmic ? 'Switch to linear price scale' : 'Switch to logarithmic price scale'}
        style={{ '--active-index': logarithmic ? 1 : 0 } as React.CSSProperties}
        onClick={onToggle}
      >
        <span className="sc-indicator" aria-hidden="true" />
        <span className={'sc-cell' + (logarithmic ? '' : ' on')}>LIN</span>
        <span className={'sc-cell' + (logarithmic ? ' on' : '')}>LOG</span>
      </button>
    </div>
  )
}
