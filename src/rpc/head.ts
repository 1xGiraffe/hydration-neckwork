const RPC_TIMEOUT_MS = 15_000

interface JsonRpcResponse {
  result?: unknown
  error?: unknown
}

function isHttpUrl(url: string): boolean {
  return /^https?:/i.test(url)
}

async function requestResult(
  rpcUrl: string,
  method: string,
  params: unknown[],
): Promise<unknown> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  })
  if (!response.ok) return null

  const payload = await response.json() as JsonRpcResponse
  return payload.error == null ? payload.result : null
}

export function parseRpcBlockNumber(value: unknown): number | null {
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) return null

  try {
    const block = BigInt(value)
    return block <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(block) : null
  } catch {
    return null
  }
}

/** Resolve the current best block from an HTTP(S) Substrate RPC endpoint. */
export async function fetchChainHead(rpcUrl: string): Promise<number | null> {
  if (!isHttpUrl(rpcUrl)) return null

  try {
    const header = await requestResult(rpcUrl, 'chain_getHeader', []) as { number?: unknown } | null
    return parseRpcBlockNumber(header?.number)
  } catch {
    return null
  }
}

/** Resolve the current finalized block from an HTTP(S) Substrate RPC endpoint. */
export async function fetchFinalizedHead(rpcUrl: string): Promise<number | null> {
  if (!isHttpUrl(rpcUrl)) return null

  try {
    const hash = await requestResult(rpcUrl, 'chain_getFinalizedHead', [])
    if (typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(hash)) return null

    const header = await requestResult(rpcUrl, 'chain_getHeader', [hash]) as { number?: unknown } | null
    return parseRpcBlockNumber(header?.number)
  } catch {
    return null
  }
}

const FINALITY_WAIT_POLL_MS = 1_000

/**
 * Return once the finalized head is above `checkpoint`.
 *
 * The block processor follows finalized blocks only when the head is above its
 * checkpoint at start. Level with it, it turns to unfinalized blocks, which a
 * database that stores finalized blocks alone cannot take, and the process exits.
 * Once following, it waits for finality by itself.
 *
 * A head that cannot be read ends the wait: the processor then asks for it with its
 * own retries.
 */
export async function waitForFinalityAbove(rpcUrl: string, checkpoint: number, label: string): Promise<void> {
  let waited = false
  for (;;) {
    const finalizedHead = await fetchFinalizedHead(rpcUrl)
    if (finalizedHead == null || finalizedHead > checkpoint) {
      if (waited) console.log(`${label} Finalized head is now ${finalizedHead ?? 'unknown'}; following`)
      return
    }
    if (!waited) {
      console.log(`${label} Checkpoint ${checkpoint} is level with the finalized head ${finalizedHead}; waiting for the next finalized block`)
      waited = true
    }
    await new Promise<void>(resolve => setTimeout(resolve, FINALITY_WAIT_POLL_MS))
  }
}
