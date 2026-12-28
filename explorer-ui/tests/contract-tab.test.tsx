import { afterEach, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ContractTab, ContractCodeView, ContractReadView } from '../src/components/ContractTab'
import { ContractWriteView } from '../src/components/ContractWriteTab'
import { setContractWallet } from '../src/contractWallet'
import { validateStandardJson, validateContractIdentifier } from '../src/verifyForm'
import { ContractSection, profileTabs } from '../src/components/AccountSections'
import type { ContractInfo } from '../src/types'

const ADDR = '0x531a654d1696ed52e7275a8cede955e82620f99a'

function contractInfo(over: Partial<ContractInfo> = {}): ContractInfo {
  return {
    address: ADDR,
    account: { accountId: '0x45544800' + ADDR.slice(2) + '0000000000000000', address: ADDR, emoji: '🦊', tag: null, isContract: true },
    verified: null,
    verification: { status: 'unverified' },
    creation: { method: 'unknown' },
    codeHash: '0x' + 'ab'.repeat(32),
    codeSize: 10719,
    destroyed: false,
    txCount: 12,
    logCount: 34,
    firstActivity: '2024-01-01 00:00:00',
    lastActivity: '2026-01-01 00:00:00',
    ...over,
  }
}

const verifiedInfo = contractInfo({
  verified: { status: 'verified', name: 'GhoToken', matchType: 'exact_match' },
  verification: {
    status: 'verified', name: 'GhoToken', compilerVersion: 'v0.8.10+commit.fc410830',
    matchType: 'exact_match', source: 'verified', verifiedAt: '2026-08-04 10:00:00',
    abiPresent: true, sourceFileCount: 2, supersededBytecode: false,
  },
})

const abiPayload = {
  address: ADDR,
  abi: [
    { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ name: '', type: 'uint256' }] },
    { type: 'function', name: 'symbol', stateMutability: 'pure', inputs: [], outputs: [{ name: '', type: 'string' }] },
    { type: 'function', name: 'transfer', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [] },
    { type: 'function', name: 'deposit', stateMutability: 'payable', inputs: [], outputs: [] },
  ],
  source: 'verified',
  contractName: 'GhoToken',
}

const sourcesPayload = {
  address: ADDR,
  files: [
    { path: 'src/GhoToken.sol', content: 'contract GhoToken { uint256 supply; }' },
    { path: 'src/lib/Math.sol', content: 'library Math {}' },
  ],
  compiler: { version: 'v0.8.10+commit.fc410830', evmVersion: 'london', optimizerEnabled: true, optimizerRuns: 200, constructorArguments: '0xabcd', settings: null },
}

function render(node: React.ReactNode, seed?: (qc: QueryClient) => void) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } })
  seed?.(queryClient)
  return renderToStaticMarkup(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>)
}

function seedVerified(qc: QueryClient) {
  qc.setQueryData(['contract-abi', ADDR], abiPayload)
  qc.setQueryData(['contract-sources', ADDR], sourcesPayload)
  qc.setQueryData(['contract-bytecode', ADDR], '0x6080604052deadbeef')
  qc.setQueryData(['proxy-impl', ADDR], null)   // detection settled: not a proxy
}

// A proxy in front of the verified ABI above: its own ABI is function-free, so
// Read/Write must show the implementation's functions on the proxy address.
const IMPL_ADDR = '0x5c87c0d56551149acbb7c7e637a90215810bbeb3'
const proxyInfo = contractInfo({
  verified: { status: 'verified', name: 'ERC1967Proxy', matchType: 'match' },
  verification: {
    status: 'verified', name: 'ERC1967Proxy', compilerVersion: 'v0.8.19+commit.7dd6d404',
    matchType: 'match', source: 'verified', verifiedAt: '2026-08-04 10:00:00',
    abiPresent: true, sourceFileCount: 1, supersededBytecode: false,
  },
})
const proxyAbiPayload = {
  address: ADDR,
  abi: [{ type: 'constructor', stateMutability: 'payable', inputs: [] }, { type: 'fallback', stateMutability: 'payable' }],
  source: 'verified',
  contractName: 'ERC1967Proxy',
}
function seedProxy(qc: QueryClient) {
  qc.setQueryData(['contract-abi', ADDR], proxyAbiPayload)
  qc.setQueryData(['contract-bytecode', ADDR], '0x6080604052deadbeef')
  qc.setQueryData(['proxy-impl', ADDR], { kind: 'eip1967', implementation: IMPL_ADDR })
  qc.setQueryData(['contract-abi', IMPL_ADDR], { ...abiPayload, address: IMPL_ADDR })
}

