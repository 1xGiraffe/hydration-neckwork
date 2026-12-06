import { beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { initUserAuthService, issueSession, onSessionRevoked, resetUserAuthForTests, revokeSession, revokeSessionByHash } from '../src/services/userAuthService.ts'
import { createTelegramLink, dropTelegramLinksOfSession, resetTelegramLinksForTests, telegramLinkStatus } from '../src/notifications/telegramBot.ts'
import { channelsFor, createWebPushChannel, initNotifications, loadNotifications, removeChannelsOfSession } from '../src/notifications/notificationStore.ts'
import { initUserApiTokenService, revokeApiTokensOfSession } from '../src/services/userApiTokenService.ts'
import { fakeClient, insertedRows, type FakeClient } from './helpers/userFakes.ts'

const OWNER = '0x' + 'ab'.repeat(32)
const sub = (id: string) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${id}`, p256dh: 'p'.repeat(20), auth: 'a'.repeat(20) })
const hashOf = (token: string) => createHash('sha256').update(token).digest('hex')

describe('signing another device out removes what that session set up', () => {
  let client: FakeClient
  beforeEach(async () => {
    resetUserAuthForTests()
    client = fakeClient({ user_api_tokens: [] })
    await initUserAuthService(client)
    initNotifications(client)
    await loadNotifications()
    initUserApiTokenService(client)
    onSessionRevoked(removeChannelsOfSession)
    onSessionRevoked(revokeApiTokensOfSession)
    onSessionRevoked(dropTelegramLinksOfSession)
    resetTelegramLinksForTests()
  })

  it('drops the revoked session’s push channel and keeps the others', async () => {
    const stolen = await issueSession(OWNER)
    const mine = await issueSession(OWNER)
    await createWebPushChannel(OWNER, sub('stolen'), '', hashOf(stolen))
    await createWebPushChannel(OWNER, sub('mine'), '', hashOf(mine))
    await createWebPushChannel(OWNER, sub('older'))
    await revokeSessionByHash(OWNER, hashOf(stolen))
    expect(channelsFor(OWNER).map(c => (c.config as { endpoint: string }).endpoint).sort()).toEqual([
      sub('mine').endpoint, sub('older').endpoint,
    ])
  })

  it('revokes the tokens the revoked session minted', async () => {
    const stolen = await issueSession(OWNER)
    const rows = [{ token_hash: 't1', account_id: OWNER, label: '', token_prefix: 'hdd_t1', created_at: '2026-12-01 00:00:00', last_used_at: '1970-01-01 00:00:00', created_session: hashOf(stolen), deleted: 0 }]
    const tokenClient = fakeClient({ user_api_tokens: rows })
    initUserApiTokenService(tokenClient)
    await revokeSessionByHash(OWNER, hashOf(stolen))
    expect(insertedRows(tokenClient, 'user_api_tokens')).toEqual([expect.objectContaining({ token_hash: 't1', deleted: 1 })])
  })

  it('keeps everything when the owner signs out of the current session', async () => {
    const mine = await issueSession(OWNER)
    await createWebPushChannel(OWNER, sub('mine'), '', hashOf(mine))
    await revokeSession(mine)
    expect(channelsFor(OWNER)).toHaveLength(1)
  })

  it('keeps the session an existing channel was first registered under', async () => {
    const first = await issueSession(OWNER)
    const second = await issueSession(OWNER)
    await createWebPushChannel(OWNER, sub('same'), '', hashOf(first))
    await createWebPushChannel(OWNER, sub('same'), '', hashOf(second))
    await revokeSessionByHash(OWNER, hashOf(second))
    expect(channelsFor(OWNER)).toHaveLength(1)
  })

  it('drops a pending Telegram link the revoked session minted', async () => {
    const stolen = await issueSession(OWNER)
    const link = createTelegramLink(OWNER, hashOf(stolen))!
    expect(telegramLinkStatus(link.linkId, OWNER)).toBe('pending')
    await revokeSessionByHash(OWNER, hashOf(stolen))
    expect(telegramLinkStatus(link.linkId, OWNER)).toBe('expired')
  })

  it('leaves untagged tokens alone', async () => {
    await revokeApiTokensOfSession('', OWNER)
    expect(insertedRows(client, 'user_api_tokens')).toEqual([])
  })
})
