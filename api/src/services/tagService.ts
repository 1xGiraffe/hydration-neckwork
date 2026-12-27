import type { ClickHouseClient } from '../db/client.ts'
import { normalizeAddress } from './addressIdentity.ts'
import { accountIcon } from './omniwatchIdentity.ts'
import { blake2AsU8a } from '@polkadot/util-crypto'
import { u8aToHex } from '@polkadot/util'
import { RareEventLedger, type RareEventRow } from './rareEventLedger.ts'
import { JUICER_CONTRACTS, JUICER_KEEPERS } from './juicer.ts'
import { asJob } from './runningJobs.ts'

// Address tags. The whole tag set is user-curated and small, so it lives in
// memory (refreshed on every edit) for O(1) display resolution, and is also
// joined directly in ClickHouse for aggregate grouping (Holders).
export interface Tag {
  tagId: string
  name: string
  color: string
  note: string
  icon: string      // explicit icon URL/emoji, or '' to derive from first member
  members: string[] // normalized account_ids
}
export interface AccountTag { tagId: string; name: string; color: string; icon: string; memberCount: number }

// Holders whose own token dominates their balance sheet, for which the surfaces
// also show value with HDX and its LP positions taken out. HDX is ~2/3 of the
// Treasury's holdings, so the plain figure mostly reports the HDX price and says
// little about the diversified reserve — the second reading is what makes the
// chart legible. Code-defined rather than a tag column: it is a property of what
// the account IS, not of how the tag is presented, and DEFAULT_TAGS syncs only
// presentation into the database.
const EX_HDX_VALUE_TAGS = new Set(['treasury'])
export function showsExHdxValue(tagId: string | null | undefined): boolean {
  return tagId != null && EX_HDX_VALUE_TAGS.has(tagId)
}

let client: ClickHouseClient
const byAccount = new Map<string, AccountTag>()
const byTag = new Map<string, Tag>()

export function initTagService(c: ClickHouseClient): void { client = c }

// A tag's display icon: explicit icon if set, else the first member's icon via
// the SAME derivation the member pills use (accountIcon) — a custom image icon
// (e.g. a Discord emoji) wins over the fallback emoji char, so the group shows
// exactly what its first member shows (e.g. Treasury → 🏦, Polkadot Treasury →
// the members' custom Polkadot icon).
function iconFor(tag: Tag): string {
  if (tag.icon) return tag.icon
  const first = tag.members[0]
  if (!first) return '🏷️'
  const icon = accountIcon(first)
  return icon.emojiUrl || icon.emoji
}

export async function loadTags(): Promise<void> {
  const res = await client.query({
    query: `
      SELECT label_id, label_name, color, note, icon, account_id
      FROM price_data.account_tags FINAL
      WHERE deleted = 0
      ORDER BY label_id, account_id`,
    format: 'JSONEachRow',
  })
  const rows = await res.json<{ label_id: string; label_name: string; color: string; note: string; icon: string; account_id: string }>()
  byAccount.clear()
  byTag.clear()
  for (const r of rows) {
    let tag = byTag.get(r.label_id)
    if (!tag) {
      tag = { tagId: r.label_id, name: r.label_name, color: r.color, note: r.note, icon: r.icon, members: [] }
      byTag.set(r.label_id, tag)
    }
    tag.members.push(r.account_id)
  }
  // Resolve each tag's display icon once members are known, then index accounts.
  for (const tag of byTag.values()) {
    const icon = iconFor(tag)
    tag.icon = icon
    for (const accountId of tag.members) {
      byAccount.set(accountId, { tagId: tag.tagId, name: tag.name, color: tag.color, icon, memberCount: tag.members.length })
    }
  }
  byH160 = truncatedH160Index([...byTag.values()])
}

export function tagForAccount(accountId: string): AccountTag | null {
  return byAccount.get(accountId) ?? null
}

// ERC-20/aToken balances of NATIVE accounts are recorded EVM-side under
// H160 = first 20 bytes of the AccountId32 (runtime truncation). blake2-derived
// accounts (stableswap pools, …) can't be reconstructed from the H160 alone, so
// this reverse index over the tagged accounts resolves such aliases back to the
// real account. ETH-prefixed members are skipped — their truncation is a
// genuine EVM address, not an alias.
export function truncatedH160Index(tags: Tag[]): Map<string, string> {
  const idx = new Map<string, string>()
  for (const tag of tags) {
    for (const accountId of tag.members) {
      if (!/^0x[0-9a-f]{64}$/i.test(accountId) || accountId.toLowerCase().startsWith('0x45544800')) continue
      idx.set('0x' + accountId.slice(2, 42).toLowerCase(), accountId)
    }
  }
  return idx
}

let byH160 = new Map<string, string>()
export function taggedAccountByH160(h160: string): string | null {
  return byH160.get(h160.toLowerCase()) ?? null
}
// All (h160 → owner) truncation pairs — for SQL-side remapping of ETH-prefixed
// rows in grouped rankings (accounts directory, holders).
export function taggedTruncationPairs(): [string, string][] {
  return [...byH160.entries()]
}
// AMM pool accounts (XYK pair + stableswap accounts) — derived, non-modl ids
// whose transfer legs are pool plumbing behind trade/liquidity rows.
export function ammPoolAccounts(): Set<string> {
  const out = new Set<string>()
  for (const tagId of ['xyk-pools', 'stableswap-pools']) {
    for (const m of byTag.get(tagId)?.members ?? []) out.add(m.toLowerCase())
  }
  return out
}
export function getTag(tagId: string): Tag | null {
  return byTag.get(tagId) ?? null
}
export function allTags(): Tag[] {
  return [...byTag.values()].sort((a, b) => a.name.localeCompare(b.name))
}

