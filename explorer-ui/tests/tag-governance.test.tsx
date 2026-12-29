import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AccountGovernance as AccountGovernanceData, MembersGovernance } from '../src/governanceTypes'
import type { AccountRef } from '../src/types'
import { AccountGovernance } from '../src/components/gov/AccountGovernance'
import { TagGovernance } from '../src/components/gov/TagGovernance'
import { ForumActivityList } from '../src/components/gov/GovParts'
import { profileTabs } from '../src/components/AccountSections'

vi.mock('../src/components/VotesTab', () => ({ VotesTab: () => null }))

// A tag's Governance tab shows what an account's does, over all the members, and names
// the member wherever a row belongs to one of them.

const ref = (n: number, name: string): AccountRef => {
  const accountId = `0x${String(n).padStart(2, '0').repeat(32)}`
  return { accountId, address: accountId, emoji: '', tag: null, identity: { display: name }, profile: null } as unknown as AccountRef
}
const ann = ref(1, 'Ann'), ben = ref(2, 'Ben'), out = ref(3, 'Outsider')

const lock = (member: AccountRef, locked: string) => ({
  account: member.accountId, member, openPolls: [450], locked, unlockableAsIs: '0', unlockableNow: '0', unlockableCollect: '0', openEnded: locked, schedule: [],
  nextUnlock: null, staker: null, otherLocks: [], spendableAsIs: '0', spendableNow: '0', spendableCollect: '0', lockObservedAt: 1, estimate: true as const,
})
const history = { referendaVoted: 12, lastVote: null, observedFrom: 1 }
const data: MembersGovernance = {
  asOfBlock: 1, members: 2, voting: 2, delegating: 0,
  votes: [{ poll: 450, trackName: 'root', referendum: { index: 450, title: 'Four fifty', status: 'deciding' }, voters: 2, sides: { aye: 1, nay: 1, split: 0 }, balance: '3000000000000', afterEnd: { kind: 'none', until: null } }],
  accountLocks: [lock(ann, '2000000000000'), lock(ben, '1000000000000')], history,
  delegationsOut: [],
  delegationsIn: [{ from: out, members: 2, tracks: 3, balance: '5000000000000' }],
  proxies: { canActFor: [], actedForBy: [{ account: out, member: ann, holder: ann.accountId, proxyType: 'Any', delay: 0, canVote: true, blocked: null }] },
  forum: { posts: 1, comments: 6 },
  deposits: {
    referenda: [{ index: 7, kind: 'decision', who: ben.accountId, account: ben, amount: '1000000000000', placedAt: { blockHeight: 1, extrinsicIndex: 1, timestamp: '2026-01-01T00:00:00Z' }, state: 'refundable', refundedAt: null, status: 'rejected', title: 'Seven' }],
    preimages: [], preimagesAsOfBlock: 1, totals: { held: '1000000000000', refundable: '1000000000000', kept: '0' },
  },
}
const rows = Array.from({ length: 7 }, (_, i) => ({
  type: i ? 'comment' as const : 'post' as const, id: i ? `c${i}` : 's1', threadKey: 's1', title: 'Thread', excerpt: `text ${i}.`, createdAt: '2026-01-01T00:00:00Z', author: i % 2 ? ben : ann,
}))

function render(d: MembersGovernance): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  client.setQueryData(['gov-tag', 't'], d)
  client.setQueryData(['forum-members', 'tag', 't'], { pages: [{ generation: 'g', total: 7, rows, nextCursor: null }], pageParams: [null] })
  return renderToStaticMarkup(<QueryClientProvider client={client}><TagGovernance scope={{ kind: 'tag', tagId: 't' }} /></QueryClientProvider>)
}

function renderAccount(d: AccountGovernanceData): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  client.setQueryData(['gov-account', ann.accountId], d)
  client.setQueryData(['forum-account', ann.accountId], { pages: [{ generation: 'g', total: 7, rows, nextCursor: null }], pageParams: [null] })
  return renderToStaticMarkup(<QueryClientProvider client={client}><AccountGovernance address={ann.accountId} /></QueryClientProvider>)
}

