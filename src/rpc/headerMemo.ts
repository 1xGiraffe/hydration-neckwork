import type { SubstrateBatchProcessor } from '@subsquid/substrate-processor'
import type { RpcClient } from '@subsquid/rpc-client'

/** Enough for the finalized head and the few blocks around it that are asked for again. */
const REMEMBERED_HEADERS = 32

interface RpcClientOwner {
  getChainRpcClient(): RpcClient
}

/**
 * Answer a repeated `chain_getHeader(hash)` from memory instead of from the node.
 *
 * A follower learns the finalized height by asking for the finalized hash and then
 * for that hash's header, on every poll. A block's hash is computed from its header,
 * so the header of a known hash cannot change, and a poll that finds the head where
 * it was needs only the first request. The hash itself is always read from the node.
 *
 * Not remembered: the header of the best block (asked for without a hash), an
 * unknown block (null) and a failed request.
 */
export function rememberHeadersByHash(client: RpcClient): RpcClient {
  const headers = new Map<string, unknown>()
  const call = client.call.bind(client)

  client.call = async <T = any>(...args: Parameters<typeof client.call<T>>): Promise<T> => {
    const [method, params, options] = args
    const hash = params?.[0]
    if (method !== 'chain_getHeader' || typeof hash !== 'string' || options?.validateResult != null) {
      return call<T>(...args)
    }

    const remembered = headers.get(hash)
    if (remembered !== undefined) return remembered as T

    const header = await call<T>(...args)
    if (header != null) {
      headers.set(hash, header)
      if (headers.size > REMEMBERED_HEADERS) headers.delete(headers.keys().next().value!)
    }
    return header
  }
  return client
}

/**
 * Give a processor's own RPC client the header memory above. The processor builds
 * that client on first use and hands the one instance to its block source and to
 * the mapping, and has no public option to supply another.
 */
export function withRememberedHeaders<T extends SubstrateBatchProcessor<any>>(processor: T): T {
  const owner = processor as unknown as RpcClientOwner
  const createClient = owner.getChainRpcClient
  let client: RpcClient | undefined
  owner.getChainRpcClient = () => client ??= rememberHeadersByHash(createClient.call(owner))
  return processor
}