// The HDX token icon (asset 0 on the Galactic Council asset-metadata CDN), used by
// the fee tags so they render the HDX logo.
const HDX_ICON = 'https://cdn.jsdelivr.net/gh/galacticcouncil/intergalactic-asset-metadata@master/v2/polkadot/2034/assets/0/icon.svg'
// The HOLLAR token icon (asset 222 on the same CDN), used by the HOLLAR tags.
const HOLLAR_ICON = 'https://cdn.jsdelivr.net/gh/galacticcouncil/intergalactic-asset-metadata@master/v2/polkadot/2034/assets/222/icon.svg'
// The BIL token icon (asset 55 on the same CDN), used by the BIL issuer tag.
const BIL_ICON = 'https://cdn.jsdelivr.net/gh/galacticcouncil/intergalactic-asset-metadata@master/v2/polkadot/2034/assets/55/icon.svg'

// Tags are a fixed, code-defined set — there is no create/edit/delete API. This is
// the canonical definition; an empty `icon` derives the avatar from the first
// member's omniwatch emoji (e.g. Treasury → 🏦). seedDefaultTags() syncs this set
// into the database on every start, so a fresh database gets all of them and an
// existing one picks up additions.
// The money market's reward vault, in the truncated-account form its on-chain
// activity is indexed under. Lives here rather than beside its reader so the tag
// and the reward-claim classification in explorerService name the same account.
export const INCENTIVES_REWARD_POT = '0x45544800112c208b900bcfc9ff8131d0f45769cb6c7c7d8d0000000000000000'

