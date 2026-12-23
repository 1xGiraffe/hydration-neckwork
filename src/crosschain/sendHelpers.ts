import type { EvmLog } from './evm.js'

// Wormhole's own helper: it takes a person's tokens, hands them to the NTT manager and
// pays the executor that delivers them, in one transaction. The manager then names the
// helper as the sender, so the account that called it is the one to show. Every chain has
// its own copy, one code apart from the executor's address and the chain's id in it.
//
// Listed rather than told by "the sender is a contract": a smart wallet is a contract too,
// and it is the person's account, whoever signs or relays for it.
const SEND_HELPERS: Readonly<Record<string, string>> = {
  'ethereum:1': '0xc079bfa54f348199ba51b2717595fe24e96f1542',
  'ethereum:8453': '0x27db1967d469d89318b7119ced5609f327095de4',
  'ethereum:4663': '0x0ada5f1289ee5ec07e397ee86db6bc861ce0a728',
  'ethereum:999': '0xbc275e094e031e990b060134abbda00132f9a163',
  'ethereum:43114': '0xf1aa9693265e0ba892c4a7ae77591424eeed5ce9',
}

export const isSendHelper = (chain: string, address: string): boolean => SEND_HELPERS[chain] === address
export const sendHelpers = (): { chain: string; address: string }[] => Object.entries(SEND_HELPERS).map(([chain, address]) => ({ chain, address }))

export interface SendReceipt { from: string; to: string | null; logs: readonly EvmLog[] }

// Transfer(address indexed from, address indexed to, uint256 value)
const ERC20_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'

/**
 * Who called the helper: the transaction's signer when it was called directly, else the
 * one account whose tokens it took (a smart wallet, whose signer is only its key or its
 * relayer). '' when neither says.
 */
export function helperCaller(receipt: SendReceipt, helper: string): string {
  if (receipt.to?.toLowerCase() === helper) return receipt.from.toLowerCase()
  const payers = new Set(receipt.logs
    .filter(l => l.topics[0] === ERC20_TRANSFER && l.topics.length === 3 && l.topics[2].slice(-40).toLowerCase() === helper.slice(2))
    .map(l => '0x' + l.topics[1].slice(-40).toLowerCase()))
  return payers.size === 1 ? [...payers][0] : ''
}
