// "What this does": a deterministic, plain-words reading of a referendum's decoded
// call — one template per call we can state exactly, and an honest fallback
// ("Calls Pallet.method") for everything else, with the full decoded tree right
// below it on the page. No guessing: a template says only what the arguments say
// (an amount with no stated asset is not called HDX).
//
// A summary is a tree of lines; each line is a list of parts the page renders
// (plain text, an account, an asset id, a referendum, an amount).

import { textOfArg, textOfBytes } from './bytesText'

export type SummaryPart =
  | { t: 'text'; v: string }
  | { t: 'account'; v: string }
  | { t: 'asset'; id: number }
  | { t: 'ref'; index: number }
  | { t: 'amount'; raw: string; decimals: number; symbol: string }
  | { t: 'code'; v: string }
  /** Someone else's words, taken from the call's own bytes. */
  | { t: 'quote'; v: string }
  /** An amount of a registry asset, in its own units: the page reads the asset's decimals and symbol. */
  | { t: 'assetAmount'; id: number; raw: string }
  /** An EVM call: the page names the function from the contract's verified ABI when it can. */
  | { t: 'evm'; target: string; input: string }

export interface SummaryLine { parts: SummaryPart[]; children?: SummaryLine[] }

interface DecodedCall { pallet: string; method: string; args: Record<string, unknown> }

const MAX_DEPTH = 4
const MAX_BATCH_LINES = 24
const HDX_DECIMALS = 12
const NOTE_CHARS = 600

const text = (v: string): SummaryPart => ({ t: 'text', v })
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isAccount = (v: unknown): v is string => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$|^0x[0-9a-fA-F]{40}$/.test(v)
const intOf = (v: unknown): number | null => {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : typeof v === 'number' ? v : NaN
  return Number.isSafeInteger(n) ? n : null
}
const rawOf = (v: unknown): string | null => (typeof v === 'string' && /^\d+$/.test(v) ? v : typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : null)

/**
 * A nested call as the decoder writes it: `{__kind: Pallet, value: {...args, __kind: method}}`.
 * Methods are snake_case, so an enum in an enum (an origin, an XCM junction) is not one;
 * a call the chain stored behind a `Value` wrapper is read through it.
 */
export function nestedCall(v: unknown): DecodedCall | null {
  if (!isRecord(v) || typeof v.__kind !== 'string' || !isRecord(v.value) || typeof v.value.__kind !== 'string') return null
  if (v.__kind === 'Value') return nestedCall(v.value)
  if (!/^[a-z]/.test(v.value.__kind)) return null
  const { __kind: method, ...args } = v.value
  return { pallet: v.__kind, method: method as string, args }
}

function humanMethod(pallet: string, method: string): string {
  return `${pallet}.${method}`
}

function account(v: unknown): SummaryPart {
  return isAccount(v) ? { t: 'account', v } : text('an account')
}

// Calls that move funds. Whatever the summary leaves out (past MAX_DEPTH, or after the
// first MAX_BATCH_LINES of a batch), these are still named: a transfer is never hidden.
const MOVES_FUNDS = new Set([
  'Tokens.transfer', 'Tokens.transfer_all', 'Tokens.transfer_keep_alive', 'Tokens.force_transfer',
  'Currencies.transfer', 'Currencies.transfer_native_currency',
  'Balances.transfer', 'Balances.transfer_allow_death', 'Balances.transfer_keep_alive', 'Balances.transfer_all', 'Balances.force_transfer',
  'Currencies.update_balance', 'XTokens.transfer',
  'PolkadotXcm.transfer_assets', 'PolkadotXcm.transfer_assets_using_type_and_then', 'PolkadotXcm.limited_reserve_transfer_assets', 'PolkadotXcm.limited_teleport_assets',
  'Treasury.spend', 'Treasury.spend_local',
  'EVM.call',
])
const MAX_SURFACED = 10
const MAX_WALK = 5_000