export const DEFAULT_TAGS: { tagId: string; name: string; color: string; note: string; icon: string; addresses: string[] }[] = [
  {
    tagId: 'kraken', name: 'Kraken', color: '#7b6cf6', note: '', icon: '/tag-icons/kraken.jpg',
    addresses: [
      '14n8ferDrb3uorc5esxHgt2gePPFDTSn4qvxBywVEosejVFL',
      '12p8TxkyfmQBaSLooHA1NWRVjv7R8qgWfvKbVabEoH41L8jJ',
      '12xtAYsRUrmbniiWQqJtECiBQrMn8AypQcXhnQAc6RB6XkLW',
      '15DajYeqgb4ADkb8scVCcNaXjfM1SV9PLvqjNDkpH6kBDRLZ',
      '1oJ65RyN3Ht7SMzWjdVKAbv9FBC6gUXNd97h4AjeVNTFqQn',
      '148GnWxDeGsoF6yZMEWyk1LDkx25gGDVWfrLEE7wyzsxVJ4U',
      '16MLQm1sSzec4JJN4NKvH8xUMz9vt6weRvRKu2gXgWxMcZ5S',
    ],
  },
  {
    tagId: 'hdx-kraken-lp', name: 'HDX Kraken LP', color: 'var(--accent)', note: '', icon: HDX_ICON,
    addresses: ['121VfWrMN1DwrHu1Jc8UE7Cppp7YHcZxtnFDZnZCztpdeHDX'],
  },
  {
    tagId: 'polkadot-treasury', name: 'Polkadot Treasury', color: '#e6007a', note: 'Polkadot relay-chain treasury accounts', icon: '',
    addresses: [
      '12pPnA1aFic3ibBh9xMwssM1779vfrJBxqD4mDy8d18r4g95',
      '141gr5xsEbUwh3wyeANrTqWTEg92KcEzXxiNofVRvW66Dprt',
      '12cFn9YP36xQyEkvPGyjHQRS1WMNLdVFRs6k8KTTbpswYcus',
      '15UEyLQvUKMjxPi8NzighnsWfWHWy9jjerCyt4KoF5GuEK5k',
      '13JjZiX7QvmHCxwAmT92zugLE4yFNcjFFsbGirTaaYUp5xio',
      '14xmwinmCEz6oRrFdczHKqHgWNMiCysE2KrA4jXXAAM1Eogk',
    ],
  },
  {
    tagId: 'polkadot-fellowship', name: 'Polkadot Fellowship', color: '#e6007a', note: 'Polkadot Technical Fellowship account', icon: '',
    addresses: ['16VcQSRcMFy6ZHVjBvosKmo7FKqTb8ZATChDYo8ibutzLnos'],
  },
  {
    tagId: 'moonbeam-treasury', name: 'Moonbeam Treasury', color: '#53cbc9', note: 'Moonbeam treasury account', icon: '',
    addresses: ['13cKp89NgPL56sRoVRpBcjkGZPrk4Vf4tS6ePUD96XhAXozG'],
  },
  {
    // Snowbridge's Polkadot-side account — the Ethereum <-> Polkadot bridge. Named
    // for the same reason as the Wormhole Relay below: an asset that
    // crossed a bridge arrives from the bridge's own account, so without a label
    // the counterparty on such a transfer reads as an anonymous address rather
    // than as "this came over Snowbridge".
    //
    // Colour: the tag renders as TEXT (`color: tag.color` on .tag), so it has to
    // carry on both themes — #EFEDEA in light, #030816 in dark. A true ice blue
    // cannot: the palest house blue (#86c4f5) is 1.6:1 on light. This is the
    // bluest tone that clears 3:1 on BOTH (3.43:1 light, 4.99:1 dark) and still
    // reads as Snowbridge's ice blue rather than a generic navy.
    tagId: 'snowbridge', name: 'Snowbridge', color: '#1B85C9', note: 'Snowbridge — the Ethereum ↔ Polkadot bridge; assets bridged from Ethereum arrive from this account', icon: '❄️',
    addresses: ['16PL8D6JXsi18EQZKuap9eLbsehMRMgcqdCf735qBmA5NSFc'],
  },
  {
    // The Wormhole Relay: a fast path for inbound Wormhole transfers (see
    // wormholeFastRelay.ts). The relayer account 0xf1db…3547 submits each fast
    // message, the receiver 0x35bf…8a verifies it, and the pool 0x70e9…f976 pays the
    // user out of inventory; the NTT transfer that settles it mints into the pool
    // minutes later. Until the Moonbeam route ended (2026-07) the same relayer reached
    // Hydration over XCM from Moonbeam, which is why it also appears as the far-side
    // sender of Moonbeam arrivals. Labelled so the pool's payouts and refills — and the
    // relayer's gas legs — read as the relay's, not as an anonymous contract's.
    //
    // The id keeps its original slug: it is the tag's URL, and renaming it would
    // break every link to /tag/moonbeam-wormhole for no gain in meaning.
    tagId: 'moonbeam-wormhole', name: 'Wormhole Relay', color: '#2ba69c', note: 'Wormhole Relay — fast delivery of inbound Wormhole transfers: the relayer submits the fast message, the pool pays the recipient at once, and the NTT transfer that follows refills the pool', icon: '📡',
    addresses: [
      '0xf1db8c4bfbb3d6a97c9b669a2ffc0b70f41f3547', // relayer
      '0x70e9b12c3b19cb5f0e59984a5866278ab69df976', // liquidity pool (pays deliveries, receives settlements)
      '0x35bf3a1b9ac564c8f66c97cea1ee410cd3f97c8a', // fast-message receiver
    ],
  },
  {
    // Explicit icon: with no explicit icon a tag borrows its first member's
    // emoji, and "first" follows account-id sort order — adding a member can
    // silently change the tag's face (🏦 became 🦆 when the pot list grew).
    tagId: 'treasury', name: 'Treasury', color: '', note: '', icon: '🏦',
    // main pot + the py/trsry sub-account (suffix 0x08627411) observed on-chain
    addresses: [
      '13UVJyLnbVp9RBZYFwFGyDvVd1y27Tt8tkntv6Q7JVPhFsTB', modlAccountId('py/trsry', '08627411'),
      '15qyoAjtLwtu7stVJ5qdsj7QJsfaxQEU3ZrihHExzC6hQyHA',
      '1C1rAhLjoNjmm4cP4eYjWDywXVHa5f6XH3bKRmPikSkR3nv',
      '164x3jtTcyT6tPRjMhi9ojkzXkBhFKdA3LxKbocdZjQaezBC',
      // Pure proxy created by the Council multisig on 2026-11-24 with the Treasury as its
      // Any delegate; referendum 468 names it with the two above as Treasury collateral.
      '16fYk3HAZ9g7YAvfA72nLK6rqRdBv98VBVSQpAfvUZiAKqBX',
      '123dwFLLwME2hS12qWMREwYFefM4cHnEmH5go3Vq7mAtDdv9',
      '13NWq5jfYPMthrdBpGsj4EaiJi21vDUUMeExcMVEVzzZzuVh',
    ],
  },
  {
    tagId: 'hydration-multisig', name: 'Hydration Multisig', color: '', note: 'Hydration protocol multisig accounts', icon: '✍🏻',
    addresses: [
      '16RJh4z1eUHpC3ntre9H2noKGKxihkSqog9PBt9bRbAnj4RE',
      '14SuF79gUvkt2sXEZP6d7PB8prUKWekyLkUGLJ3YJLt3GBZ',
    ],
  },
  // ---- pallet accounts (accounts with no extrinsics, decoded from their
  // "modl" + PalletId structure and matched to hydration-node constants) ----
  {
    tagId: 'omnipool', name: 'Omnipool', color: '#2b7de6', note: 'Omnipool pallet account — the AMM counterparty holding all Omnipool liquidity', icon: '',
    addresses: [modlAccountId('omnipool')],
  },
  {
    tagId: 'staking-pot', name: 'Staking Pot', color: 'var(--accent)', note: 'HDX staking pallet pot (PalletId staking#)', icon: '',
    addresses: [modlAccountId('staking#')],
  },
  {
    tagId: 'fee-processor', name: 'Fee Processor', color: 'var(--accent)', note: 'Collected transaction fees awaiting conversion/distribution (PalletId feeproc/)', icon: '',
    addresses: [modlAccountId('feeproc/')],
  },
  {
    tagId: 'gigahdx-pots', name: 'GIGAHDX Pot', color: 'var(--accent)', note: 'GIGAHDX staking pallet pots — the stHDX gigapot and reward pools', icon: '',
    addresses: [modlAccountId('gigahdx!'), modlAccountId('gigarwd!'), modlAccountId('gigarwd!', Buffer.from('alc', 'latin1').toString('hex'))],
  },
  {
    // ICE (runtime 443) settles every limit-order and DCA intent through its pot: the
    // owner's input moves in, the pot trades what was not matched against another
    // intent through the pools, and the fill moves out — 12k pool trades by October
    // 2026 with no extrinsic of its own. Untagged it read as an anonymous "ice_ice#"
    // trading $813k. The matched-volume fee goes to its fee account. System
    // infrastructure, never an internal payer: the fees it pays are its users'.
    tagId: 'ice-pot', name: 'ICE Pot', color: 'var(--cat-intent)',
    note: 'ICE intent settlement (runtime 443): the pot every limit-order and DCA intent fills through — it takes the owner\'s input, trades the unmatched remainder through the pools and pays the fill out — and the fee account the matched-volume fee is swept to',
    icon: '🧊',
    addresses: [modlAccountId('ice_ice#'), modlAccountId('ice_fee#')],
  },
  {
    tagId: 'pallet-pots', name: 'Pallet Pot', color: '#6a7187', note: 'Assorted pallet accounts: router executor, liquidations, bonds, vesting, OTC settlements, currency reserve', icon: '⚙️',
    addresses: [modlAccountId('routerex'), modlAccountId('lqdation'), modlAccountId('pltbonds'), modlAccountId('py/vstng'), modlAccountId('otcsettl'), modlAccountId('curreser')],
  },
  {
    tagId: 'fee-referrals', name: 'Fee (Referrals)', color: 'var(--accent)', note: '', icon: HDX_ICON,
    addresses: ['13UVJyLnyqpyNGDQwYM5WAYntAQ1paUYsH1hhiwjqRcREWYM'],
  },
  {
    tagId: 'hollar-stability-module', name: 'HOLLAR Stability Module', color: '#b3cf92', note: '', icon: HOLLAR_ICON,
    // EVM precompile (contract interface) + the py/hsmod substrate pallet pot
    // holding the module's aToken collateral — same module, two account forms.
    addresses: ['0x000000000000000000000000000000000000090a', modlAccountId('py/hsmod')],
  },
  {
    // The vault the money market's Aave RewardsController pulls from when a user
    // claims incentives: it has never signed an extrinsic, yet has paid BNC, PRIME,
    // GDOT and HDX out to 1.7k distinct claimants. Untagged it reads as an
    // anonymous six-figure whale rather than as the pot behind every reward claim.
    tagId: 'incentive-pot', name: 'Incentive Pot', color: '#6aa5f8',
    note: 'Money-market incentives reward pot — the vault the rewards controller pays claimed lending incentives from',
    icon: '🎁',
    addresses: [INCENTIVES_REWARD_POT],
  },
  {
    // Primary issuance of BIL (Brazilian Invoice Loans, Decentral × DUX Group
    // invoice receivables; services/bil.ts): the BIL deposit zap — the contract the
    // Hydration app deposits through, which takes the buyer's HOLLAR, deposits it into
    // the BIL vault and supplies the minted uBIL into the isolated BIL money market on
    // the buyer's behalf, so the buyer receives BIL. It keeps no balance of its own.
    // Color is the BIL market's bandeira green (see .mm-market-bil in explorer-ui).
    tagId: 'bil-issuer', name: 'BIL Issuer', color: '#009739',
    note: 'Brazilian Invoice Loans issuance: the BIL deposit zap the Hydration app deposits through — HOLLAR into the BIL vault, the minted uBIL supplied to the isolated BIL money market on the depositor’s behalf, which hands them BIL',
    icon: BIL_ICON,
    addresses: [
      // The BIL deposit zap (BILDepositZap). Not 0x15304c8f…a578df0: that is the
      // BIL/HOLLAR stableswap pool's own account (10055) as the EVM sees it (the first
      // 20 bytes of the pool account), so it is the pool's (stableswap-pools).
      '0x646fd203bbcf19b35d79f58413bb07450fdbb1db',
    ],
  },
  {
    // The BIL vault (BILVault: the uBIL token, ERC-4626 + ERC-7540). It takes the
    // deposited HOLLAR, mints uBIL at NAV, invests the HOLLAR in fixed-rate Decentral
    // positions and runs the redemption queue. Hydration's side of the strategy, so the
    // BIL market's bandeira green.
    tagId: 'bil-vault', name: 'BIL Vault', color: '#009739',
    note: 'Brazilian Invoice Loans vault (BILVault, the uBIL token): mints uBIL at NAV for deposited HOLLAR, invests it in fixed-rate Decentral positions, holds queued redemptions in escrow and pays them out as the positions mature',
    icon: BIL_ICON,
    addresses: ['0x6a21891db0940491603f3cca0a9f4dba4c6e810c'],
  },
  {
    // The Decentral lending pool the vault's positions are in. It also took the
    // Treasury's 200k HOLLAR pilot before BIL launched. Decentral's side, so a darker green.
    tagId: 'decentral-pool', name: 'Decentral Pool', color: '#00703a',
    note: 'Decentral lending pool (× DUX Group): holds the fixed-rate positions the BIL vault invests in and lends their HOLLAR to the Decentral borrower to finance Brazilian invoice receivables. The Treasury lent it 200,000 HOLLAR on 2026-03-26 and was repaid 207,337.97 HOLLAR on 2026-06-10.',
    icon: BIL_ICON,
    addresses: ['0x207a626c07b73e76134177d1f44b0f32e94adb5a'],
  },
  {
    // The pool's position NFT (PoolToken): one token per position, held by the investor.
    tagId: 'decentral-position-nft', name: 'Decentral Position NFT', color: '#00703a',
    note: 'Decentral position NFT (PoolToken): one token per fixed-rate position in the Decentral lending pool, held by the investor (the BIL vault for every BIL position)',
    icon: BIL_ICON,
    addresses: ['0xc91808c129c9766b13d22c9f0cd53db459c0bc48'],
  },
  {
    // The Decentral operator wallet that borrows the pool's HOLLAR, converts it to USDT
    // and withdraws it to AssetHub to finance the receivables, repaying the pool as they
    // are paid. Untagged, it reads as an anonymous whale dumping half a million HOLLAR.
    tagId: 'bil-originator', name: 'Decentral Borrower', color: '#00703a',
    note: 'Decentral operator wallet (× DUX Group), the Decentral lending pool’s borrower: draws the pool’s HOLLAR to finance Brazilian invoice receivables (converting it to USDT and withdrawing it to AssetHub) and repays the pool as the invoices are paid',
    icon: BIL_ICON,
    addresses: ['0x2333aa052610012c27e4fc176bc27095651dcbc6'],
  },
  {
    // Juicer (galacticcouncil/money-market `juicer-vault`): the leveraged PRIME-loop
    // strategy app.hydration.net offers under Strategies. Its contracts hold the
    // deposited GETH and tBTC on Main, the PRIME loop and the jETH and jBTC shares in
    // escrow; untagged they read as anonymous contracts holding six figures. The members
    // are every deployed vault and the shared contracts (services/juicer.ts
    // JUICER_CONTRACTS, one list).
    tagId: 'juicer', name: 'Juicer', color: '#9bbf2f',
    note: 'Juicer strategy contracts: the jETH and jBTC CollateralVaults (deposits supplied to the money market as Main), each vault\'s Main debt ledger and yield accounting, the shared SubLoop PRIME loop, the Harvester, the fee and discount controllers and the execution controller',
    icon: '🧃',
    addresses: [...JUICER_CONTRACTS],
  },
  {
    // The launch proposal's keepers: they rebalance the vaults, run the loop's ICE
    // entries and exits, harvest, start unwinds and deliver claims — every Juicer act a
    // user does not sign is one of theirs.
    tagId: 'juicer-keeper', name: 'Juicer Keeper', color: '#9bbf2f',
    note: 'Juicer keepers named by the launch proposal: they rebalance, harvest, run the PRIME loop’s intents, start unwinds and deliver withdrawal claims',
    icon: '🧃',
    addresses: [...JUICER_KEEPERS],
  },
]

