import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { groupATokenHolderRows, groupHolderBalanceClaims, withCurrencyReserveReceipts } from '../src/services/explorerService.ts'
import { hollarSupplySql } from '../src/services/hollarService.ts'
import {
  CURRENCY_RESERVE_ACCOUNT, currencyReserveResidual, custodyAccountSql, erc20WalletPotSql, isCurrencyReserveAccount,
  isCustodyAccount, isCustodyH160, isUncountedHolding,
} from '../src/services/valuation.ts'
import { assetHolders } from '../src/data/services/assetsData.ts'

// pallet-currencies' reserve_named for an ERC-20-bound currency moves the real
// tokens from the owner to ReserveAccount (`modl` + `curreser`) and mints the owner
// a Tokens receipt, reserved, for the same amount. The reserve's ERC-20 balance and
// the receipts are the same tokens: counting both stated HOLLAR's supply 68,055
// above the contract's totalSupply and valued the reserve's 107k beside its owners'.

const pad32 = (hex: string) => '0x' + hex.padEnd(64, '0')
const A = pad32('a1'.repeat(32))  // ERC-20 holder that also has HOLLAR reserved
const B = pad32('b2'.repeat(32))  // plain ERC-20 holder
const C = pad32('c3'.repeat(32))  // every token it owns is reserved (a receipt only)
const RESERVE_H160 = CURRENCY_RESERVE_ACCOUNT.slice(0, 42)
const RESERVE_ETH_FORM = '0x45544800' + RESERVE_H160.slice(2) + '0'.repeat(16)
const sum = (claims: { bal: bigint }[]) => claims.reduce((total, claim) => total + claim.bal, 0n)
const plainRef = (accountId: string) => ({ accountId, address: accountId }) as never

describe('the currency reserve account', () => {
  it('is pallet-currencies\' ReserveAccount, PalletId(*b"curreser")', () => {
    expect(CURRENCY_RESERVE_ACCOUNT).toBe(pad32(Buffer.from('modlcurreser', 'latin1').toString('hex')))
  })

  it('is custody in both of its forms, so no value counts its holdings', () => {
    expect(isCustodyAccount(CURRENCY_RESERVE_ACCOUNT)).toBe(true)
    expect(isCustodyAccount(RESERVE_ETH_FORM)).toBe(true)  // its money-market (aToken) positions' key
    expect(isCustodyH160(RESERVE_H160)).toBe(true)          // its ERC-20 balances' key
    expect(isUncountedHolding(CURRENCY_RESERVE_ACCOUNT, 222)).toBe(true)
    expect(custodyAccountSql('a')).toContain(`'${CURRENCY_RESERVE_ACCOUNT}'`)
    expect(isCurrencyReserveAccount(RESERVE_ETH_FORM.toUpperCase().replace('0X', '0x'))).toBe(true)
    expect(isCurrencyReserveAccount(A)).toBe(false)
  })
})

