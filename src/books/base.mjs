// Base side of an agent's books: USDC Transfer logs into and out of its Base wallet, read from any
// public Base node. Rows use the same shape and kinds as the Hedera side.
import { createPublicClient, http, parseAbiItem } from 'viem'
import { base } from 'viem/chains'
import { usdc } from '../config.mjs'
import { mapLimit } from '../util.mjs'

export const BASE_RPC = process.env.BASE_RPC ?? 'https://base-rpc.publicnode.com'
const WINDOW = 49_999n
const WINDOW_CONCURRENCY = 4
const transfer = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)')

export async function usdcTransfers(address, fromBlock, client = createPublicClient({ chain: base, transport: http(BASE_RPC, { timeout: 8000, retryCount: 2 }) })) {
  const head = await client.getBlockNumber()
  const windows = []
  for (let start = BigInt(fromBlock); start <= head; start += WINDOW + 1n) {
    windows.push([start, start + WINDOW > head ? head : start + WINDOW])
  }
  const chunks = await mapLimit(windows, WINDOW_CONCURRENCY, async ([start, end]) => {
    const [incoming, outgoing] = await Promise.all([
      client.getLogs({ address: usdc.base, event: transfer, args: { to: address }, fromBlock: start, toBlock: end }),
      client.getLogs({ address: usdc.base, event: transfer, args: { from: address }, fromBlock: start, toBlock: end }),
    ])
    return [...incoming, ...outgoing]
  })
  const logs = chunks.flat()
  const uniqueBlocks = [...new Set(logs.map(l => l.blockNumber))]
  const timestamps = new Map(await mapLimit(uniqueBlocks, 8, async blockNumber => [blockNumber, (await client.getBlock({ blockNumber })).timestamp]))
  const seen = new Set()
  const out = []
  const ordered = logs.sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : a.logIndex - b.logIndex))
  for (const l of ordered) {
    const key = `${l.transactionHash}:${l.logIndex}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ tx: l.transactionHash, logIndex: l.logIndex, block: l.blockNumber, time: String(timestamps.get(l.blockNumber)), from: l.args.from, to: l.args.to, value: l.args.value })
  }
  return out
}

const isBaseUsdc = asset => typeof asset === 'string' && (asset.toLowerCase() === 'usdc' || asset.toLowerCase() === usdc.base.toLowerCase())

// Pure: same rules as the Hedera side. A Base sale needs a ledger entry with chain eip155:8453 and its tx hash.
export function baseRows({ address, transfers, ledger, isRelated, malformed = [] }) {
  const me = address.toLowerCase()
  const sales = new Map()
  for (const e of ledger.filter(e => e.type === 'sale' && e.chain === 'eip155:8453')) {
    const hasFields = typeof e.tx === 'string' && e.tx && typeof e.payer === 'string' && e.payer && typeof e.asset === 'string' && e.asset && e.amount != null && String(e.amount) !== ''
    if (!hasFields) {
      malformed.push(e)
      continue
    }
    const key = e.tx.toLowerCase()
    if (sales.has(key)) {
      malformed.push(e)
      continue
    }
    sales.set(key, e)
  }
  const rows = []
  const costs = new Map(ledger.filter(e => e.type === 'cost' && e.chain === 'eip155:8453' && typeof e.tx === 'string').map(e => [e.tx.toLowerCase(), e]))
  for (const t of transfers) {
    if (t.value === 0n) continue
    const inbound = t.to.toLowerCase() === me
    if (inbound === (t.from.toLowerCase() === me)) continue
    const counterparty = (inbound ? t.from : t.to).toLowerCase()
    const amount = inbound ? t.value : -t.value
    const usd = Number(amount) / 1e6
    let kind
    if (isRelated(counterparty)) kind = 'intercompany'
    else if (!inbound) kind = 'cost'
    else {
      const sale = sales.get(t.tx.toLowerCase())
      kind = sale && sale.payer.toLowerCase() === counterparty && isBaseUsdc(sale.asset) && String(sale.amount) === String(t.value) ? 'revenue' : 'unmatched'
      if (kind === 'revenue') sales.delete(t.tx.toLowerCase())
    }
    const cost = kind === 'cost' ? costs.get(t.tx.toLowerCase()) : undefined
    const note = cost ? `${cost.what} from ${cost.vendor}, ledger #${cost.sequence}` : kind === 'cost' ? 'no matching cost entry' : undefined
    rows.push({ time: t.time, tx: t.tx, type: 'USDC_TRANSFER', chain: 'eip155:8453', kind, counterparty, asset: 'USDC (Base)', amount, usd, note })
  }
  Object.defineProperty(rows, 'malformed', { value: malformed })
  return rows
}
