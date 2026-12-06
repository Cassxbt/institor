// Scout's product: does Hedera's main HBAR/USDC pool agree with the Chainlink HBAR/USD feed, and is the
// feed fresh? Both are read on-chain through Hedera's JSON-RPC relay, every read pinned to one block, so
// the reading can be repeated against that block. A divergence is a disagreement, not proof either is wrong.
import { createPublicClient, http, parseAbi } from 'viem'

export const HEDERA_RPC = process.env.HEDERA_RPC ?? 'https://mainnet.hashio.io/api'
export const POOL = { id: '0.0.3964804', address: '0x00000000000000000000000000000000003c7f84', pair: 'USDC/HBAR', feeBps: 15, decimals0: 6, decimals1: 8 }
export const ORACLE = { name: 'Chainlink HBAR / USD', proxy: '0xAF685FB45C12b92b5054ccb9313e135525F9b5d5', heartbeat: 86_400 }
export const DIVERGENCE_BPS = 100
const STALE_MARGIN = 3600

const poolAbi = parseAbi(['function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)'])
const feedAbi = parseAbi([
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
  'function decimals() view returns (uint8)',
])

// token0 is USDC, token1 is HBAR: sqrtPriceX96^2 / 2^192 is HBAR units per USDC unit.
export function poolPriceUsd(sqrtPriceX96, decimals0, decimals1) {
  const ratio = Number(sqrtPriceX96) / 2 ** 96
  return 1 / (ratio * ratio * 10 ** (decimals0 - decimals1))
}

export function assess({ poolUsd, oracle, now }) {
  if (!(Number.isFinite(poolUsd) && poolUsd > 0)) return { verdict: 'pool invalid' }
  if (!(Number.isFinite(oracle.answer) && oracle.answer > 0) || !oracle.updatedAt || oracle.updatedAt > now) return { verdict: 'oracle invalid' }
  const ageSeconds = now - oracle.updatedAt
  const divergenceBps = ((poolUsd - oracle.answer) / oracle.answer) * 10_000
  const verdict = ageSeconds > oracle.heartbeat + STALE_MARGIN ? 'oracle stale' : Math.abs(divergenceBps) > DIVERGENCE_BPS ? 'diverged' : 'agree'
  return { verdict, divergenceBps, ageSeconds }
}

export async function read(client = createPublicClient({ transport: http(HEDERA_RPC) })) {
  const block = await client.getBlockNumber()
  const [[sqrtPriceX96, tick], [roundId, answer, , updatedAt], decimals] = await Promise.all([
    client.readContract({ address: POOL.address, abi: poolAbi, functionName: 'slot0', blockNumber: block }),
    client.readContract({ address: ORACLE.proxy, abi: feedAbi, functionName: 'latestRoundData', blockNumber: block }),
    client.readContract({ address: ORACLE.proxy, abi: feedAbi, functionName: 'decimals', blockNumber: block }),
  ])
  const poolUsd = poolPriceUsd(sqrtPriceX96, POOL.decimals0, POOL.decimals1)
  const oracle = { answer: Number(answer) / 10 ** decimals, updatedAt: Number(updatedAt), heartbeat: ORACLE.heartbeat }
  const now = Math.floor(Date.now() / 1000)
  return {
    at: new Date(now * 1000).toISOString(),
    block: block.toString(),
    pool: { ...POOL, sqrtPriceX96: sqrtPriceX96.toString(), tick, hbarUsd: poolUsd },
    oracle: { ...ORACLE, roundId: roundId.toString(), hbarUsd: oracle.answer, updatedAt: oracle.updatedAt },
    thresholdBps: DIVERGENCE_BPS,
    ...assess({ poolUsd, oracle, now }),
  }
}
