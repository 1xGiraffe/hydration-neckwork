import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

const holdings = vi.hoisted(() => ({ usd: 0 as number | null }))
vi.mock('../src/services/forumWrite.ts', () => ({
  forumHoldingsUsd: async () => holdings.usd,
  forumMinWriteUsd: () => 1,
  usdWords: (v: number) => `$${v.toFixed(2)}`,
}))

const { userRoutes } = await import('../src/routes/user.ts')
const { initUserAuthService, issueSession, resetUserAuthForTests } = await import('../src/services/userAuthService.ts')
const { initUserProfileService, loadUserProfiles } = await import('../src/services/userProfileService.ts')
const { initUserListService, loadUserLists } = await import('../src/services/userListService.ts')
const { fakeClient } = await import('./helpers/userFakes.ts')

const ACC = '0x' + 'ef'.repeat(32)

describe('setting a profile name or picture takes the forum holdings', () => {
  let auth: Record<string, string>
  beforeEach(async () => {
    resetUserAuthForTests()
    const client = fakeClient()
    await initUserAuthService(client)
    initUserProfileService(client)
    await loadUserProfiles()
    initUserListService(client)
    await loadUserLists()
    auth = { authorization: `Bearer ${await issueSession(ACC)}` }
  })

  async function put(url: string, payload: object) {
    const app = Fastify()
    await app.register(userRoutes)
    const res = await app.inject({ method: 'PUT', url, headers: auth, payload })
    await app.close()
    return res
  }

  it('refuses a name below the threshold, allows clearing it, and accepts one above', async () => {
    holdings.usd = 0.5
    expect((await put('/user/profile', { name: 'Treasury' })).statusCode).toBe(403)
    expect((await put('/user/profile', { name: '' })).statusCode).toBe(200)
    expect((await put('/user/profile/avatar', { data: 'AAAA' })).statusCode).toBe(403)
    holdings.usd = null
    expect((await put('/user/profile', { name: 'Treasury' })).statusCode).toBe(503)
    holdings.usd = 5
    const ok = await put('/user/profile', { name: 'Alice' })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().name).toBe('Alice')
  })
})
