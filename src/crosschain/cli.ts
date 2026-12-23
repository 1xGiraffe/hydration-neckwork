import { config } from '../config.js'
import { createClickHouseClient } from '../db/client.js'
import { hasFlag, integerOption, stringOption } from '../util/cliArgs.js'
import { optionalStringFromEnvironment } from '../util/env.js'
import { runBackfill, type BackfillName } from './backfill.js'
import { parseRpcUrls } from './config.js'
import { watch } from './watch.js'

// The crosschain-watch service.
//
//   (no option)            follow every configured chain until stopped
//   --backfill=wormhole    Wormholescan's whole history of NTT transfers to and from Hydration
//   --backfill=snowbridge  the Ethereum gateway's logs, --from-block / --to-block
//   --backfill=receipts    what the EVM chains' own Wormhole contracts say arrived there,
//                          --chain=ethereum:1, --from-block / --to-block
//   --backfill=relay       the senders of the Wormhole Relay's deliveries through Moonbeam
//   --backfill=xcm         the origin of each arrival still without a sender,
//                          --since=YYYY-MM-DD, --until=YYYY-MM-DD, --chain=polkadot:1000,
//                          --pace-ms=600 (the least time between requests to one chain)
//   --backfill=senders     the person behind each transfer recorded under a helper contract or
//                          a bridge's relayer, --chain=ethereum:1
//   --dry-run              with --backfill: read and count, write nothing
//
// Every mode writes the same replay-safe facts, so any of them can be repeated or run
// beside the service.

const log = (message: string): void => console.log(`[crosschain] ${message}`)
const urls = parseRpcUrls(process.env.CROSSCHAIN_RPC_URLS, log)
const wormholescanUrl = optionalStringFromEnvironment('WORMHOLE_SCAN_URL') ?? ''
const client = createClickHouseClient()

const stop = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort())

try {
  const backfill = stringOption('backfill')
  if (backfill) {
    if (!['wormhole', 'snowbridge', 'receipts', 'relay', 'xcm', 'senders'].includes(backfill)) throw new Error(`unknown --backfill=${backfill}`)
    await runBackfill(backfill as BackfillName, {
      client, urls, hydrationUrl: config.RPC_URL, wormholescanUrl, log, signal: stop.signal, dryRun: hasFlag('dry-run'),
      fromBlock: integerOption('from-block', 0), toBlock: integerOption('to-block', 0),
      since: stringOption('since') ?? '', until: stringOption('until') ?? '', chain: stringOption('chain') ?? '',
      paceMs: integerOption('pace-ms', 0),
    })
  } else if (!urls.size && !wormholescanUrl) {
    log('no chain endpoint and no Wormholescan configured (CROSSCHAIN_RPC_URLS, WORMHOLE_SCAN_URL): nothing to watch')
    // Idle rather than exit: under a restart policy an exit would only loop.
    await new Promise<void>(resolve => {
      const idle = setInterval(() => {}, 3_600_000)
      stop.signal.addEventListener('abort', () => { clearInterval(idle); resolve() }, { once: true })
    })
  } else {
    await watch({ client, urls, hydrationUrl: config.RPC_URL, wormholescanUrl, log, signal: stop.signal })
  }
} finally {
  await client.close()
}