describe("a tag's Governance tab", () => {
  it('lists the forum activity of all members, five rows first, each with its author', () => {
    const html = render(data)
    expect(html).toContain('1 discussion · 6 comments')
    expect(html.match(/gov-activity-kind/g)).toHaveLength(5)
    expect(html).toContain('Ann')
    expect(html).toContain('>started<')
    expect(html).toContain('>commented on<')
    expect(html).toContain('Show more')
  })

  it('shows deposits, incoming delegations and proxies with the member they belong to', () => {
    const html = render(data)
    expect(html).toMatch(/Decision deposit[\s\S]*by [\s\S]*Ben/)
    expect(html).toMatch(/Outsider[\s\S]*delegates[\s\S]*to 2 members on 3 tracks/)
    expect(html).toContain('Proxies (1)')
    expect(html).toMatch(/Can vote for a member[\s\S]*Outsider[\s\S]*>for<[\s\S]*Ann/)
  })

  it("combines the members' votes per referendum and heads each lock with its member", () => {
    const html = render(data)
    expect(html).toMatch(/Four fifty[\s\S]*Aye 1[\s\S]*Nay 1/)
    expect(html).toMatch(/Unlocking[\s\S]*Ann[\s\S]*Ben/)
    expect(html).toContain('2 of 2 members voting now')
  })

  it('has the sections of an account page, in the same order', () => {
    const account = {
      asOfBlock: data.asOfBlock, forum: data.forum, deposits: data.deposits, account: ann, related: [ann.accountId], classes: [], locks: data.accountLocks, gigahdxPendingRewards: null,
      history: { ...history, lastStandardVote: null, source: 'voting-state+direct-calls' },
      votes: [{ account: ann.accountId, cls: 0, trackName: 'root', poll: 450, referendum: data.votes[0].referendum,
        vote: { kind: 'Standard', side: 'Aye', conviction: 1, convictionName: 'Locked1x', balance: '2000000000000', aye: '2000000000000', nay: '0', abstain: '0' },
        weighted: { ayes: '0', nays: '0', support: '0' }, lockedNow: '2000000000000', afterEnd: { kind: 'none', amount: '0', until: null, estimate: false }, finished: false, removalForfeitsRewards: true }],
      delegations: { out: [], in: [{ from: out, to: ann.accountId, cls: 0, trackName: 'root', balance: '5000000000000', conviction: 1, convictionName: 'Locked1x' }] },
      proxies: { canActFor: [], actedForBy: [{ account: out, holder: ann.accountId, proxyType: 'Any', delay: 0, canVote: true, blocked: null }], pure: null },
    } as unknown as AccountGovernanceData
    const outline = (html: string) => [...html.matchAll(/<h3[^>]*>([A-Z][a-z]+(?: [a-z]+)?)|<summary[^>]*>(?:(?!<\/summary>)[\s\S])*?(Proxies)|<span class="k">([^<]+)/g)].map(m => m[1] ?? m[2] ?? m[3])
    const tag = outline(render(data))
    expect(tag).toEqual(['Voted on', 'Locked by votes', 'Unlockable now', 'Next unlock', 'Current votes', 'Unlocking', 'Deposits', 'Delegations', 'Proxies', 'Forum activity', 'Vote history'])
    expect(outline(renderAccount(account))).toEqual(tag)
  })

  it('is offered for a tag with forum activity and no vote', () => {
    const tabs = (hasGovernance: boolean) => profileTabs(1, { orders: 0, liquidity: 0, borrow: 0, requestedView: 'overview' }, undefined, 0, undefined, 0, 0, 0, null, hasGovernance).map(({ key }) => key)
    expect(tabs(true)).toContain('governance')
    expect(tabs(false)).not.toContain('governance')
  })
})

describe("an account's forum activity", () => {
  it('names no author: the page is the author', () => {
    const q = { data: { pages: [{ generation: 'g', total: 1, rows: [{ ...rows[0], author: undefined }], nextCursor: null }] }, isLoading: false, isError: false, isFetching: false, failureReason: null, hasNextPage: false }
    const html = renderToStaticMarkup(<ForumActivityList q={q as never} />)
    expect(html).toContain('>Started<')
    expect(html).not.toContain('addr-pill')
  })
})