describe('ContractCodeView (verified)', () => {
  const html = () => render(<ContractCodeView address={ADDR} contract={verifiedInfo} />, seedVerified)

  it('renders the verification info card', () => {
    const out = html()
    expect(out).toContain('GhoToken')
    expect(out).toContain('v0.8.10+commit.fc410830')
    expect(out).toMatch(/exact match/i)
    expect(out).toContain('london')
    expect(out).toContain('200')            // optimizer runs
    expect(out).toContain('0xabcd')          // constructor args
  })

  it('lists the source files as a tree and shows the selected file content', () => {
    const out = html()
    // Both files reachable in the tree (the leaf shows the basename, the full
    // path is its title), and the viewer opens on the one declaring the contract.
    expect(out).toContain('title="src/GhoToken.sol"')
    expect(out).toContain('title="src/lib/Math.sol"')
    expect(out).toContain('src-tree-file on" title="src/GhoToken.sol"')
    // The content is highlighted, so it is spans rather than one string — strip
    // the markup and the file must come back byte for byte.
    const code = /<pre class="src-code sol">([\s\S]*?)<\/pre>/.exec(out)![1]
    expect(code.replace(/<[^>]+>/g, '')).toBe('contract GhoToken { uint256 supply; }')
    expect(code).toContain('<span class="s-keyword">contract</span>')
    expect(code).toContain('<span class="s-type">uint256</span>')
    // One gutter number per line, hidden from assistive tech and unselectable, so
    // copying the code never picks the numbers up.
    const gutter = /<pre class="src-gutter" aria-hidden="true">([\s\S]*?)<\/pre>/.exec(out)![1]
    expect(gutter).toBe('1')                                    // the fixture is one line
    expect(gutter.split('\n')).toHaveLength(code.replace(/<[^>]+>/g, '').split('\n').length)
  })

  it('renders the ABI as collapsible JSON', () => {
    expect(html()).toContain('balanceOf')
  })

  it('shows the browser-fetched bytecode with copy affordance', () => {
    expect(html()).toContain('0x6080604052deadbeef')
  })

  it('offers no verify panel once verified', () => {
    expect(html()).not.toMatch(/forge verify-contract/)
  })
})

describe('ContractCodeView (unverified)', () => {
  const html = () => render(<ContractCodeView address={ADDR} contract={contractInfo()} />, qc => {
    qc.setQueryData(['contract-bytecode', ADDR], '0x6080')
    qc.setQueryData(['compiler-versions'], { versions: ['v0.8.19+commit.7dd6d404', 'v0.8.10+commit.fc410830'] })
  })

  it('shows copy-paste CLI commands with the address pre-filled', () => {
    const out = html()
    expect(out).toContain(`forge verify-contract ${ADDR}`)
    expect(out).toContain('--verifier sourcify')
    expect(out).toMatch(/hardhat/i)
  })

  it('shows the standard-JSON upload form', () => {
    const out = html()
    expect(out).toMatch(/standard.json/i)
    expect(out).toContain('src/MyToken.sol:MyToken') // identifier placeholder
  })

  it('still shows the bytecode', () => {
    expect(html()).toContain('0x6080')
  })
})

describe('ContractReadView', () => {
  it('numbers the view/pure functions with typed input placeholders', () => {
    const out = render(<ContractReadView address={ADDR} contract={verifiedInfo} />, seedVerified)
    expect(out).toContain('balanceOf')
    expect(out).toContain('symbol')
    expect(out).not.toContain('transfer')    // nonpayable stays off the Read tab
    expect(out).toMatch(/address/)           // typed placeholder for the input
  })

  it('hints at verification when the contract has no ABI', () => {
    const out = render(<ContractReadView address={ADDR} contract={contractInfo()} />, qc => qc.setQueryData(['proxy-impl', ADDR], null))
    expect(out).toMatch(/verif/i)
  })

  it('reads a proxy through the implementation ABI, with the note naming it', () => {
    const out = render(<ContractReadView address={ADDR} contract={proxyInfo} />, seedProxy)
    expect(out).toContain('EIP-1967 proxy')
    expect(out).toContain(`/account/${IMPL_ADDR}`)   // the note links the implementation
    expect(out).toContain('balanceOf')               // implementation view functions
    expect(out).toContain('symbol')
    expect(out).not.toContain('transfer')            // nonpayable stays off the Read tab
    expect(out).not.toMatch(/no functions to read/)
  })

})