/** Every call nested anywhere in a value (an argument, a list of calls, a wrapper's `call`), in order. */
function nestedCalls(v: unknown, out: DecodedCall[], budget: { left: number }): void {
  if (budget.left <= 0 || v == null || typeof v !== 'object') return
  budget.left--
  const call = nestedCall(v)
  if (call) { out.push(call); for (const a of Object.values(call.args)) nestedCalls(a, out, budget); return }
  for (const x of Array.isArray(v) ? v : Object.values(v)) nestedCalls(x, out, budget)
}

/** The fund-moving calls inside what the summary cut, as lines of their own. */
function surfacedTransfers(cut: unknown[]): SummaryLine[] {
  const all: DecodedCall[] = []
  for (const c of cut) nestedCalls(c, all, { left: MAX_WALK })
  const moving = all.filter(c => MOVES_FUNDS.has(`${c.pallet}.${c.method}`))
  const out = moving.slice(0, MAX_SURFACED).map(c => {
    const l = summarizeCall(c, MAX_DEPTH)
    return { parts: [text('Inside: '), ...lowerFirst(l.parts)] }
  })
  if (moving.length > MAX_SURFACED) out.push({ parts: [text(`…and ${moving.length - MAX_SURFACED} more transfers inside (see the full call below)`)] })
  return out
}

/** "3 more nested calls, see the full call below", and the transfers among them. */
function cutLines(cut: unknown[]): SummaryLine[] {
  const all: DecodedCall[] = []
  for (const c of cut) nestedCalls(c, all, { left: MAX_WALK })
  if (!all.length) return []
  return [{ parts: [text(`${all.length} more nested ${all.length === 1 ? 'call' : 'calls'}, see the full call below`)] }, ...surfacedTransfers(cut)]
}

function lines(calls: unknown[], depth: number): SummaryLine[] {
  const out: SummaryLine[] = []
  for (const c of calls.slice(0, MAX_BATCH_LINES)) {
    const call = nestedCall(c)
    out.push(call ? summarizeCall(call, depth + 1) : { parts: [text('An undecoded call')] })
  }
  if (calls.length > MAX_BATCH_LINES) {
    out.push({ parts: [text(`…and ${calls.length - MAX_BATCH_LINES} more calls (see the full call below)`)] })
    out.push(...surfacedTransfers(calls.slice(MAX_BATCH_LINES)))
  }
  return out
}

function wrapped(prefix: SummaryPart[], inner: unknown, depth: number): SummaryLine {
  const call = nestedCall(inner)
  if (!call) return { parts: [...prefix, text('runs a call')] }
  if (depth >= MAX_DEPTH) {
    const below = Object.values(call.args)
    return { parts: [...prefix, text(`calls ${humanMethod(call.pallet, call.method)}`)], children: [...(MOVES_FUNDS.has(`${call.pallet}.${call.method}`) ? [summarizeCall(call, MAX_DEPTH)] : []), ...cutLines(below)] }
  }
  const sub = summarizeCall(call, depth + 1)
  return { parts: [...prefix, ...lowerFirst(sub.parts)], children: sub.children }
}

function lowerFirst(parts: SummaryPart[]): SummaryPart[] {
  const [first, ...rest] = parts
  if (first?.t !== 'text') return parts
  return [text(first.v.charAt(0).toLowerCase() + first.v.slice(1)), ...rest]
}

/** A wrapper that changes nothing about what its call does (more gas, an EVM call by its full name): the call itself. */
function through(inner: unknown, depth: number): SummaryLine {
  const { parts: [first, ...rest], children } = wrapped([], inner, depth)
  return { parts: first?.t === 'text' ? [text(first.v.charAt(0).toUpperCase() + first.v.slice(1)), ...rest] : [first, ...rest], children }
}

/** An asset by its id, or "an asset". */
function asset(v: unknown): SummaryPart {
  const id = intOf(v)
  return id != null ? { t: 'asset', id } : text('an asset')
}

/** So much of an asset; the asset alone when the call does not say how much. */
function amountOf(id: unknown, raw: unknown): SummaryPart {
  const i = intOf(id), r = rawOf(raw)
  return i != null && r != null ? { t: 'assetAmount', id: i, raw: r } : asset(id)
}