// Sync the code-defined tag set into the database: on a fresh database this
// creates every tag; on an existing one it inserts any tag or membership added
// to DEFAULT_TAGS since the last start. Idempotent — existing memberships are
// never rewritten. Called at startup after loadTags(); the only writer of
// price_data.account_tags.
// system-account derivations
// "modl" pallet account: 0x6d6f646c + the 8-byte PalletId + zero padding —
// the ids are compile-time constants in hydration-node (PalletId(*b"…")).
export function modlAccountId(palletId: string, sub = ''): string {
  const body = Buffer.from('modl' + palletId, 'latin1').toString('hex') + sub
  return ('0x' + body.padEnd(64, '0')).toLowerCase()
}
// Stableswap pool account: blake2-256("sts" + poolId LE u32) — the runtime's
// StableswapAccountIdConstructor (runtime/hydradx/src/assets.rs). Verified
// against on-chain balances for all 16 live pools.
export function stableswapPoolAccount(poolId: number): string {
  const buf = new Uint8Array(7)
  buf.set(Buffer.from('sts', 'latin1'), 0)
  new DataView(buf.buffer).setUint32(3, poolId, true)
  return u8aToHex(blake2AsU8a(buf, 256))
}

// Tags whose members are protocol PLUMBING (pools, pots, farm sub-accounts) —
// excluded from "economic actor" surfaces like the HDX top movers, unlike the
// Treasury/HSM/fee tags which represent deliberate actors.
export const SYSTEM_TAG_IDS = new Set(['money-market', 'omnipool', 'staking-pot', 'fee-processor', 'gigahdx-pots', 'pallet-pots', 'ice-pot', 'incentive-pot', 'liquidity-mining', 'xyk-pools', 'stableswap-pools', 'lbp-pools', 'sovereigns', 'moonbeam-wormhole', 'snowbridge'])