describe('ContractTab', () => {
  it('renders the sub-tab bar with Code active by default', () => {
    const out = render(<ContractTab address={ADDR} contract={verifiedInfo} />, seedVerified)
    expect(out).toContain('Code')
    expect(out).toContain('Read')
    expect(out).toContain('Write')
  })
})

describe('ContractWriteView', () => {
  afterEach(() => setContractWallet(null))

  it('numbers the nonpayable and payable functions, view/pure stay off', () => {
    const out = render(<ContractWriteView address={ADDR} contract={verifiedInfo} />, seedVerified)
    expect(out).toContain('transfer')
    expect(out).toContain('deposit')
    expect(out).toContain('payable')
    expect(out).not.toContain('balanceOf')
    expect(out).not.toContain('symbol')
  })

  it('gates writing on a wallet connection of its own', () => {
    const out = render(<ContractWriteView address={ADDR} contract={verifiedInfo} />, seedVerified)
    expect(out).toMatch(/Connect wallet/)
    expect(out).not.toMatch(/Disconnect/)
  })

  it('shows the writing-as summary and a disconnect once connected', () => {
    setContractWallet({
      kind: 'evm', key: 'io.metamask', address: '0x' + '11'.repeat(20), walletName: 'MetaMask',
      evmFrom: '0x' + '11'.repeat(20),
    })
    const out = render(<ContractWriteView address={ADDR} contract={verifiedInfo} />, seedVerified)
    expect(out).toMatch(/writing to/i)
    expect(out).toMatch(/Disconnect/)
    expect(out).not.toMatch(/Connect wallet/)
  })

  it('hints at verification when the contract has no ABI', () => {
    const out = render(<ContractWriteView address={ADDR} contract={contractInfo()} />, qc => qc.setQueryData(['proxy-impl', ADDR], null))
    expect(out).toMatch(/verif/i)
  })

  it('writes to a proxy through the implementation ABI', () => {
    const out = render(<ContractWriteView address={ADDR} contract={proxyInfo} />, seedProxy)
    expect(out).toContain('EIP-1967 proxy')
    expect(out).toContain('transfer')
    expect(out).toContain('deposit')
    expect(out).not.toContain('balanceOf')
    expect(out).not.toMatch(/no functions to write to/)
  })
})

describe('verify form validation', () => {
  it('accepts a real standard JSON input and rejects everything else', () => {
    expect(validateStandardJson(JSON.stringify({ language: 'Solidity', sources: { 'a.sol': { content: 'x' } } })).ok).toBe(true)
    expect(validateStandardJson('not json').ok).toBe(false)
    expect(validateStandardJson(JSON.stringify({ sources: {} })).ok).toBe(false)
    expect(validateStandardJson(JSON.stringify({ language: 'Solidity' })).ok).toBe(false)
  })

  it('requires the path:ContractName identifier shape', () => {
    expect(validateContractIdentifier('src/Token.sol:Token')).toBeNull()
    expect(validateContractIdentifier('Token')).toMatch(/path:ContractName/)
    expect(validateContractIdentifier('')).toMatch(/path:ContractName/)
  })
})

describe('ContractSection verification chip', () => {
  it('shows Unverified for an explicit unverified status (never trusts object truthiness)', () => {
    const out = renderToStaticMarkup(<ContractSection contract={contractInfo()} now={Date.now()} />)
    expect(out).toMatch(/Unverified/)
    expect(out).not.toMatch(/✓ Verified/)
  })

  it('shows the match level when verified and flags superseded bytecode', () => {
    const out = renderToStaticMarkup(<ContractSection contract={verifiedInfo} now={Date.now()} />)
    expect(out).toMatch(/✓ Verified \(exact match\)/)
    const superseded = contractInfo({
      verification: { ...verifiedInfo.verification!, supersededBytecode: true },
    })
    expect(renderToStaticMarkup(<ContractSection contract={superseded} now={Date.now()} />)).toMatch(/superseded/i)
  })
})

