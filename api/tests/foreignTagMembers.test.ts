import { describe, it, expect, beforeEach } from 'vitest'
import {
  initUserListService, loadUserLists, createList, createTag, setTagMembers, setMemberOrder, updateList,
  getList, tagMapFor, visibleTagMembers, publicTagById, viewerTaggedAccounts, directoryFoldFor, tagDisplayIcon,
} from '../src/services/userListService.ts'
import { listDetailResponse } from '../src/routes/user.ts'
import { resolveActivityTarget } from '../src/notifications/ruleTargets.ts'
import { externalChainRef } from '../src/services/explorerService.ts'
import { foreignMemberRef, parseForeignAddress } from '../src/services/foreignAddress.ts'
import { hydrationAddress } from '../src/services/omniwatchIdentity.ts'
import { fakeClient, insertedRows } from './helpers/userFakes.ts'

const OWNER = '0x' + 'aa'.repeat(32)
const LOCAL = '0x' + '11'.repeat(32)
const SS58 = '15DajYeqgb4ADkb8scVCcNaXjfM1SV9PLvqjNDkpH6kBDRLZ'
const SOL = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'
const SUI = '0x6a07fa01f106d6b4822007ab2f47270bbf31ee446db302d049b4615c46f01c7d'

describe('an address on Solana or Sui', () => {
  it('is named by its chain: Solana bare, Sui by its prefix', () => {
    expect(parseForeignAddress(SOL)?.id).toBe(`solana:${SOL}`)
    expect(parseForeignAddress(`solana:${SOL}`)?.id).toBe(`solana:${SOL}`)
    expect(parseForeignAddress(`SUI:${SUI.toUpperCase().replace('0X', '0x')}`)?.id).toBe(`sui:${SUI}`)
  })

  it('is never read from a Hydration address, a bare 32-byte key or a malformed text', () => {
    for (const text of [SS58, SUI, LOCAL, '0x' + '22'.repeat(20), 'sui:0x2', `${SOL}x`, 'solana:', '1'.repeat(33), ''])
      expect(parseForeignAddress(text)).toBeNull()
  })

  it('has the id a cross-chain transfer names its far end by', () => {
    const bytes = parseForeignAddress(SOL)!.bytes
    expect(externalChainRef('solana:101', bytes)?.account?.tagKey).toBe(`solana:${SOL}`)
    expect(externalChainRef('sui:0x35834a8a', SUI)?.account?.tagKey).toBe(`sui:${SUI}`)
    expect(externalChainRef('polkadot:1000', SUI)?.account?.tagKey).toBeUndefined()
  })
})

describe('a tag holding addresses on other chains', () => {
  let client: ReturnType<typeof fakeClient>
  let listId: string, tagId: string
  beforeEach(async () => {
    client = fakeClient(); initUserListService(client); await loadUserLists()
    listId = (await createList(OWNER, 'Mine', '', 'private')).listId
    tagId = (await createTag(OWNER, listId, { name: 'Whale' })).tagId
    await setTagMembers(OWNER, listId, tagId, [SOL, LOCAL, `sui:${SUI}`], [])
  })

  it('stores them under prefixed ids and shows them with their explorer', () => {
    expect(insertedRows(client, 'user_tag_members').map(r => r.account_id)).toEqual([`solana:${SOL}`, LOCAL, `sui:${SUI}`])
    const [sol, local, sui] = listDetailResponse(getList(listId)!, OWNER).tags[0].members as ReturnType<typeof foreignMemberRef>[]
    expect(sol).toMatchObject({ address: SOL, foreign: { chain: 'Solana' } })
    expect(sui).toMatchObject({ address: SUI, foreign: { chain: 'Sui' } })
    expect(local.foreign).toBeUndefined()
  })

  it('ships them in the tag map, and keeps them out of every account read', async () => {
    expect(tagMapFor(OWNER).find(l => l.listId === listId)!.tags[0].members).toContain(`sui:${SUI}`)
    expect(visibleTagMembers(OWNER, listId, tagId)).toMatchObject({ members: [LOCAL], foreign: [`solana:${SOL}`, `sui:${SUI}`] })
    await updateList(OWNER, listId, { visibility: 'public' })
    expect(publicTagById(tagId)).toMatchObject({ members: [LOCAL], foreign: [`solana:${SOL}`, `sui:${SUI}`] })
    expect([...viewerTaggedAccounts(OWNER)]).toEqual([LOCAL])
    expect(directoryFoldFor(OWNER)!.ids).toEqual([LOCAL])
    expect(resolveActivityTarget(OWNER, { kind: 'list-tag', listId, tagId })).toMatchObject({ members: [LOCAL], memberCount: 1 })
  })

  it('takes a bare 32-byte key as Sui unless Hydration knows it', async () => {
    const pot = '0x6d6f646c70792f74727372790000000000000000000000000000000000000000'
    const [here, unknown, h160] = ['0x' + '33'.repeat(32), '0x' + '44'.repeat(32), '0x' + '55'.repeat(20)]
    client.hydrationKeys = [here]
    const tag = await setTagMembers(OWNER, listId, tagId, [here, unknown.toUpperCase().replace('0X', '0x'), h160, pot, LOCAL], [])
    expect(tag.order.slice(3)).toEqual([here, `sui:${unknown}`, `0x45544800${'55'.repeat(20)}${'0'.repeat(16)}`, pot])
  })

  it('names a held address by the form the list holds it in', async () => {
    await setTagMembers(OWNER, listId, tagId, [SUI, LOCAL], [])
    expect(tagMapFor(OWNER).find(l => l.listId === listId)!.tags[0].members).toEqual([`solana:${SOL}`, LOCAL, `sui:${SUI}`])
    const tag = await setTagMembers(OWNER, listId, tagId, [], [SUI])
    expect(tag.order).toEqual([`solana:${SOL}`, LOCAL])
  })

  it('holds a Hydration account beside the same bytes on Sui', async () => {
    const tag = await setTagMembers(OWNER, listId, tagId, [hydrationAddress(SUI)], [])
    expect(tag.order.slice(-2)).toEqual([`sui:${SUI}`, SUI])
    await setTagMembers(OWNER, listId, tagId, [], [`sui:${SUI}`])
    expect(tag.order).toEqual([`solana:${SOL}`, LOCAL, SUI])
  })

  it('reorders them, moves them between tags and wears a Hydration member\'s face first', async () => {
    const tag = await setMemberOrder(OWNER, listId, tagId, [`sui:${SUI}`, `solana:${SOL}`, LOCAL])
    expect(tagDisplayIcon('', tag.order)).toBe(tagDisplayIcon('', [LOCAL]))
    const other = (await createTag(OWNER, listId, { name: 'Other' })).tagId
    await setTagMembers(OWNER, listId, other, [SOL], [])
    expect(tag.order).toEqual([`sui:${SUI}`, LOCAL])
  })
})
