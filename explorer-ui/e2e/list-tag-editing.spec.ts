import { expect, seedSession, test } from './fixtures/test'
import type { UserMockState } from './fixtures/test'
import type { AccountRef, ListTagDetail } from '../src/types'

// Editing a list that holds many tags: the panels mount a batch at a time, a
// member edit lands from the save's own reply (no refetch of the whole list), and
// the tag page's Edit opens that one tag's editor on the list page.

const LIST_ID = 'big-list'
// Tag ids are UUID-shaped, as userListService mints them: TagDetail only treats
// that shape as a possible user tag.
const tagId = (i: number) => `3fa85f64-5717-4562-b3fc-${String(i).padStart(12, '0')}`
const member = (i: number): AccountRef => {
  const hex = i.toString(16).padStart(64, '0')
  return { accountId: `0x${hex}`, address: `0x${hex.slice(24)}`, emoji: '👤', tag: null }
}
// Two-digit names keep the server's alphabetical order equal to the index order.
const tag = (i: number): ListTagDetail => ({
  tagId: tagId(i), name: `Tag ${String(i).padStart(2, '0')}`, color: '#5865f2', icon: '', displayIcon: '', note: '', members: [member(i)],
})
const NEW_MEMBER = '0x2c1F9eB7a4D0c83E5f6A1b9D2c7E04aF8b3D16C9'

function seedBigList(state: UserMockState, count: number): void {
  const tags = Array.from({ length: count }, (_, i) => tag(i + 1))
  state.lists.push({
    listId: LIST_ID, name: 'Big list', note: '', visibility: 'private', isPersonal: false,
    owner: state.account, tagCount: tags.length, accountCount: tags.length, subscriberCount: 0, tags,
  })
  state.order.push(LIST_ID)
  state.tagMap = {
    lists: [
      { listId: LIST_ID, name: 'Big list', tags: tags.map(t => ({ tagId: t.tagId, name: t.name, color: t.color, icon: t.icon, members: t.members.map(m => m.accountId) })) },
      { listId: 'system', name: 'Hydration', tags: [] },
    ],
  }
}

test('a list with many tags mounts its panels a batch at a time', async ({ page, userMock }) => {
  await seedSession(page, userMock)
  seedBigList(userMock.state, 60)
  await page.goto(`/list/${LIST_ID}`)

  const panels = page.locator('.panel', { has: page.locator('.tag-panel-link') })
  await expect(panels).toHaveCount(25)
  await expect(page.locator('.list-tag-more')).toContainText('25 of 60 tags')

  // The button by hand, without scrolling (scrolling there loads on its own).
  await page.getByRole('button', { name: 'Show more' }).dispatchEvent('click')
  await expect(panels).toHaveCount(50)

  // Scrolling to the end mounts the rest; the footer goes once nothing is left.
  await page.locator('.list-tag-more').scrollIntoViewIfNeeded()
  await expect(panels).toHaveCount(60)
  await expect(page.locator('.list-tag-more')).toHaveCount(0)
})

test('a member edit shows from the save\'s reply, without reloading the whole list', async ({ page, userMock }) => {
  await seedSession(page, userMock)
  seedBigList(userMock.state, 30)
  let listReads = 0
  page.on('request', req => { if (req.method() === 'GET' && new URL(req.url()).pathname.endsWith(`/user/lists/${LIST_ID}`)) listReads++ })
  await page.goto(`/list/${LIST_ID}`)

  const panel = page.locator('.panel', { has: page.locator(`.tag-panel-link[href="/tag/${tagId(1)}"]`) })
  await expect(panel.locator('.tag-member-chips .addr-pill')).toHaveCount(1)
  const readsBefore = listReads

  await panel.locator('.acct-picker input').fill(NEW_MEMBER)
  await panel.locator('.acct-picker input').press('Enter')
  await expect(panel.locator('.tag-member-chips .addr-pill')).toHaveCount(2)
  await expect(panel).toContainText('· 2 accounts')

  // The tag map still refreshes for pills elsewhere, in the same moment a reload of
  // the list would start; the list itself is not read again.
  const tagMapRefresh = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/user/tag-map'))
  await panel.getByRole('button', { name: `Remove ${NEW_MEMBER}` }).click()
  await expect(panel.locator('.tag-member-chips .addr-pill')).toHaveCount(1)
  await tagMapRefresh
  await page.waitForLoadState('networkidle')
  expect(listReads).toBe(readsBefore)
})

test('the tag page\'s Edit opens that one tag\'s editor, and "Show all" returns to every tag', async ({ page, userMock }) => {
  await seedSession(page, userMock)
  seedBigList(userMock.state, 40)
  // Past the first batch, so the one-tag view is the only way it shows at once.
  const target = tagId(33)
  await page.goto(`/tag/${target}`)

  const edit = page.getByRole('link', { name: 'Edit tag' })
  await expect(edit).toHaveAttribute('href', `/list/${LIST_ID}?tag=${target}`)
  await edit.click()

  await expect(page).toHaveURL(new RegExp(`/list/${LIST_ID}\\?tag=${target}$`))
  const panels = page.locator('.panel', { has: page.locator('.tag-panel-link') })
  await expect(panels).toHaveCount(1)
  await expect(panels.first()).toContainText('Tag 33')
  await expect(page.locator('.list-tag-focus')).toContainText('Editing one tag')

  await page.locator('.list-tag-focus').getByRole('link', { name: 'Show all 40 tags' }).click()
  await expect(page).toHaveURL(new RegExp(`/list/${LIST_ID}$`))
  await expect(panels).toHaveCount(25)
})

test('a subscribed list\'s tag page offers no Edit', async ({ page, userMock }) => {
  await seedSession(page, userMock)
  const owner: AccountRef = { accountId: '0x' + 'cd'.repeat(32), address: '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty', emoji: '🦉', tag: null }
  const t = tag(1)
  userMock.state.subscriptions.push({
    listId: 'foreign', name: 'Whales', note: '', visibility: 'public', isPersonal: false,
    owner, tagCount: 1, accountCount: 1, subscriberCount: 3, tags: [t],
  })
  userMock.state.tagMap = {
    lists: [
      { listId: 'foreign', name: 'Whales', tags: [{ tagId: t.tagId, name: t.name, color: t.color, icon: t.icon, members: t.members.map(m => m.accountId) }] },
      { listId: 'system', name: 'Hydration', tags: [] },
    ],
  }
  await page.goto(`/tag/${t.tagId}`)
  await expect(page.locator('.acct-meta > .tag')).toContainText('Tag 01')
  await expect(page.getByRole('link', { name: 'Edit tag' })).toHaveCount(0)
})