describe('reserved tokens are counted once, at their owners', () => {
  // ERC-20 balances: A 500, B 300, the reserve R = 120 (C's receipt) + 80 (A's).
  const R = 200n
  const erc20 = [
    { accountId: A, bal: 500n, lastBlock: 0 },
    { accountId: B, bal: 300n, lastBlock: 0 },
    { accountId: CURRENCY_RESERVE_ACCOUNT, bal: R, lastBlock: 0 },
  ]
  const receipts = [
    { accountId: C, bal: 120n, lastBlock: 7 },
    { accountId: A, bal: 80n, lastBlock: 7 },
  ]
  const totalSupply = sum(erc20)  // the contract's totalSupply: every ERC-20 balance, the reserve's included

  it('conserves the supply: Σ_{a≠reserve} bal_a + Σ receipts + residual = totalSupply', () => {
    const claims = withCurrencyReserveReceipts(erc20, receipts)
    const nonReserve = sum(erc20.filter(c => !isCurrencyReserveAccount(c.accountId)))
    const residual = currencyReserveResidual(R, sum(receipts))
    expect(residual).toBe(0n)
    expect(nonReserve + sum(receipts) + residual).toBe(totalSupply)
    expect(sum(claims)).toBe(totalSupply)
    // Both pots summed whole was the bug: totalSupply + Σ receipts.
    expect(sum([...erc20, ...receipts])).toBe(totalSupply + R)
  })

  it('lists each owner once with its receipt and leaves the reserve out', () => {
    const rows = groupHolderBalanceClaims(withCurrencyReserveReceipts(erc20, receipts), plainRef)
    expect(rows.map(r => [r.account?.accountId, r.balance])).toEqual([
      [A, '580'], [B, '300'], [C, '120'],
    ])
    expect(sum(rows.map(r => ({ bal: BigInt(r.balance) })))).toBe(totalSupply)
  })

  it('keeps on the reserve only what no receipt names (a rebasing aToken\'s accrual)', () => {
    const accrued = 7n
    const claims = withCurrencyReserveReceipts(
      erc20.map(c => isCurrencyReserveAccount(c.accountId) ? { ...c, bal: R + accrued } : c), receipts)
    expect(claims.find(c => isCurrencyReserveAccount(c.accountId))?.bal).toBe(accrued)
    expect(sum(claims)).toBe(totalSupply + accrued)
  })

  it('never takes the reserve below zero when the index states more receipts than it holds', () => {
    const claims = withCurrencyReserveReceipts(erc20, [...receipts, { accountId: B, bal: 50n, lastBlock: 9 }])
    expect(claims.some(c => isCurrencyReserveAccount(c.accountId))).toBe(false)
    expect(currencyReserveResidual(R, R + 50n)).toBe(0n)
  })

  it('leaves the claims alone when nothing is reserved', () => {
    expect(withCurrencyReserveReceipts(erc20, [])).toBe(erc20)
  })

  it('gives an aToken\'s reserve balance to its receipt owners on the holder page', () => {
    // aTokens are keyed by H160; the reserve's is the first 20 bytes of its id.
    const held = [
      { h160: A.slice(0, 42), bal: 500n },
      { h160: RESERVE_H160, bal: R + 3n },
    ]
    const toAccountId = (h160: string) => '0x45544800' + h160.slice(2) + '0'.repeat(16)
    // Resolve a truncation back to its substrate owner, as accountRef does.
    const refFor = (accountId: string) => {
      const owner = [A, C, CURRENCY_RESERVE_ACCOUNT].find(id => toAccountId(id.slice(0, 42)) === accountId)
      return plainRef(owner ?? accountId)
    }
    const rows = groupATokenHolderRows(held, refFor, toAccountId, receipts)
    expect(rows.map(r => [r.account?.accountId, r.balance])).toEqual([
      [A, '580'], [C, '120'], [CURRENCY_RESERVE_ACCOUNT, '3'],
    ])
    expect(sum(rows.map(r => ({ bal: BigInt(r.balance) })))).toBe(sum(held))
  })

  it('counts a tagged owner holding both a balance and a receipt as one member', () => {
    const tag = { id: 'treasury', name: 'Treasury', color: '', icon: '' }
    const rows = groupATokenHolderRows(
      [{ h160: A.slice(0, 42), bal: 500n }, { h160: RESERVE_H160, bal: 80n }],
      accountId => ({ ...(plainRef(accountId) as object), tag: accountId === CURRENCY_RESERVE_ACCOUNT ? undefined : tag }) as never,
      h160 => h160 === RESERVE_H160 ? CURRENCY_RESERVE_ACCOUNT : A,
      [{ accountId: A, bal: 80n, lastBlock: 1 }],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].tag?.memberCount).toBe(1)
    expect(rows[0].balance).toBe('580')
  })
})

describe('every supply and holder union reads the ERC-20 side through erc20WalletPotSql', () => {
  const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')
  const body = (start: string, end: string) => {
    const at = explorerService.indexOf(start)
    expect(at).toBeGreaterThan(-1)
    return explorerService.slice(at, explorerService.indexOf(end, at))
  }

  it('states the residual rule in SQL', () => {
    const sql = erc20WalletPotSql('asset_id = {a:String}')
    expect(sql).toContain(`if(e.account_id = '${CURRENCY_RESERVE_ACCOUNT}'`)
    expect(sql).toContain('if(e.bal > ifNull(r.receipts, toUInt256(0)), toUInt256(e.bal - ifNull(r.receipts, toUInt256(0))), toUInt256(0))')
    expect(sql).toContain('FROM price_data.asset_account_latest_balances')
  })

  it('HOLLAR dashboard supply', () => {
    expect(hollarSupplySql()).toContain(erc20WalletPotSql('asset_id = {id:String}'))
  })

  it.each([
    ['asset totals', 'async function getAssetTotals', '\n// The assets directory'],
    ['asset holder counts', 'export async function getAssetHolderCounts', '\n// Display assets'],
    ['holder pages', 'async function holdersPageUnvalued', '\n// address detail'],
  ])('%s', (_name, start, end) => {
    const fn = body(start, end)
    expect(fn).toContain('erc20WalletPotSql(')
    expect(fn).not.toContain('FROM price_data.erc20_wallet_balances')
  })

  it('reads an aToken\'s receipts filtering the integer balance, not its rendered string', () => {
    // `toString(bal) AS bal … WHERE bal > 0` compared the String alias with 0 and
    // failed every aToken holder page.
    const fn = body('async function currencyReserveReceipts', '\n}\n')
    expect(fn).toContain('toString(raw) AS bal')
    expect(fn).toContain(') WHERE raw > 0')
  })

  it('aToken holder counts follow the holder page where receipts exist', () => {
    const fn = body('export async function getAssetHolderCounts', '\n// Display assets')
    expect(fn).toContain('holderAccountCount(await getATokenHolders(id, 1_000_000))')
  })

  it('Data API holders', async () => {
    const seen: string[] = []
    const client = { query: async (request: { query: string }) => { seen.push(request.query); return { json: async () => [] } } }
    await assetHolders(client as never, 222, 10)
    expect(seen[0]).toContain(erc20WalletPotSql('asset_id = {assetId:String}'))
    expect(seen[0]).toContain('FROM price_data.asset_account_latest_balances')
  })
})
