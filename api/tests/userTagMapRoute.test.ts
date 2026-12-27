import { beforeEach, describe, expect, it } from 'vitest'
import Fastify from 'fastify'
import compress from '@fastify/compress'
import { userRoutes } from '../src/routes/user.ts'
import { initUserAuthService, issueSession, resetUserAuthForTests } from '../src/services/userAuthService.ts'
import {
  createList, createTag, deleteTag, initUserListService, loadUserLists, setListOrder, setMemberOrder, setTagMembers,
  subscribePublic, tagMapFor, unsubscribe, updateList, updateTag,
} from '../src/services/userListService.ts'
import { initUserProfileService, setProfileAvatar } from '../src/services/userProfileService.ts'
import { png } from './helpers/images.ts'
import { fakeClient } from './helpers/userFakes.ts'

const VIEWER = '0x' + 'aa'.repeat(32), OWNER = '0x' + 'bb'.repeat(32)
const M1 = '0x' + '11'.repeat(32), M2 = '0x' + '22'.repeat(32)

async function build() {
  const f = Fastify()
  await f.register(compress, { global: true, encodings: ['br', 'gzip'] })
  await f.register(userRoutes)
  return f
}

describe('GET /user/tag-map', () => {
  let read: (viewer?: string, tag?: string, headers?: Record<string, string>) => Promise<{ statusCode: number; headers: Record<string, unknown>; body: string }>

  beforeEach(async () => {
    resetUserAuthForTests()
    await initUserAuthService(fakeClient())
    initUserProfileService(fakeClient())
    initUserListService(fakeClient())
    await loadUserLists()
    const f = await build()
    const tokens = { [VIEWER]: await issueSession(VIEWER), [OWNER]: await issueSession(OWNER) }
    read = (viewer = VIEWER, tag, headers = {}) => f.inject({
      method: 'GET', url: '/user/tag-map',
      headers: { authorization: `Bearer ${tokens[viewer]}`, ...(tag ? { 'if-none-match': tag } : {}), ...headers },
    })
  })

  it('answers the map with a tag and a 304 to whoever holds it, never shared-cacheable', async () => {
    const list = await createList(VIEWER, 'Mine', '', 'private')
    const tag = await createTag(VIEWER, list.listId, { name: 'T' })
    await setTagMembers(VIEWER, list.listId, tag.tagId, [M1], [])
    const full = await read()
    expect(full.statusCode).toBe(200)
    expect(JSON.parse(full.body)).toEqual({ lists: tagMapFor(VIEWER) })
    const etag = String(full.headers.etag)
    for (const sent of [etag, etag.replace('W/', ''), `"other", ${etag}`]) {
      const again = await read(VIEWER, sent)
      expect(again.statusCode).toBe(304)
      expect(again.body).toBe('')
      expect(again.headers.etag).toBe(etag)
    }
    for (const r of [full, await read(VIEWER, etag)]) {
      expect(r.headers['cache-control']).toBe('private, no-cache')
      expect(String(r.headers.vary)).toMatch(/authorization/i)
    }
    expect((await read(VIEWER, '"other"')).statusCode).toBe(200)
  })

  it('keeps the tag and the Vary header on a compressed answer', async () => {
    const list = await createList(VIEWER, 'Mine', '', 'private')
    for (let i = 0; i < 30; i++) await createTag(VIEWER, list.listId, { name: `Tag number ${i}` })
    const plain = await read(), packed = await read(VIEWER, undefined, { 'accept-encoding': 'br' })
    expect(packed.headers['content-encoding']).toBe('br')
    expect(packed.headers.etag).toBe(plain.headers.etag)
    expect(String(packed.headers.vary)).toMatch(/authorization/i)
  })

  it('refuses a request without a session, whatever tag it names', async () => {
    const etag = String((await read()).headers.etag)
    const f = await build()
    const r = await f.inject({ method: 'GET', url: '/user/tag-map', headers: { 'if-none-match': etag } })
    expect(r.statusCode).toBe(401)
    expect(r.headers['cache-control']).toBe('no-store')
  })

  it('never matches another account, even for the same content', async () => {
    const mine = await read(VIEWER), theirs = await read(OWNER)
    expect(theirs.body).toBe(mine.body)
    expect((await read(OWNER, String(mine.headers.etag))).statusCode).toBe(200)
  })

  it('moves with everything the answer shows', async () => {
    const own = await createList(VIEWER, 'Mine', '', 'private')
    const shared = await createList(OWNER, 'Theirs', '', 'public')
    const other = await createTag(OWNER, shared.listId, { name: 'Other' })
    let etag = String((await read()).headers.etag)
    const moves = async (what: string, change: () => Promise<unknown>) => {
      await change()
      const r = await read(VIEWER, etag)
      expect(r.statusCode, what).toBe(200)
      expect(JSON.parse(r.body), what).toEqual({ lists: tagMapFor(VIEWER) })
      etag = String(r.headers.etag)
    }
    let tagId = ''
    await moves('a new tag', async () => { tagId = (await createTag(VIEWER, own.listId, { name: 'T' })).tagId })
    await moves('members', () => setTagMembers(VIEWER, own.listId, tagId, [M1, M2], []))
    await moves('a member on another chain', () => setTagMembers(VIEWER, own.listId, tagId, ['solana:11111111111111111111111111111111'], []))
    await moves('member order', async () => {
      const order = tagMapFor(VIEWER).find(l => l.listId === own.listId)!.tags[0].members
      await setMemberOrder(VIEWER, own.listId, tagId, [M2, ...order.filter(m => m !== M2)])
    })
    await moves('the first member\'s profile picture', () => setProfileAvatar(M2, png(8, 8).toString('base64')))
    await moves('a tag\'s name', () => updateTag(VIEWER, own.listId, tagId, { name: 'Renamed' }))
    await moves('a tag\'s icon', () => updateTag(VIEWER, own.listId, tagId, { icon: '🔥' }))
    await moves('a list\'s name', () => updateList(VIEWER, own.listId, { name: 'Renamed' }))
    await moves('a subscription', () => subscribePublic(VIEWER, shared.listId))
    await moves('an edit in a subscribed list', () => updateTag(OWNER, shared.listId, other.tagId, { name: 'Edited' }))
    await moves('list order', () => setListOrder(VIEWER, [shared.listId, 'system', own.listId]))
    await moves('leaving a list', () => unsubscribe(VIEWER, shared.listId))
    await moves('a deleted tag', () => deleteTag(VIEWER, own.listId, tagId))
  })
})
