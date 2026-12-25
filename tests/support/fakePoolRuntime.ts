import type { Block } from '../../src/types/support.ts'
import * as storage from '../../src/types/storage.ts'

type Codec = { is(block: Block): boolean }

export type StorageItem =
  | 'Omnipool.Assets' | 'Tokens.Accounts' | 'Tokens.TotalIssuance' | 'System.Account'
  | 'Stableswap.Pools' | 'Stableswap.PoolPegs' | 'EVM.AccountStorages'

/** The newest codec of every item the pool state reader needs. */
export const CURRENT_CODECS: Record<StorageItem, Codec> = {
  'Omnipool.Assets': storage.omnipool.assets.v115,
  'Tokens.Accounts': storage.tokens.accounts.v108,
  'Tokens.TotalIssuance': storage.tokens.totalIssuance.v108,
  'System.Account': storage.system.account.v205,
  'Stableswap.Pools': storage.stableswap.pools.v183,
  'Stableswap.PoolPegs': storage.stableswap.poolPegs.v378,
  'EVM.AccountStorages': storage.evm.accountStorages.v193,
}

// Two versions of one item differ in their value type alone.
const valueType = (codec: Codec): unknown => (codec as unknown as { value: unknown }).value

/**
 * A chain state behind the runtime interface the generated storage accessors call, so
 * the accessors and their version checks run for real. Every request is recorded.
 */
export class FakePoolRuntime {
  readonly state = new Map<string, unknown>()
  readonly codecs: Partial<Record<StorageItem, Codec>> = { ...CURRENT_CODECS }
  readonly requests: Array<{ item: string; entries: number }> = []
  /** Items whose requests are refused. */
  readonly failing = new Set<StorageItem>()
  maxInFlight = 0
  private inFlight = 0

  set(item: StorageItem, entry: unknown, value: unknown): void {
    this.state.set(`${item}:${JSON.stringify(entry)}`, value)
  }

  block(height = 15_000_000, timestamp = 1_790_000_000_000): Block {
    return { height, hash: '0xhash', timestamp, _runtime: this } as unknown as Block
  }

  checkStorageType(item: StorageItem, _modifier: string, _args: unknown, value: unknown): boolean {
    const codec = this.codecs[item]
    return codec != null && valueType(codec) === value
  }

  async queryStorage(_hash: string, item: StorageItem, entries: unknown[]): Promise<unknown[]> {
    return entries.length === 0 ? [] : this.request(item, entries)
  }

  async getStorage(_hash: string, item: StorageItem, ...args: unknown[]): Promise<unknown> {
    return (await this.request(item, [args.length === 1 ? args[0] : args]))[0]
  }

  private async request(item: StorageItem, entries: unknown[]): Promise<unknown[]> {
    this.requests.push({ item, entries: entries.length })
    this.inFlight += 1
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight)
    await new Promise(resolve => setImmediate(resolve))
    this.inFlight -= 1
    if (this.failing.has(item)) throw new Error(`refused: ${item}`)
    return entries.map(entry => this.state.get(`${item}:${JSON.stringify(entry)}`))
  }
}
