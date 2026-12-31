import { hexToU8a } from '@polkadot/util'
import { storagePrefix, u128At } from './chainPrimitives.ts'
import type { RpcFn } from './pinnedBlock.ts'
import { rpc } from './substrateRpc.ts'

// The network fee multiplier (`TransactionPayment.NextFeeMultiplier`): what the weight
// part of every transaction fee is multiplied by, and what the EVM base fee is derived
// from. The runtime moves it each block by how full the block was. It rests at its floor
// of 0.001, and blocks that stay over the target raise it by about 1% each, up to 320.

const NEXT_FEE_MULTIPLIER_KEY = storagePrefix('TransactionPayment', 'NextFeeMultiplier')
const FIXED_U128_ONE = 1e18
// The alert tick waits for this read, so a node that is slow to answer counts as silent.
const READ_WAIT_MS = 3_000

/** The multiplier at the finalized head, or null when the node did not answer with one. */
export async function readFeeMultiplier(rpcFn: RpcFn = rpc, waitMs = READ_WAIT_MS): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), waitMs) })
  try { return await Promise.race([readAtFinalizedHead(rpcFn), expired]) } finally { clearTimeout(timer) }
}

async function readAtFinalizedHead(rpcFn: RpcFn): Promise<number | null> {
  const hash = await rpcFn<string>('chain_getFinalizedHead', [])
  if (!hash) return null
  const value = await rpcFn<string>('state_getStorage', [NEXT_FEE_MULTIPLIER_KEY, hash])
  if (!value || !/^0x[0-9a-f]{32}$/i.test(value)) return null
  return Number(u128At(hexToU8a(value), 0)) / FIXED_U128_ONE
}
