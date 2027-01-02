// The EVM chains reachable through the bridges, by their own chain id. A leaf without
// imports: the explorer names and links them, and the public API states their ids.
//
// Naming these matters as much as linking them: an `ethereum:8453` journey read as plain
// "Ethereum" sends a reader to etherscan for a transaction that only exists on Base.
export const EVM_CHAIN_META: Record<string, { name: string; explorer: string }> = {
  1: { name: 'Ethereum', explorer: 'https://etherscan.io' },
  8453: { name: 'Base', explorer: 'https://basescan.org' },
  42161: { name: 'Arbitrum', explorer: 'https://arbiscan.io' },
  10: { name: 'Optimism', explorer: 'https://optimistic.etherscan.io' },
  56: { name: 'BNB Chain', explorer: 'https://bscscan.com' },
  137: { name: 'Polygon', explorer: 'https://polygonscan.com' },
  // Robinhood, an Arbitrum Orbit L2 settling on Ethereum: the chain's own Blockscout
  // (/tx/ and /address/). Checked by rendering a real contract (the bridged WETH) —
  // a 200 alone proves nothing on a single-page app.
  4663: { name: 'Robinhood', explorer: 'https://robinhoodchain.blockscout.com' },
  // HyperEVM, Hyperliquid's own EVM chain (Wormhole 47; HYPE crosses it by NTT).
  999: { name: 'HyperEVM', explorer: 'https://hyperevmscan.io' },
}
