import { useEffect, useRef, useState } from 'react'
import type { AccountRef } from '../types'
import { accountIcon, accountLabel, accountText } from '../utils/account'

// Account pills link into the sibling explorer app (mirrors the explorer's
// VITE_PREIS_URL wiring). Build-time env; falls back to the local docker UI.
const EXPLORER_URL = (import.meta.env.VITE_EXPLORER_URL as string | undefined) || 'http://localhost:5174'
function explorerAccountUrl(address: string): string {
  return `${EXPLORER_URL.replace(/\/+$/, '')}/account/${encodeURIComponent(address)}`
}

/** The account's round picture. Decorative: its name or address always sits beside it. */
export function AccountIcon({ account }: { account: AccountRef }) {
  const { src, glyph } = accountIcon(account)
  const [failed, setFailed] = useState<string | null>(null)
  return (
    <span className="emoji" aria-hidden="true">
      {src && failed !== src ? <img className="emoji-img" src={src} alt="" onError={() => setFailed(src)} /> : glyph}
    </span>
  )
}

function CopyAddress({ address }: { address: string }) {
  const [done, setDone] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  return (
    <button
      type="button"
      className={`copy${done ? ' done' : ''}`}
      title={done ? 'Copied' : 'Copy'}
      aria-label={done ? 'Copied' : `Copy ${address.slice(0, 6)}…${address.slice(-4)}`}
      onClick={() => {
        void navigator.clipboard?.writeText(address)
        setDone(true)
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setDone(false), 1400)
      }}
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        {done
          ? <path d="M20 6L9 17l-5-5" />
          : <><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></>}
      </svg>
    </button>
  )
}

/** The explorer's account pill: same picture, same name, same colours, opens the account there. */
export default function AccountPill({ account }: { account: AccountRef }) {
  const label = accountLabel(account)
  return (
    <span className="addr-wrap">
      <a
        className="addr-pill"
        href={explorerAccountUrl(account.account)}
        target="_blank"
        rel="noopener noreferrer"
        title={label.kind === 'address' ? account.account : `${label.text}: ${account.account}`}
        aria-label={`${accountText(account)}, open in the explorer`}
      >
        <AccountIcon account={account} />
        {label.kind === 'address' || label.kind === 'module'
          ? <span className="a">{label.text}{label.tail && <span className="last3">{label.tail}</span>}</span>
          : (
            <>
              <span className={`tag${label.kind === 'profile' ? ' profile-name' : ''}`} style={label.color ? { color: label.color } : undefined}>{label.text}</span>
              {label.tail && <span className="tag-member-suffix">·{label.tail}</span>}
              {label.verified && <span className="id-verified" title="Verified identity">✓</span>}
            </>
          )}
        {account.isContract && <span className="contract-glyph" title="Smart contract">{'</>'}</span>}
      </a>
      <CopyAddress address={account.account} />
    </span>
  )
}