// Tagged module (modl) accounts that count as economic actors — the top-movers
// exception list: module plumbing stays hidden, the Treasury's DCA program shows.
export function economicModuleAccounts(tags: Tag[]): string[] {
  return tags.filter(t => !SYSTEM_TAG_IDS.has(t.tagId))
    .flatMap(t => t.members)
    .filter(m => m.startsWith('0x6d6f646c'))
}

// The money-market protocol accounts (aToken/vDebt/pool contracts) grouped
// under one label. Unlike DEFAULT_TAGS this set is DERIVED: members come from
// the indexed reserve map, so a newly listed reserve joins on the next sync —
// no code change needed.
export const MM_TAG = { tagId: 'money-market', name: 'Lend & Borrow', color: '#6aa5f8', note: 'Money-market reserve contracts (aTokens, debt tokens, pools) — inflows are lends/repayments, outflows are withdrawals/borrows', icon: '🏦' }

// Every distinct money-market contract H160 from the reserve map, in the
// truncated-account form its on-chain activity is indexed under.
export function mmContractAccountIds(reserves: { atoken: string; vdebt: string; pool_proxy: string }[]): Set<string> {
  const ids = new Set<string>()
  for (const r of reserves) {
    for (const h160 of [r.atoken, r.vdebt, r.pool_proxy]) {
      if (/^0x[0-9a-fA-F]{40}$/.test(h160)) ids.add('0x45544800' + h160.slice(2).toLowerCase() + '0000000000000000')
    }
  }
  return ids
}

