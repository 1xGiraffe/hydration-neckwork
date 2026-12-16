import { describe, expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'

// The persisted directory snapshot is the SHARED, anonymous directory: its key is
// (model, sort, offset, limit) and nothing else. A page scoped to one tag's members
// (a system tag or a viewer's private list tag) is a different row set, so it must
// never be written there — a 50-member tag would otherwise land on the key of the
// public directory's first page and be served to everyone after a restart.

const hex = (i: number) => `0x${i.toString(16).padStart(64, '0')}`

function recordingClient(): { client: ClickHouseClient; inserts: string[] } {
  const inserts: string[] = []
  const client = {
    query: async () => ({ json: async () => [], text: async () => '' }),
    insert: async ({ table }: { table: string }) => { inserts.push(table) },
    command: async () => {},
    close: async () => {},
  } as unknown as ClickHouseClient
  return { client, inserts }
}

describe('account directory snapshot scope', () => {
  it('never persists a member-scoped page to the shared snapshot table', async () => {
    const { getAccountsForMembers, initExplorerService } = await import('../src/services/explorerService.ts')
    const { client, inserts } = recordingClient()
    initExplorerService(client)
    // 50 members: exactly the shared directory's page block, the colliding key.
    await getAccountsForMembers(Array.from({ length: 50 }, (_, i) => hex(i + 1)), 'value')
    expect(inserts.filter(t => t.includes('account_directory_snapshots'))).toEqual([])
  })
})