describe('a verification inherited from another contract', () => {
  const source = { ...verifiedInfo.account, address: '0x' + 'ee'.repeat(20), accountId: '0x45544800' + 'ee'.repeat(20) + '0000000000000000', contractName: 'Position' }
  const inherited = (kind: 'clone' | 'same-code') => ({ ...verifiedInfo, verification: { ...verifiedInfo.verification!, inheritedFrom: { kind, account: source } } })

  it('names the verified contract, on the overview and above the source', () => {
    for (const [kind, words] of [['clone', /runs the verified code of/], ['same-code', /the same code as/]] as const) {
      const out = renderToStaticMarkup(<ContractSection contract={inherited(kind)} now={Date.now()} />)
      expect(out).toMatch(/Verified/)
      expect(out).toMatch(words)
      expect(out).toContain(source.address)
      const code = render(<ContractCodeView address={ADDR} contract={inherited(kind)} />, seedVerified)
      expect(code).toContain(source.address)
      expect(code).toContain('GhoToken.sol')
    }
  })

  it('lists a minimal proxy\'s functions once', () => {
    const out = render(<ContractReadView address={ADDR} contract={inherited('clone')} />, qc => {
      seedVerified(qc)
      qc.setQueryData(['proxy-impl', ADDR], { kind: 'eip1167', implementation: source.address })
      qc.setQueryData(['contract-abi', source.address], abiPayload)
    })
    expect(out.match(/balanceOf/g)).toHaveLength(1)
  })

  it('still lists them when the chain read for the implementation found nothing', () => {
    const out = render(<ContractReadView address={ADDR} contract={inherited('clone')} />, qc => {
      seedVerified(qc)
      qc.setQueryData(['proxy-impl', ADDR], null)
    })
    expect(out.match(/balanceOf/g)).toHaveLength(1)
    expect(out).not.toContain('Verify this contract')
  })
})

describe('ContractSection provenance', () => {
  const ref = (h160: string) => ({ accountId: '0x45544800' + h160.slice(2) + '0000000000000000', address: h160, emoji: '🦊', tag: null, isContract: true })
  const FACTORY = '0x' + 'fa'.repeat(20)
  const CALLER = { accountId: '0x' + '5e'.repeat(32), address: '15caller', emoji: '🦖', tag: null }
  const IMPL = '0x' + 'dd'.repeat(20)

  it('names the factory, its caller and the creation moment when the creating extrinsic is known', () => {
    const out = renderToStaticMarkup(<ContractSection now={Date.now()} contract={contractInfo({
      creation: { method: 'factory', factory: ref(FACTORY), caller: CALLER, attribution: 'new-account', blockHeight: 500, extrinsicIndex: 4, timestamp: '2024-02-01 00:00:00', txHash: '0xabc' },
    })} />)
    expect(out).toContain('Created by')
    expect(out).toContain('Called by')
    expect(out).toContain('15caller')
    expect(out).not.toContain('First seen')
  })

  it('keeps first-log attribution as "first seen"', () => {
    const out = renderToStaticMarkup(<ContractSection now={Date.now()} contract={contractInfo({
      creation: { method: 'factory', factory: ref(FACTORY), attribution: 'first-log', blockHeight: 500, timestamp: '2024-02-01 00:00:00', txHash: '0xabc' },
    })} />)
    expect(out).toContain('First seen')
    expect(out).not.toContain('Called by')
  })

  it('labels an EIP-1167 clone and counts an implementation\'s clones past the shown few', () => {
    const clone = renderToStaticMarkup(<ContractSection now={Date.now()} contract={contractInfo({
      proxy: { kind: 'eip1167', implementation: ref(IMPL), implementationName: null, beacon: null, history: [] },
    })} />)
    expect(clone).toContain('EIP-1167 clone')
    const many = Array.from({ length: 20 }, (_, i) => ref('0x' + (i + 16).toString(16).repeat(20)))
    const impl = renderToStaticMarkup(<ContractSection now={Date.now()} contract={contractInfo({
      implementationOf: { current: many, former: [], currentCount: 75, formerCount: 0 },
    })} />)
    expect(impl).toContain('+63 more')
  })
})

describe('profileTabs', () => {
  it('adds the Contract tab only for contract accounts', () => {
    expect(profileTabs(1, { orders: 0, liquidity: 0, borrow: 0 }, undefined, undefined, true).some(t => t.key === 'contract')).toBe(true)
    expect(profileTabs(1, { orders: 0, liquidity: 0, borrow: 0 }, undefined, undefined, false).some(t => t.key === 'contract')).toBe(false)
  })
})