// Membership rows for the MM tag: every distinct contract H160 from the reserve map.
export function mmTagMemberRows(reserves: { atoken: string; vdebt: string; pool_proxy: string }[], existing: Set<string>): Record<string, unknown>[] {
  return [...mmContractAccountIds(reserves)].filter(id => !existing.has(id)).map(account_id => ({
    label_id: MM_TAG.tagId, label_name: MM_TAG.name, color: MM_TAG.color, note: MM_TAG.note, icon: MM_TAG.icon, account_id, deleted: 0,
  }))
}

export async function syncMoneyMarketTag(): Promise<void> {
  const res = await client.query({
    // FINAL: atoken_reserve_map is ReplacingMergeTree(updated_at) keyed
    // (asset_address, atoken). Without it a corrected vdebt/pool_proxy under a
    // fixed key leaves the superseded row visible until merge, and the tag would
    // take on a stale contract as a member — permanently, since mmTagMemberRows
    // only ever adds.
    query: `SELECT DISTINCT atoken, vdebt, pool_proxy FROM price_data.atoken_reserve_map FINAL`,
    format: 'JSONEachRow',
  })
  const reserves = await res.json<{ atoken: string; vdebt: string; pool_proxy: string }>()
  const existing = new Set(byTag.get(MM_TAG.tagId)?.members ?? [])
  const rows = mmTagMemberRows(reserves, existing)
  if (!rows.length) return
  await client.insert({ table: 'price_data.account_tags', values: rows, format: 'JSONEachRow' })
  await loadTags()
  console.log(`[tags] synced ${rows.length} money-market reserve account(s) into "${MM_TAG.name}"`)
}

// Structural system-account families, derived from indexed data so they are
// recreated automatically after a from-scratch reindex and pick up new members
// (pools, farms, HRMP channels) on every sync:
//  - XYK pool accounts come with their XYK.PoolCreated event,
//  - Stableswap pool accounts are computed from Stableswap.PoolCreated ids,
//  - liquidity-mining pots and sibling-parachain sovereigns are recognizable
//    by their account-id structure alone (prefix scan over known balances).
const LM_PREFIXES = ['OmniWhLM', 'Omni//LM', 'XYK///LM', 'xykLMpID'].map(id => ('0x' + Buffer.from('modl' + id, 'latin1').toString('hex')).toLowerCase())
// A sovereign account is 20 meaningful bytes + zero padding under one of two
// markers: 'sibl' for a sibling parachain, 'para' for a (relay-registered) para
// id. Matching only 'sibl' left the 'para' form untagged.
export const SOVEREIGN_PREFIXES = ['sibl', 'para'].map(id => ('0x' + Buffer.from(id, 'latin1').toString('hex')).toLowerCase())
interface PoolCreatedRow extends RareEventRow { acc: string; assets?: number[] }
const lbpPoolLedger = new RareEventLedger<PoolCreatedRow>({
  eventNames: ['LBP.PoolCreated'],
  columnsSql: `block_height, event_index, JSONExtractString(args_json, 'pool') AS acc,
    JSONExtract(args_json, 'data', 'assets', 'Array(UInt32)') AS assets`,
  head: async () => {
    const res = await client.query({ query: `SELECT max(block_height) AS h FROM price_data.raw_blocks`, format: 'JSONEachRow' })
    return Number((await res.json<{ h: number }>())[0]?.h ?? 0)
  },
  client: () => client,
})

// Every LBP pool the chain has created: its account and the pair it trades, read off
// the same ledger the lbp-pools tag is built from.
export async function lbpPools(): Promise<{ account: string; assets: [number, number] }[]> {
  const out: { account: string; assets: [number, number] }[] = []
  for (const row of await lbpPoolLedger.rows()) {
    const account = row.acc.toLowerCase()
    if (/^0x[0-9a-f]{64}$/.test(account) && row.assets?.length === 2) out.push({ account, assets: [Number(row.assets[0]), Number(row.assets[1])] })
  }
  return out
}

const STRUCTURAL_TAGS = [
  { tagId: 'xyk-pools', name: 'XYK Pool', color: '#86c4f5', note: 'XYK AMM pair account — holds the pool reserves', icon: '💧' },
  { tagId: 'stableswap-pools', name: 'Stableswap Pool', color: '#57a5ec', note: 'Stableswap pool account — holds the pool reserves', icon: '💧' },
  { tagId: 'lbp-pools', name: 'LBP Pool', color: '#4a8fd6', note: 'Liquidity bootstrapping pool account — holds the reserves of a time-boxed token launch', icon: '💧' },
  { tagId: 'liquidity-mining', name: 'Liquidity Mining', color: 'var(--accent)', note: 'Liquidity-mining pallet pots (global/yield farm sub-accounts)', icon: '🚜' },
  { tagId: 'sovereigns', name: 'Parachain Sovereign', color: '#e6007a', note: 'Parachain sovereign account (sibl/para + para id) — holds assets on behalf of that chain', icon: '🛰️' },
] as const