/** "A, B and C". */
function listed(items: SummaryPart[]): SummaryPart[] {
  return items.flatMap((p, i) => (i === 0 ? [p] : [text(i === items.length - 1 ? ' and ' : ', '), p]))
}

/** "every 1,200 blocks, sells 100 USDT for HDX": what each trade of a DCA does. */
function dcaParts(schedule: unknown): SummaryPart[] {
  const s = isRecord(schedule) ? schedule : {}
  const o = isRecord(s.order) ? s.order : {}
  const period = intOf(s.period), total = rawOf(s.totalAmount)
  const buys = o.__kind === 'Buy'
  if (!buys && o.__kind !== 'Sell') return [text('Starts a DCA for '), account(s.owner)]
  return [
    text('Starts a DCA for '), account(s.owner), text(`: ${period != null ? `every ${period.toLocaleString('en-US')} ${period === 1 ? 'block' : 'blocks'} it ` : 'it '}${buys ? 'buys ' : 'sells '}`),
    ...(buys ? [amountOf(o.assetOut, o.amountOut), text(' with '), asset(o.assetIn)] : [amountOf(o.assetIn, o.amountIn), text(' for '), asset(o.assetOut)]),
    ...(total == null ? [] : total === '0' ? [text(', with no total limit')] : [text(', up to '), amountOf(o.assetIn, total), text(' in total')]),
  ]
}

const line = (...parts: (string | SummaryPart)[]): SummaryLine => ({ parts: parts.map(p => (typeof p === 'string' ? text(p) : p)) })

