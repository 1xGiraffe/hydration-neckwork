import { beforeEach, describe, expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import {
  createTag, directoryFoldFor, getList, initUserListService, loadUserLists, reloadUserLists,
  setTagMembers, tagMapFor, updateTag, viewerTaggedAccounts,
} from '../src/services/userListService.ts'

const OWNER = '0x' + 'aa'.repeat(32)
const M1 = '0x' + '11'.repeat(32)
const M2 = '0x' + '22'.repeat(32)
const LIST = 'list-1'

type Row = Record<string, unknown>
const KEYS: Record<string, string[]> = {
  user_lists: ['list_id'],
  user_tags: ['list_id', 'tag_id'],
  user_tag_members: ['list_id', 'tag_id', 'account_id'],
  user_list_subscriptions: ['list_id', 'account_id'],
  user_list_order: ['account_id'],
}

// A store that answers what was written to it, latest row per key, so an edit's
// rows are there for a reload only once their insert ran. `hold` keeps every
// later statement of one kind waiting until the returned function is called.
function store() {
  const tables = new Map(Object.keys(KEYS).map(t => [t, new Map<string, Row>()]))
  const gates = { read: Promise.resolve(), write: Promise.resolve() }
  const table = (name: string): Map<string, Row> => tables.get(name.replace('price_data.', ''))!
  const put = (name: string, rows: Row[]): void => {
    for (const r of rows) table(name).set(KEYS[name.replace('price_data.', '')].map(k => r[k]).join(':'), r)
  }
  const client = {
    query: async ({ query }: { query: string }) => {
      await gates.read
      // Only the lists' own tables are read here; every address counts as known.
      const name = /FROM price_data\.(user_\w+) FINAL/.exec(query)?.[1]
      const rows = name ? [...table(name).values()].filter(r => Number(r.deleted ?? 0) === 0) : [{ account: M1 }, { account: M2 }]
      return { json: async () => rows }
    },
    insert: async ({ table: name, values }: { table: string; values: Row[] }) => {
      await gates.write
      put(name, values)
    },
  } as unknown as ClickHouseClient
  const hold = (kind: 'read' | 'write'): (() => void) => {
    let release!: () => void
    gates[kind] = new Promise<void>(resolve => { release = resolve })
    return release
  }
  return { client, put, table, gates, hold }
}

const tag = (tagId: string, name: string, deleted = 0): Row => ({ list_id: LIST, tag_id: tagId, name, color: '', icon: '', note: '', deleted })
const member = (tagId: string, accountId: string, position: number, deleted = 0): Row => ({ list_id: LIST, tag_id: tagId, account_id: accountId, position, deleted })
const settle = async (): Promise<void> => { for (let i = 0; i < 50; i++) await Promise.resolve() }

describe('taking in rows written past the api', () => {
  let db: ReturnType<typeof store>
  beforeEach(async () => {
    db = store()
    db.put('user_lists', [{ list_id: LIST, owner_account_id: OWNER, name: 'Known', note: '', visibility: 'private', is_personal: 0, deleted: 0 }])
    db.put('user_tags', [tag('a', 'first'), tag('b', 'second')])
    db.put('user_tag_members', [member('a', M1, 0), member('b', M2, 0)])
    initUserListService(db.client)
    await loadUserLists()
  })

  it('reads new, renamed and removed rows, and drops what was worked out from the old ones', async () => {
    const before = { tagged: viewerTaggedAccounts(OWNER), fold: directoryFoldFor(OWNER), map: JSON.stringify(tagMapFor(OWNER)) }
    expect([...before.tagged].sort()).toEqual([M1, M2])
    // `b` folded into `a`, which takes a new name.
    db.put('user_tags', [tag('a', 'both'), tag('b', 'second', 1)])
    db.put('user_tag_members', [member('a', M2, 1), member('b', M2, 0, 1)])
    expect(getList(LIST)?.tags.size).toBe(2)

    await expect(reloadUserLists()).resolves.toEqual({ lists: 1, tags: 1, members: 2 })
    expect(getList(LIST)?.tags.get('a')).toMatchObject({ name: 'both', order: [M1, M2], nextPosition: 2 })
    expect(getList(LIST)?.memberTag.get(M2)).toBe('a')
    expect(viewerTaggedAccounts(OWNER)).not.toBe(before.tagged)
    expect(directoryFoldFor(OWNER)).not.toBe(before.fold)
    expect(JSON.stringify(tagMapFor(OWNER))).not.toBe(before.map)
  })

  it('answers from the old lists until the new ones are read', async () => {
    db.put('user_tags', [tag('a', 'renamed')])
    const release = db.hold('read')
    const reload = reloadUserLists()
    await settle()
    expect(getList(LIST)?.tags.get('a')?.name).toBe('first')
    expect(getList(LIST)?.memberTag.size).toBe(2)
    release()
    await reload
    expect(getList(LIST)?.tags.get('a')?.name).toBe('renamed')
  })

  it('keeps an edit whose rows are still being written when the reload starts', async () => {
    const release = db.hold('write')
    const moved = setTagMembers(OWNER, LIST, 'a', [M2], [])
    await settle()
    const reload = reloadUserLists()
    await settle()
    release()
    await Promise.all([moved, reload])
    // The move is two inserts, into `a` and out of `b`; both are in.
    expect(getList(LIST)?.tags.get('a')?.order).toEqual([M1, M2])
    expect(getList(LIST)?.tags.get('b')?.order).toEqual([])
    expect(getList(LIST)?.memberTag.get(M2)).toBe('a')
  })

  it('holds an edit that arrives during a reload and applies it to the new lists', async () => {
    db.put('user_tags', [tag('a', 'renamed')])
    const release = db.hold('read')
    const reload = reloadUserLists()
    const edit = updateTag(OWNER, LIST, 'a', { note: 'mine' })
    await settle()
    expect(db.table('user_tags').get(`${LIST}:a`)?.note).toBe('')
    release()
    await Promise.all([reload, edit])
    expect(getList(LIST)?.tags.get('a')).toMatchObject({ name: 'renamed', note: 'mine' })
    expect(db.table('user_tags').get(`${LIST}:a`)).toMatchObject({ name: 'renamed', note: 'mine' })
  })

  it('reads again when asked during a reload, for rows written since', async () => {
    const release = db.hold('read')
    const first = reloadUserLists()
    const second = reloadUserLists()
    await settle()
    release()
    await first
    db.put('user_tags', [tag('c', 'later')])
    await expect(second).resolves.toMatchObject({ tags: 3 })
  })

  it('keeps the old lists when a read fails, and takes edits and a reload after it', async () => {
    db.gates.read = Promise.reject(new Error('database away'))
    db.gates.read.catch(() => {})
    await expect(reloadUserLists()).rejects.toThrow('database away')
    expect(getList(LIST)?.tags.size).toBe(2)
    db.gates.read = Promise.resolve()
    await createTag(OWNER, LIST, { name: 'after' })
    await expect(reloadUserLists()).resolves.toMatchObject({ tags: 3 })
  })
})