export async function syncStructuralTags(): Promise<void> {
  // XYK and stableswap pools are read from their MV-fed registries, not from
  // raw_events: the registries are 730 and 17 rows, against a 302M-row
  // raw_events scan the event-name index barely prunes. Verified equal
  // (730/730 accounts, 17/17 pool ids).
  const [xykRes, stableRes, lbpRows, prefixRes] = await Promise.all([
    client.query({
      query: `SELECT DISTINCT pool_account AS acc FROM price_data.xyk_pool_registry FINAL`,
      format: 'JSONEachRow',
    }),
    client.query({
      query: `SELECT DISTINCT pool_id FROM price_data.stableswap_pool_params FINAL WHERE event_name = 'Stableswap.PoolCreated'`,
      format: 'JSONEachRow',
    }),
    // LBP pools name their account on the creation event exactly as XYK does,
    // and have no registry of their own — two rows in all of history, so the
    // ledger reads them once and afterwards only the tail.
    lbpPoolLedger.rows(),
    client.query({
      query: `SELECT DISTINCT account_id FROM price_data.account_asset_latest_balances
              WHERE ${SOVEREIGN_PREFIXES.map(p => `startsWith(account_id, '${p}')`).join(' OR ')}
                 OR startsWith(account_id, '0x6d6f646c')`,
      format: 'JSONEachRow',
    }),
  ])
  const poolAccounts = (rows: { acc: string }[]): string[] =>
    rows.map(r => r.acc.toLowerCase()).filter(a => /^0x[0-9a-f]{64}$/.test(a))
  const xyk = poolAccounts(await xykRes.json<{ acc: string }>())
  const lbp = poolAccounts(lbpRows)
  const stable = (await stableRes.json<{ pool_id: number }>()).filter(r => r.pool_id > 0).map(r => stableswapPoolAccount(r.pool_id))
  const prefixAccounts = (await prefixRes.json<{ account_id: string }>()).map(r => r.account_id.toLowerCase())
  const membersByTag: Record<string, string[]> = {
    'xyk-pools': xyk,
    'stableswap-pools': stable,
    'lbp-pools': lbp,
    'liquidity-mining': prefixAccounts.filter(a => LM_PREFIXES.some(p => a.startsWith(p))),
    'sovereigns': prefixAccounts.filter(a => SOVEREIGN_PREFIXES.some(p => a.startsWith(p))),
  }
  const rows: Record<string, unknown>[] = []
  for (const def of STRUCTURAL_TAGS) {
    const existing = new Set(byTag.get(def.tagId)?.members ?? [])
    for (const account_id of new Set(membersByTag[def.tagId])) {
      if (existing.has(account_id) || byAccount.has(account_id)) continue // never steal an account from another tag
      rows.push({ label_id: def.tagId, label_name: def.name, color: def.color, note: def.note, icon: def.icon, account_id, deleted: 0 })
    }
  }
  if (!rows.length) return
  await client.insert({ table: 'price_data.account_tags', values: rows, format: 'JSONEachRow' })
  await loadTags()
  console.log(`[tags] synced ${rows.length} structural system account(s) (pools, LM pots, sovereigns)`)
}

let structuralTagRefreshTimer: ReturnType<typeof setInterval> | null = null
export function startStructuralTagRefresh(): void {
  if (structuralTagRefreshTimer) return
  structuralTagRefreshTimer = setInterval(() => { void asJob('structural-tags', () => syncStructuralTags()).catch(() => {}) }, 60 * 60_000)
  structuralTagRefreshTimer.unref()
}

let mmTagRefreshTimer: ReturnType<typeof setInterval> | null = null
export function startMoneyMarketTagRefresh(): void {
  if (mmTagRefreshTimer) return
  // New reserves are rare; an hourly re-sync picks them up well before anyone
  // notices an unlabeled contract.
  mmTagRefreshTimer = setInterval(() => { void asJob('money-market-tag', () => syncMoneyMarketTag()).catch(() => {}) }, 60 * 60_000)
  mmTagRefreshTimer.unref()
}

export async function seedDefaultTags(): Promise<void> {
  const rows: Record<string, unknown>[] = []
  for (const def of DEFAULT_TAGS) {
    const existing = byTag.get(def.tagId)
    for (const address of def.addresses) {
      const n = normalizeAddress(address)
      if (!n?.accountId) {
        console.warn(`[tags] seed: could not resolve address ${address} for tag ${def.tagId}`)
        continue
      }
      if (existing?.members.includes(n.accountId)) continue
      // One account, one tag. Two definitions naming the same pot made its label
      // depend on insertion order — byAccount kept the last label_id, the grouped
      // SQL aggregates kept any() — and let a system pot escape the suppression the
      // other tag exists to apply. syncStructuralTags guards the same way.
      const claimed = tagForAccount(n.accountId)
      if (claimed && claimed.tagId !== def.tagId) {
        console.warn(`[tags] seed: ${n.accountId} is already tagged ${claimed.tagId}; skipping ${def.tagId}`)
        continue
      }
      rows.push({ label_id: def.tagId, label_name: def.name, color: def.color, note: def.note, icon: def.icon, account_id: n.accountId, deleted: 0 })
    }
  }
  if (!rows.length) return
  await client.insert({ table: 'price_data.account_tags', values: rows, format: 'JSONEachRow' })
  await loadTags()
  console.log(`[tags] synced ${rows.length} tag membership(s) from DEFAULT_TAGS`)
}