export function summarizeCall(call: DecodedCall, depth = 0): SummaryLine {
  const { pallet, method, args } = call
  const key = `${pallet}.${method}`
  switch (key) {
    case 'Utility.batch_all':
    case 'Utility.batch':
    case 'Utility.force_batch': {
      const calls = Array.isArray(args.calls) ? args.calls : []
      const mode = method === 'batch_all' ? 'all succeed or none do' : method === 'batch' ? 'stops at the first failure' : 'each runs even if another fails'
      return { parts: [text(`Runs ${calls.length} ${calls.length === 1 ? 'call' : 'calls'} together (${mode}):`)], children: depth < MAX_DEPTH ? lines(calls, depth) : cutLines(calls) }
    }
    case 'Whitelist.dispatch_whitelisted_call_with_preimage':
      return wrapped([text('Fast-tracked by the technical committee (whitelisted): ')], args.call, depth)
    case 'Whitelist.dispatch_whitelisted_call':
      return { parts: [text('Runs a call the technical committee whitelisted (hash '), { t: 'code', v: String(args.callHash ?? '').slice(0, 10) + '…' }, text(')')] }
    case 'Dispatcher.dispatch_as_treasury':
      return wrapped([text('As the treasury account, ')], args.call, depth)
    case 'Dispatcher.dispatch_as_aave_manager':
      return wrapped([text('As the money market’s admin, ')], args.call, depth)
    case 'Dispatcher.dispatch_as_emergency_admin':
      return wrapped([text('As the emergency admin, ')], args.call, depth)
    case 'Dispatcher.dispatch_with_extra_gas':
    case 'Dispatcher.dispatch_evm_call':
      return through(args.call, depth)
    case 'Utility.dispatch_as':
    case 'Utility.dispatch_as_fallible': {
      const origin = isRecord(args.asOrigin) && isRecord(args.asOrigin.value) ? args.asOrigin.value : {}
      return wrapped(origin.__kind === 'Signed' && isAccount(origin.value) ? [text('As '), account(origin.value), text(', ')]
        : origin.__kind === 'Root' ? [text('With full (root) rights, ')] : [text('With the rights set in the call, ')], args.call, depth)
    }
    case 'Scheduler.schedule_after': {
      const after = intOf(args.after)
      return wrapped([text(after != null ? `${after.toLocaleString('en-US')} blocks later, ` : 'Later, ')], args.call, depth)
    }
    case 'Proxy.proxy':
      return wrapped([text('On behalf of '), account(args.real), text(' (as its proxy), ')], args.call, depth)
    case 'System.remark':
    case 'System.remark_with_event': {
      const does = 'Writes a note on chain; it changes nothing else'
      const note = textOfArg('remark', args.remark)?.trim()
      if (!note) return { parts: [text(does)] }
      const chars = Array.from(note)
      return { parts: [text(`${does}:`), { t: 'quote', v: chars.length > NOTE_CHARS ? `${chars.slice(0, NOTE_CHARS).join('')}…` : note }] }
    }
    case 'System.authorize_upgrade':
    case 'ParachainSystem.authorize_upgrade':
      return line('Allows an upgrade of the chain’s software (code hash ', { t: 'code', v: shortHex(args.codeHash) }, '). Anyone can then apply it')
    case 'System.set_code':
      return line('Replaces the chain’s software')
    case 'Treasury.spend_local': {
      const raw = rawOf(args.amount)
      return raw
        ? { parts: [text('Pays '), { t: 'amount', raw, decimals: HDX_DECIMALS, symbol: 'HDX' }, text(' from the treasury to '), account(args.beneficiary)] }
        : { parts: [text('Pays HDX from the treasury to '), account(args.beneficiary)] }
    }
    case 'Treasury.spend': {
      // Hydration's treasury pays HDX only: its AssetKind is the unit type, so the call
      // carries no asset (an empty asset kind). Any other asset kind leaves the amount
      // without a unit, and then it is not stated.
      const kind = args.assetKind
      const unit = kind == null || (Array.isArray(kind) && !kind.length) || (typeof kind === 'object' && !Array.isArray(kind) && !Object.keys(kind).length)
      const raw = rawOf(args.amount)
      return unit && raw
        ? { parts: [text('Approves a treasury payout of '), { t: 'amount', raw, decimals: HDX_DECIMALS, symbol: 'HDX' }, text(' to '), account(args.beneficiary)] }
        : { parts: [text('Approves a treasury payout to '), account(args.beneficiary), text(' (amount and asset in the call below)')] }
    }
    case 'Referenda.cancel':
    case 'Referenda.kill': {
      const index = intOf(args.index)
      return { parts: [text(method === 'kill' ? 'Kills ' : 'Cancels '), index != null ? { t: 'ref', index } : text('a referendum'), text(method === 'kill' ? '; its deposits are lost' : '; its deposits can then be refunded')] }
    }
    case 'Omnipool.set_asset_weight_cap': {
      const id = intOf(args.assetId ?? args.asset), cap = intOf(args.cap)
      return { parts: [text('Sets the Omnipool weight cap of '), id != null ? { t: 'asset', id } : text('an asset'), text(cap != null ? ` to ${(cap / 10_000).toLocaleString('en-US', { maximumFractionDigits: 4 })}% of the pool` : '')] }
    }
    case 'Omnipool.set_asset_tradable_state': {
      const id = intOf(args.assetId ?? args.asset)
      return { parts: [text('Changes what can be traded for '), id != null ? { t: 'asset', id } : text('an asset'), text(' in the Omnipool')] }
    }
    case 'Omnipool.add_token': {
      const id = intOf(args.asset ?? args.assetId)
      return { parts: [text('Adds '), id != null ? { t: 'asset', id } : text('an asset'), text(' to the Omnipool')] }
    }
    case 'Omnipool.remove_token':
      return line('Removes ', asset(args.assetId), ' from the Omnipool')
    case 'Omnipool.add_liquidity':
    case 'Omnipool.add_liquidity_with_limit':
      return line('Adds ', amountOf(args.asset, args.amount), ' to the Omnipool')
    case 'Omnipool.remove_liquidity':
    case 'Omnipool.remove_liquidity_with_limit':
      return line(`Takes liquidity out of Omnipool position ${args.positionId ?? ''}`.trim())
    case 'Omnipool.remove_all_liquidity':
      return line(`Takes all liquidity out of Omnipool position ${args.positionId ?? ''}`.trim())
    case 'Omnipool.sacrifice_position':
      return line(`Gives Omnipool position ${args.positionId ?? ''} to the protocol`.replace('  ', ' '))
    case 'OmnipoolLiquidityMining.create_global_farm':
      return line('Creates a liquidity mining farm with ', amountOf(args.rewardCurrency, args.totalRewards), ' in rewards')
    case 'OmnipoolLiquidityMining.create_yield_farm':
      return line('Adds ', asset(args.assetId), ' to a liquidity mining farm')
    case 'OmnipoolLiquidityMining.update_global_farm':
      return line('Changes the settings of a liquidity mining farm')
    case 'OmnipoolLiquidityMining.update_yield_farm':
      return line('Changes the share of rewards ', asset(args.assetId), ' gets from a liquidity mining farm')
    case 'OmnipoolLiquidityMining.stop_yield_farm':
      return line('Stops new liquidity mining rewards for ', asset(args.assetId))
    case 'OmnipoolLiquidityMining.terminate_yield_farm':
      return line('Closes the liquidity mining of ', asset(args.assetId))
    case 'OmnipoolLiquidityMining.terminate_global_farm':
      return line('Closes a liquidity mining farm')
    case 'OmnipoolLiquidityMining.exit_farms':
      return line('Takes a liquidity position out of liquidity mining')
    case 'DCA.schedule':
      return { parts: dcaParts(args.schedule) }
    case 'DCA.terminate':
      return line(`Ends DCA ${args.scheduleId ?? ''}`.trim())
    case 'MultiTransactionPayment.add_currency':
      return line('Lets fees be paid in ', asset(args.currency))
    case 'MultiTransactionPayment.remove_currency':
      return line('Stops fees from being paid in ', asset(args.currency))
    case 'Router.set_route':
    case 'Router.force_insert_route': {
      const pair = isRecord(args.assetPair) ? args.assetPair : {}
      return line('Sets the trading route between ', asset(pair.assetIn), ' and ', asset(pair.assetOut))
    }
    case 'Router.sell':
      return line('Sells ', amountOf(args.assetIn, args.amountIn), ' for ', asset(args.assetOut))
    case 'Router.sell_all':
      return line('Sells all ', asset(args.assetIn), ' for ', asset(args.assetOut))
    case 'Router.buy':
      return line('Buys ', amountOf(args.assetOut, args.amountOut), ' with ', asset(args.assetIn))
    case 'HSM.sell':
      return line('Sells ', amountOf(args.assetIn, args.amountIn), ' for ', asset(args.assetOut), ' through the HOLLAR stability module')
    case 'HSM.buy':
      return line('Buys ', amountOf(args.assetOut, args.amountOut), ' with ', asset(args.assetIn), ' through the HOLLAR stability module')
    case 'HSM.add_collateral_asset':
      return line('Accepts ', asset(args.assetId), ' as backing for HOLLAR')
    case 'HSM.update_collateral_asset':
      return line('Changes the settings of ', asset(args.assetId), ' as backing for HOLLAR')
    case 'HSM.remove_collateral_asset':
      return line('Stops accepting ', asset(args.assetId), ' as backing for HOLLAR')
    case 'OTC.place_order':
      // The order's maker gives assetOut and asks for assetIn.
      return line('Offers ', amountOf(args.assetOut, args.amountOut), ' for ', amountOf(args.assetIn, args.amountIn), ' (OTC order)')
    case 'OTC.cancel_order':
      return line(`Cancels OTC order ${args.orderId ?? ''}`.trim())
    case 'Omnipool.set_tvl_cap':
      return { parts: [text('Changes the Omnipool’s total value cap')] }
    case 'TechnicalCommittee.set_members':
      return { parts: [text(`Replaces the technical committee’s members${Array.isArray(args.newMembers) ? ` (${args.newMembers.length} members)` : ''}`)] }
    case 'CollatorSelection.add_invulnerable':
      return { parts: [text('Adds '), account(args.who), text(' as an always-on (invulnerable) collator')] }
    case 'CollatorSelection.remove_invulnerable':
      return { parts: [text('Removes '), account(args.who), text(' from the always-on (invulnerable) collators')] }
    case 'Tokens.transfer':
    case 'Currencies.transfer':
    case 'Tokens.force_transfer': {
      const id = intOf(args.currencyId ?? args.currency_id)
      const raw = rawOf(args.amount)
      const what: SummaryPart[] = id != null && raw != null ? [{ t: 'assetAmount', id, raw }] : [id != null ? { t: 'asset', id } : text('tokens')]
      const from: SummaryPart[] = isAccount(args.source) ? [text(' from '), account(args.source)] : []
      return { parts: [text('Transfers '), ...what, ...from, text(' to '), account(args.dest)] }
    }
    case 'Tokens.transfer_all':
      return line('Transfers all ', asset(args.currencyId), ' to ', account(args.dest))
    case 'Balances.transfer_all':
      return line('Transfers all HDX to ', account(args.dest))
    case 'XTokens.transfer':
      return line('Sends ', amountOf(args.currencyId, args.amount), ' to another chain')
    case 'PolkadotXcm.transfer_assets':
    case 'PolkadotXcm.transfer_assets_using_type_and_then':
    case 'PolkadotXcm.limited_reserve_transfer_assets':
    case 'PolkadotXcm.limited_teleport_assets':
      return line('Sends assets to another chain')
    case 'Currencies.update_balance': {
      // A signed amount: the chain creates it for the account, or takes it away for good.
      const takes = typeof args.amount === 'string' && args.amount.startsWith('-')
      return takes ? line('Destroys ', amountOf(args.currencyId, String(args.amount).slice(1)), ' held by ', account(args.who))
        : line('Creates ', amountOf(args.currencyId, args.amount), ' for ', account(args.who))
    }
    case 'Vesting.vested_transfer': {
      const s = isRecord(args.schedule) ? args.schedule : {}
      const per = rawOf(s.perPeriod), n = rawOf(s.periodCount)
      return line('Transfers ', per && n ? { t: 'amount', raw: (BigInt(per) * BigInt(n)).toString(), decimals: HDX_DECIMALS, symbol: 'HDX' } : 'HDX', ' to ', account(args.dest), ', released over time (vesting)')
    }
    case 'Vesting.update_vesting_schedules':
      return line('Replaces the vesting schedule of ', account(args.who))
    case 'Balances.transfer':
    case 'Balances.transfer_allow_death':
    case 'Balances.transfer_keep_alive':
    case 'Balances.force_transfer': {
      // Balances is the native currency, HDX.
      const raw = rawOf(args.value ?? args.amount)
      const from: SummaryPart[] = isAccount(args.source) ? [text(' from '), account(args.source)] : []
      return { parts: [text('Transfers '), raw ? { t: 'amount', raw, decimals: HDX_DECIMALS, symbol: 'HDX' } : text('HDX'), ...from, text(' to '), account(args.dest)] }
    }
    case 'EVM.call':
      return typeof args.target === 'string' && typeof args.input === 'string'
        ? { parts: [text('Calls '), { t: 'evm', target: args.target, input: args.input }] }
        : { parts: [text('Calls the EVM contract '), account(args.target)] }
    case 'AssetRegistry.register':
      return { parts: [text('Adds a new asset to the asset list')] }
    case 'AssetRegistry.update': {
      const id = intOf(args.assetId)
      return { parts: [text('Changes the details of '), id != null ? { t: 'asset', id } : text('an asset'), text(' in the asset list')] }
    }
    case 'AssetRegistry.set_metadata':
      return line('Changes the symbol or decimals of ', asset(args.assetId))
    case 'EVMAccounts.add_contract_deployer':
      return line('Lets ', account(args.address), ' create smart contracts')
    case 'EVMAccounts.remove_contract_deployer':
      return line('Stops ', account(args.address), ' from creating smart contracts')
    case 'EVMAccounts.set_ntt_minter':
      return line('Sets ', account(args.minter), ' as the bridge contract that can create ', asset(args.assetId))
    case 'Proxy.add_proxy':
      return line('Adds ', account(args.delegate), ` as a proxy${isRecord(args.proxyType) && typeof args.proxyType.__kind === 'string' ? ` (${args.proxyType.__kind})` : ''} that can act for the account`)
    case 'Duster.whitelist_account':
    case 'Duster.add_nondustable_account':
      return line('Protects small balances of ', account(args.account), ' from being removed')
    case 'TransactionPause.pause_transaction':
    case 'TransactionPause.unpause_transaction': {
      const pal = textOfBytes(args.palletName, 1), fn = textOfBytes(args.functionName, 1)
      return line(method === 'pause_transaction' ? 'Switches off ' : 'Switches on ', pal && fn ? { t: 'code', v: `${pal}.${fn}` } : 'a kind of transaction', ' for everyone')
    }
    case 'System.set_storage':
    case 'System.kill_storage':
    case 'System.kill_prefix':
      return line(method === 'set_storage' ? 'Overwrites data stored on the chain' : 'Deletes data stored on the chain')
    case 'Bonds.issue': {
      const at = intOf(args.maturity)
      return line('Issues bonds for ', amountOf(args.assetId, args.amount), at ? `, paid back from ${new Date(at).toISOString().slice(0, 10)}` : '')
    }
    case 'ICE.update_routing':
      return line('Changes the routes used to fill limit orders')
    case 'PolkadotXcm.send':
    case 'OrmlXcm.send_as_sovereign':
      return { parts: [text('Sends instructions from Hydration to another chain (XCM)')] }
    case 'Stableswap.update_amplification':
      return line('Changes how closely a stableswap pool holds its price (amplification)')
    case 'Stableswap.create_pool':
    case 'Stableswap.create_pool_with_pegs': {
      const ids = Array.isArray(args.assets) ? args.assets.map(asset) : []
      return ids.length ? line('Creates a stableswap pool of ', ...listed(ids)) : line('Creates a stableswap pool')
    }
    case 'Stableswap.update_pool_fee': {
      const fee = intOf(args.fee)
      return line('Changes the fee of the ', asset(args.poolId), ' pool', fee != null ? ` to ${(fee / 10_000).toLocaleString('en-US', { maximumFractionDigits: 4 })}%` : '')
    }
    case 'Stableswap.add_liquidity':
    case 'Stableswap.add_assets_liquidity': {
      const adds = Array.isArray(args.assets) ? args.assets.filter(isRecord).map(a => amountOf(a.assetId, a.amount)) : []
      return adds.length ? line('Adds ', ...listed(adds), ' to the ', asset(args.poolId), ' pool') : line('Adds liquidity to the ', asset(args.poolId), ' pool')
    }
    case 'Stableswap.remove_liquidity':
      return line('Takes liquidity out of the ', asset(args.poolId), ' pool')
    case 'Stableswap.set_asset_tradable_state':
      return line('Changes what can be traded for ', asset(args.assetId), ' in the ', asset(args.poolId), ' pool')
    case 'Stableswap.update_asset_peg_source':
      return line('Changes where the ', asset(args.poolId), ' pool reads the price of ', asset(args.assetId))
    default:
      return { parts: [text('Calls '), { t: 'code', v: humanMethod(pallet, method) }] }
  }
}

function shortHex(v: unknown): string {
  return typeof v === 'string' && v.length > 18 ? `${v.slice(0, 10)}…${v.slice(-6)}` : String(v ?? '')
}

/** The summary of a referendum's top-level call (the API's `proposalCall`), or null when it did not decode. */
export function summarizeProposal(call: { pallet: string; callName: string; args: unknown; decodeError: string | null } | null): SummaryLine | null {
  if (!call || call.decodeError || !call.pallet) return null
  return summarizeCall({ pallet: call.pallet, method: call.callName, args: isRecord(call.args) ? call.args : {} })
}