// A tag's presentation — name, color, note, icon — is canonical in code
// (DEFAULT_TAGS / STRUCTURAL_TAGS / MM_TAG); there is no edit API. But membership
// rows are only ever INSERTED (seed and the structural/MM syncs skip accounts that
// already exist), so editing any of those in code would otherwise never reach an
// already-seeded database: loadTags() reads them from the table, and the
// Accounts/Holders aggregates read color and name straight from SQL. Renaming a
// tag in code and seeing the old name survive is the failure this prevents.
// Reconcile the stored row to the code definition with an in-place mutation.
// Idempotent — a tag already matching is skipped, so it costs nothing on
// subsequent starts.
// Membership rows are only ever INSERTED, so removing a tag from code leaves its
// rows behind and loadTags keeps serving them — a retired tag would go on labelling
// its account (and, when two tags named one pot, keep winning by label_id order).
// Tombstone the rows of any label_id no code definition claims. Idempotent: the
// deleted = 0 guard makes it a no-op once the table matches.
export async function retireUnknownTagMemberships(): Promise<void> {
  const known = new Set<string>([...DEFAULT_TAGS, ...STRUCTURAL_TAGS].map(d => d.tagId))
  known.add(MM_TAG.tagId)
  const stale = [...byTag.keys()].filter(tagId => !known.has(tagId))
  if (!stale.length) return
  await client.command({
    query: `ALTER TABLE price_data.account_tags UPDATE deleted = 1 WHERE label_id IN {tagIds:Array(String)} AND deleted = 0`,
    query_params: { tagIds: stale },
    clickhouse_settings: { mutations_sync: '1' },
  })
  await loadTags()
  console.log(`[tags] retired ${stale.length} tag(s) no longer defined in code: ${stale.join(', ')}`)
}

// A DEFAULT_TAGS membership is code: a member a definition no longer lists (an address
// found to be mislabelled) would otherwise stay stored and keep labelling its account,
// since seeding only inserts. Tombstone, per code-defined tag, every stored member its
// definition does not name. Only DEFAULT_TAGS: their rows have no other writer
// (STRUCTURAL_TAGS and MM_TAG are synced from chain registries). Idempotent: a no-op
// once the table matches the code.
export async function retireDroppedDefaultMembers(): Promise<void> {
  const drop: Array<{ tagId: string; accountIds: string[] }> = []
  for (const def of DEFAULT_TAGS) {
    const wanted = new Set(def.addresses.map(a => normalizeAddress(a)?.accountId).filter((id): id is string => !!id))
    const stale = (byTag.get(def.tagId)?.members ?? []).filter(id => !wanted.has(id))
    if (stale.length) drop.push({ tagId: def.tagId, accountIds: stale })
  }
  if (!drop.length) return
  for (const d of drop) {
    await client.command({
      query: `ALTER TABLE price_data.account_tags UPDATE deleted = 1 WHERE label_id = {tagId:String} AND account_id IN {ids:Array(String)} AND deleted = 0`,
      query_params: { tagId: d.tagId, ids: d.accountIds },
      clickhouse_settings: { mutations_sync: '1' },
    })
  }
  await loadTags()
  console.log(`[tags] retired ${drop.reduce((n, d) => n + d.accountIds.length, 0)} membership(s) no longer in DEFAULT_TAGS: ${drop.map(d => `${d.tagId}(${d.accountIds.length})`).join(', ')}`)
}

export async function reconcileTagPresentation(): Promise<void> {
  type Presentation = { name: string; color: string; note: string; icon: string }
  const want = new Map<string, Presentation>()
  for (const d of [...DEFAULT_TAGS, ...STRUCTURAL_TAGS]) want.set(d.tagId, { name: d.name, color: d.color, note: d.note, icon: d.icon })
  want.set(MM_TAG.tagId, { name: MM_TAG.name, color: MM_TAG.color, note: MM_TAG.note, icon: MM_TAG.icon })
  let changed = 0
  for (const [tagId, p] of want) {
    const tag = byTag.get(tagId)
    if (!tag) continue
    // loadTags() resolves an empty icon to the first member's avatar, so the
    // in-memory icon is a derived value, not the stored one — comparing against
    // it would rewrite every derived-icon tag on every start. A tag that defines
    // no icon has nothing to reconcile.
    const iconDiffers = p.icon !== '' && tag.icon !== p.icon
    if (tag.name === p.name && tag.color === p.color && tag.note === p.note && !iconDiffers) continue
    await client.command({
      query: `ALTER TABLE price_data.account_tags
              UPDATE label_name = {name:String}, color = {color:String}, note = {note:String}${p.icon !== '' ? ', icon = {icon:String}' : ''}
              WHERE label_id = {tagId:String}`,
      query_params: { name: p.name, color: p.color, note: p.note, icon: p.icon, tagId },
      clickhouse_settings: { mutations_sync: '1' },
    })
    changed++
  }
  if (changed) {
    await loadTags()
    console.log(`[tags] reconciled presentation for ${changed} tag(s) from code definitions`)
  }
}
