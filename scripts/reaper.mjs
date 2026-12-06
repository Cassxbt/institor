// Recomputes every agent's books from public data, applies the solvency rule, posts a verdict to the
// parent's ledger, and shuts down any insolvent agent. Dry run by default; --execute (or --send) acts.
//
// Shutdown order (docs/SPEC.md): one atomic ENS multicall (revoke agent-status role, mark insolvent,
// clear endpoints), sweep Hedera HBAR + HTS tokens and Base USDC (when in scope) to the parent, then
// post the final statement with a deterministic op_id. Publication is at-least-once across stateless
// runners; consumers deduplicate logically via logicalParentLedger().
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { createPublicClient, createWalletClient, decodeAbiParameters, encodeFunctionData, http, keccak256, stringToHex } from 'viem'
import { sepolia } from 'viem/chains'
import { normalize } from 'viem/ens'
import { Hbar, TransferTransaction } from '@hashgraph/sdk'
import { SEPOLIA_RPC, account, activeTestAgents, fleet, fleetEvm } from '../src/config.mjs'
import { accounts, client as hederaClient, mirror } from '../src/hedera.mjs'
import { append, read } from '../src/ledger.mjs'
import { normalizeTxId } from '../src/books/books.mjs'
import { booksOf as defaultBooksOf } from '../src/books/fetch.mjs'
import { LOSS_LIMIT, evaluate, seedOf } from '../src/solvency.mjs'
import { resolverAbi, ROLE_SET_TEXT } from '../src/ens/abi.mjs'
import { dnsName } from '../src/ens/profile.mjs'
import { transferUsdc, usdcBalance } from '../src/base-transfer.mjs'

const parentLedger = { key: fleet.parent.key, label: 'parent' }
const ENDPOINT_KEYS = ['agent-endpoint[x402]', 'agent-endpoint[web]']
const HBAR_FEE_RESERVE = 1_000_000n
const HTS_SWEEP_FEE_RESERVE = 3_000_000n
const TEXT_CHANGED_TOPIC = '0x14cf4389d9a790cb32a054e033d7e3d3b78119dee4fea3c0983aac1db3f54015'
const STATUS_RESOURCE_HEX = keccak256(stringToHex('agent-status'))
// First Sepolia block that can hold institor.eth resolver activity (Scout deployed at 12274267).
const SEPOLIA_GENESIS_BLOCK = 12_274_000n
const ENS_LOG_CHUNK_BLOCKS = 10_000n
const MAX_LEDGER_BYTES = 1000
const CROSS_CHAIN_SKEW_NS = 15_000_000_000n
const UNIX_EPOCH_FLOOR_NS = 1_000_000_000_000_000_000n
const PERMANENT_TOKEN_ERRORS = /\b(ACCOUNT_FROZEN_FOR_TOKEN|ACCOUNT_KYC_NOT_GRANTED_FOR_TOKEN|TOKEN_WAS_DELETED|TOKEN_IS_PAUSED|ACCOUNT_DELETED)\b/i
const PRUNED_HISTORY_ERROR = /pruned|history unavailable|missing trie|block range|ancient/i
const HEDERA_STATUS_CODE = /\b([A-Z]{2,}(?:_[A-Z0-9]+){2,})\b/
const HEDERA_TX_PATTERN = /^\d+\.\d+\.\d+[@-]\d+[.-]\d+$/

const usd = x => (typeof x === 'number' ? x.toFixed(6) : 'n/a')
const shortReason = msg => String(msg).match(HEDERA_STATUS_CODE)?.[1] ?? String(msg).slice(0, 80)
const payloadBytes = entry => Buffer.byteLength(JSON.stringify({ v: 1, ...entry }))
const shortHash = text => createHash('sha256').update(text).digest('hex').slice(0, 16)

function safeNormalizeTxId(id) {
  const s = String(id ?? '').trim()
  if (!s) return ''
  return HEDERA_TX_PATTERN.test(s) ? normalizeTxId(s) : s.toLowerCase()
}

const tokenKey = t => `${t.token}:${safeNormalizeTxId(t.tx)}`
const normalizeTokenKeyStr = k => {
  const idx = String(k ?? '').indexOf(':')
  if (idx <= 0) return String(k ?? '').trim().toLowerCase()
  return `${k.slice(0, idx)}:${safeNormalizeTxId(k.slice(idx + 1))}`
}
const dedupeTokenSweeps = list => [...new Map(list.filter(t => t?.token && t?.tx).map(t => [tokenKey(t), t])).values()]
const dedupeTxIds = list => [...new Map(list.filter(Boolean).map(tx => [safeNormalizeTxId(tx), tx])).values()]
const dedupeRestricted = list => [...new Map(list.filter(t => t?.token).map(t => [t.token, t])).values()]

// Parses decimal-second timestamps ('1796523000.123456789', '30', or bigint Unix seconds) into exact BigInt nanoseconds.
function parseTime(t) {
  if (t == null || t === '') return null
  if (typeof t === 'bigint') return t >= 0n ? t * 1_000_000_000n : null
  const s = String(t).trim()
  const m = /^(\d+)(?:\.(\d{1,9})\d*)?$/.exec(s)
  if (!m) return null
  return BigInt(m[1]) * 1_000_000_000n + BigInt((m[2] ?? '').padEnd(9, '0'))
}

function formatNsSeconds(ns) {
  if (ns == null) return null
  const sec = ns / 1_000_000_000n
  const rem = ns % 1_000_000_000n
  return rem === 0n ? sec.toString() : `${sec}.${rem.toString().padStart(9, '0').replace(/0+$/, '')}`
}

const maxNs = (...vals) => vals.reduce((best, v) => (v != null && (best == null || v > best) ? v : best), null)
const withSkewFloor = ns => (ns == null ? null : ns >= UNIX_EPOCH_FLOOR_NS ? ns - CROSS_CHAIN_SKEW_NS : ns)

function shutdownOpId(agentName, ensTxs) {
  const canonical = [...new Set(ensTxs.map(safeNormalizeTxId))].sort().join(',')
  return `shutdown:${shortHash(`${agentName}:${canonical}`)}`
}

function sweepOpId(agentName, { partial = false, ens = [], hederaSweeps = [], tokenSweeps = [], baseSweeps = [], failedTokens = [], restrictedTokens = [] }) {
  const parts = [
    agentName,
    partial ? 'partial' : 'sweep',
    [...new Set(ens.map(safeNormalizeTxId))].sort().join(','),
    [...new Set(hederaSweeps.map(safeNormalizeTxId))].sort().join(','),
    [...new Set(tokenSweeps.map(t => `${tokenKey(t)}:${t.amount ?? ''}`))].sort().join(','),
    [...new Set(baseSweeps.map(safeNormalizeTxId))].sort().join(','),
    [...new Set(failedTokens.map(t => `${t.token}:${t.reason ?? ''}`))].sort().join(','),
    [...new Set(restrictedTokens.map(t => `${t.token}:${t.reason ?? ''}`))].sort().join(','),
  ]
  return `${partial ? 'partial' : 'sweep'}:${shortHash(parts.join('|'))}`
}

// Collapses duplicate physical HCS publications into canonical logical parent events (earliest consensus entry wins).
export function logicalParentLedger(entries) {
  const out = []
  const shutdownAgents = new Set()
  const seenSweepOps = new Set()
  const seenPartialOps = new Set()
  const covered = new Map()
  const bagOf = agent => {
    let bag = covered.get(agent)
    if (!bag) {
      bag = { hedera: new Set(), tokens: new Set(), base: new Set(), restricted: new Set() }
      covered.set(agent, bag)
    }
    return bag
  }
  const addReceipts = (bag, e) => {
    for (const tx of [e.hedera_sweep, ...(e.hedera_sweeps ?? [])]) if (tx) bag.hedera.add(safeNormalizeTxId(tx))
    for (const t of e.token_sweeps ?? []) if (t?.token && t?.tx) bag.tokens.add(tokenKey(t))
    for (const tx of [e.base_sweep, ...(e.base_sweeps ?? [])]) if (tx) bag.base.add(safeNormalizeTxId(tx))
    for (const t of e.restricted_tokens ?? []) if (t?.token) bag.restricted.add(t.token)
  }
  const isCoveredBy = (bag, e) => {
    const hTxs = [e.hedera_sweep, ...(e.hedera_sweeps ?? [])].filter(Boolean).map(safeNormalizeTxId)
    const tKeys = (e.token_sweeps ?? []).filter(t => t?.token && t?.tx).map(tokenKey)
    const bTxs = [e.base_sweep, ...(e.base_sweeps ?? [])].filter(Boolean).map(safeNormalizeTxId)
    const rToks = (e.restricted_tokens ?? []).filter(t => t?.token).map(t => t.token)
    const hasFailed = Boolean(e.failed_tokens?.length)
    const hasReceipts = hTxs.length + tKeys.length + bTxs.length + rToks.length > 0
    return (
      !hasFailed &&
      hasReceipts &&
      hTxs.every(x => bag.hedera.has(x)) &&
      tKeys.every(x => bag.tokens.has(x)) &&
      bTxs.every(x => bag.base.has(x)) &&
      rToks.every(x => bag.restricted.has(x))
    )
  }

  for (const e of entries ?? []) {
    if (e?.type === 'shutdown') {
      if (shutdownAgents.has(e.agent)) continue
      shutdownAgents.add(e.agent)
      addReceipts(bagOf(e.agent), e)
      out.push(e)
      continue
    }
    if (e?.type === 'sweep' && e.partial) {
      const bag = bagOf(e.agent)
      if (e.op_id) {
        const key = `${e.agent}:${e.op_id}`
        if (seenPartialOps.has(key)) continue
        seenPartialOps.add(key)
      }
      // Drop redundant trailing partial checkpoints written during a delayed-index retry after shutdown already landed.
      if (shutdownAgents.has(e.agent) && isCoveredBy(bag, e)) continue
      addReceipts(bag, e)
      out.push(e)
      continue
    }
    if (e?.type === 'sweep' && !e.partial) {
      if (e.op_id) {
        const key = `${e.agent}:${e.op_id}`
        if (seenSweepOps.has(key)) continue
        seenSweepOps.add(key)
      }
      const bag = bagOf(e.agent)
      if (isCoveredBy(bag, e)) continue
      addReceipts(bag, e)
      out.push(e)
      continue
    }
    out.push(e)
  }
  return out
}

// Scans backwards in fixed chunks from chain head down to fromBlock so older shutdowns are recovered on
// archival RPCs, earlier shutdown logs are not masked by later ones, and pruned-history / RPC errors
// propagate whenever no shutdown log has been found yet.
export async function findShutdownTxsInChunks(client, resolver, { fromBlock = SEPOLIA_GENESIS_BLOCK, chunkSize = ENS_LOG_CHUNK_BLOCKS } = {}) {
  if (typeof chunkSize !== 'bigint' || chunkSize <= 0n) throw new RangeError('chunkSize must be a positive bigint')
  const head = await client.getBlockNumber()
  if (fromBlock > head) return []
  const blockTimes = new Map()
  const blockTimeOf = async blockNumber => {
    if (blockNumber == null || !client.getBlock) return null
    if (!blockTimes.has(blockNumber)) {
      const blk = await client.getBlock({ blockNumber })
      blockTimes.set(blockNumber, blk?.timestamp != null ? String(blk.timestamp) : null)
    }
    return blockTimes.get(blockNumber)
  }

  const allMatches = []
  for (let toBlock = head; toBlock >= fromBlock; ) {
    const chunkFrom = toBlock >= fromBlock + chunkSize - 1n ? toBlock - (chunkSize - 1n) : fromBlock
    let logs
    try {
      logs = await client.getLogs({ address: resolver, fromBlock: chunkFrom, toBlock })
    } catch (e) {
      // On pruned public RPCs, if a newer chunk already found shutdown log(s), stop cleanly at the pruning boundary.
      if (allMatches.length && PRUNED_HISTORY_ERROR.test(e?.details || e?.shortMessage || e?.message || '')) break
      throw e
    }
    for (const l of logs) {
      if (l.topics?.[0] !== TEXT_CHANGED_TOPIC || l.topics?.[2] !== STATUS_RESOURCE_HEX) continue
      try {
        const [key, value] = decodeAbiParameters([{ type: 'string' }, { type: 'string' }], l.data)
        if (key === 'agent-status' && value === 'insolvent') allMatches.push(l)
      } catch {}
    }
    if (chunkFrom === fromBlock) break
    toBlock = chunkFrom - 1n
  }

  allMatches.sort((a, b) => {
    const ba = BigInt(a.blockNumber ?? 0)
    const bb = BigInt(b.blockNumber ?? 0)
    if (ba !== bb) return ba < bb ? -1 : 1
    return Number(a.logIndex ?? 0) - Number(b.logIndex ?? 0)
  })
  const seen = new Set()
  const out = []
  for (const l of allMatches) {
    const norm = safeNormalizeTxId(l.transactionHash)
    if (seen.has(norm)) continue
    seen.add(norm)
    const at = await blockTimeOf(l.blockNumber)
    out.push(at != null ? { tx: l.transactionHash, at } : { tx: l.transactionHash })
  }
  return out
}

function defaultEns() {
  const client = createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC, { timeout: 10_000, retryCount: 2 }) })
  return {
    getResolver: name => client.getEnsResolver({ name: normalize(name) }),
    readRoles: (resolver, resource, addr) => client.readContract({ address: resolver, abi: resolverAbi, functionName: 'roles', args: [resource, addr] }),
    readText: (name, key) => client.getEnsText({ name: normalize(name), key }),
    findShutdownTxs: (resolver, opts) => findShutdownTxsInChunks(client, resolver, opts),
    sendMulticall: async (resolver, calls) => {
      const parent = account(fleet.parent.key)
      const wallet = createWalletClient({ chain: sepolia, transport: http(SEPOLIA_RPC, { timeout: 10_000, retryCount: 2 }), account: parent })
      const hash = await wallet.writeContract({ address: resolver, abi: resolverAbi, functionName: 'multicall', args: [calls] })
      const receipt = await client.waitForTransactionReceipt({ hash })
      if (receipt.status !== 'success') throw new Error(`multicall reverted: ${hash}`)
      return hash
    },
  }
}

function parseEnsLookup(items) {
  const txs = []
  let earliestAt = null
  for (const item of items ?? []) {
    const tx = typeof item === 'string' ? item : item?.tx
    const at = typeof item === 'object' ? parseTime(item?.at) : null
    if (tx) txs.push(tx)
    if (at != null && (earliestAt == null || at < earliestAt)) earliestAt = at
  }
  return { txs: dedupeTxIds(txs), ensAt: earliestAt }
}

// Chronological timestamp string at which the agent entered its current insolvency (netting same-timestamp rows).
export function insolvencyBoundary(books, parentHedera, parentEvm) {
  const rows = books?.rows ?? []
  const seed = seedOf(rows, parentHedera, parentEvm)
  if (!seed) return null
  const lossLimitUsd = seed.usd * LOSS_LIMIT
  const ordered = rows
    .map((r, i) => ({ r, i, ns: parseTime(r.time) }))
    .filter(x => x.ns != null && (x.r.kind === 'revenue' || x.r.kind === 'cost'))
    .sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.i - b.i))

  let netUsd = 0
  let wasInsolvent = false
  let crossedTime = null
  for (let i = 0; i < ordered.length; ) {
    const tNs = ordered[i].ns
    const rawTime = String(ordered[i].r.time)
    while (i < ordered.length && ordered[i].ns === tNs) {
      netUsd += Number(ordered[i].r.usd ?? 0)
      i++
    }
    const nowInsolvent = netUsd < -lossLimitUsd
    if (nowInsolvent && !wasInsolvent) crossedTime = rawTime
    wasInsolvent = nowInsolvent
  }
  return wasInsolvent ? crossedTime : null
}

function bookHbarBalance(books) {
  return (books?.rows ?? [])
    .filter(r => r.chain === 'hedera:mainnet' && (r.asset ?? 'HBAR') === 'HBAR')
    .reduce((sum, r) => sum + BigInt(r.amount), 0n)
}

function bookTokenBalances(books) {
  const map = new Map()
  for (const r of books?.rows ?? []) {
    if (r.chain !== 'hedera:mainnet' || !r.asset || r.asset === 'HBAR') continue
    map.set(r.asset, (map.get(r.asset) ?? 0n) + BigInt(r.amount))
  }
  return map
}

function bookBaseBalance(books) {
  return (books?.rows ?? [])
    .filter(r => r.chain === 'eip155:8453')
    .reduce((sum, r) => sum + BigInt(r.amount), 0n)
}

function booksHasTx(books, chain, tx) {
  const target = safeNormalizeTxId(tx)
  return (books?.rows ?? []).some(r => r.chain === chain && safeNormalizeTxId(r.tx) === target)
}

function sortTxsByBookTime(txs, books, chain) {
  const timeByTx = new Map()
  for (const r of books?.rows ?? []) {
    if (r.chain !== chain || !r.tx) continue
    const t = parseTime(r.time)
    if (t != null) timeByTx.set(safeNormalizeTxId(r.tx), t)
  }
  return txs
    .map((tx, idx) => ({ tx, idx, t: timeByTx.get(safeNormalizeTxId(tx)) ?? null }))
    .sort((a, b) => {
      if (a.t != null && b.t != null) return a.t < b.t ? -1 : a.t > b.t ? 1 : a.idx - b.idx
      if (a.t != null) return -1
      if (b.t != null) return 1
      return a.idx - b.idx
    })
    .map(x => x.tx)
}

// Reconstructs outbound sweep receipts strictly at or after a verified operation boundary, honoring
// agent scope, parent recipient, chronological order, asset identity, and normalized exclusions.
export function reconcileSweepsFromBooks(
  books,
  parentHedera,
  parentEvm,
  { since, sinceNs, hasBase = true, excludeHedera = new Set(), excludeTokens = new Set(), excludeBase = new Set() } = {},
) {
  const empty = { hederaSweep: null, hederaSweeps: [], tokenSweeps: [], baseSweep: null, baseSweeps: [] }
  const cutoffNs = sinceNs !== undefined ? sinceNs : parseTime(since !== undefined ? since : insolvencyBoundary(books, parentHedera, parentEvm))
  if (cutoffNs == null) return empty

  const exclH = new Set([...excludeHedera].map(safeNormalizeTxId))
  const exclT = new Set([...excludeTokens].map(normalizeTokenKeyStr))
  const exclB = new Set([...excludeBase].map(safeNormalizeTxId))
  const hederaScope = new Set(books?.scope?.hedera ?? [])
  const baseScope = new Set((books?.scope?.base ?? []).map(a => a.toLowerCase()))

  const rows = (books?.rows ?? [])
    .map((r, i) => ({ r, i, ns: parseTime(r.time) }))
    .filter(x => x.ns != null && x.ns >= cutoffNs)
    .sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.i - b.i))
    .map(x => x.r)

  const hederaOut = hederaScope.size && parentHedera
    ? rows.filter(
        r =>
          r.chain === 'hedera:mainnet' &&
          r.kind === 'intercompany' &&
          r.counterparty === parentHedera &&
          BigInt(r.amount) < 0n &&
          (!r.account || hederaScope.has(r.account)),
      )
    : []
  const hederaSweeps = dedupeTxIds(
    hederaOut
      .filter(r => (r.asset ?? 'HBAR') === 'HBAR' && !exclH.has(safeNormalizeTxId(r.tx)))
      .map(r => r.tx),
  )
  const tokenSweeps = dedupeTokenSweeps(
    hederaOut
      .filter(r => r.asset && r.asset !== 'HBAR' && !exclT.has(`${r.asset}:${safeNormalizeTxId(r.tx)}`))
      .map(r => ({ token: r.asset, amount: (-BigInt(r.amount)).toString(), tx: r.tx })),
  )
  const baseSweeps = hasBase && parentEvm && baseScope.size
    ? dedupeTxIds(
        rows
          .filter(
            r =>
              r.chain === 'eip155:8453' &&
              r.kind === 'intercompany' &&
              r.counterparty?.toLowerCase() === parentEvm.toLowerCase() &&
              BigInt(r.amount) < 0n &&
              (!r.account || baseScope.has(r.account.toLowerCase())) &&
              !exclB.has(safeNormalizeTxId(r.tx)),
          )
          .map(r => r.tx),
      )
    : []

  return {
    hederaSweep: hederaSweeps.at(-1) ?? null,
    hederaSweeps,
    tokenSweeps,
    baseSweep: baseSweeps.at(-1) ?? null,
    baseSweeps,
  }
}

// Packs sweep arrays across one or more HCS entries, keeping every chunk (including chunk 0) within 1,000 bytes.
function buildSweepEntries({ agent, partial = false, ens = [], ensAt = null, hederaSweeps = [], tokenSweeps = [], baseSweeps = [], failedTokens = [], restrictedTokens = [] }) {
  const makeEntry = ({ includeMeta = false, ensList = [], tokens = [], failed = [], restricted = [], hList = [], bList = [] }) => {
    const base = {
      type: 'sweep',
      agent,
      ...(partial && { partial: true }),
      ...(ensList.length && { ens: ensList }),
      ...(includeMeta && ensAt && { ens_at: ensAt }),
      hedera_sweep: hList.at(-1) ?? null,
      ...(hList.length > 1 && { hedera_sweeps: hList }),
      ...(tokens.length && { token_sweeps: tokens }),
      ...(failed.length && { failed_tokens: failed }),
      ...(restricted.length && { restricted_tokens: restricted }),
      base_sweep: bList.at(-1) ?? null,
      ...(bList.length > 1 && { base_sweeps: bList }),
    }
    base.op_id = sweepOpId(agent, { partial, ens: ensList, hederaSweeps: hList, tokenSweeps: tokens, baseSweeps: bList, failedTokens: failed, restrictedTokens: restricted })
    return base
  }

  const single = makeEntry({ includeMeta: true, ensList: ens, tokens: tokenSweeps, failed: failedTokens, restricted: restrictedTokens, hList: hederaSweeps, bList: baseSweeps })
  if (payloadBytes(single) <= MAX_LEDGER_BYTES) return [single]

  const out = []
  const eRem = [...ens]
  const hRem = [...hederaSweeps]
  const bRem = [...baseSweeps]
  const tRem = [...tokenSweeps]
  const fRem = [...failedTokens]
  const rRem = [...restrictedTokens]
  let first = true

  while (eRem.length || hRem.length || bRem.length || tRem.length || fRem.length || rRem.length) {
    const chunkE = []
    const chunkH = []
    const chunkB = []
    const chunkT = []
    const chunkF = []
    const chunkR = []
    const tryAdd = (src, dst) => {
      while (src.length) {
        dst.push(src[0])
        const candidate = makeEntry({ includeMeta: first, ensList: chunkE, tokens: chunkT, failed: chunkF, restricted: chunkR, hList: chunkH, bList: chunkB })
        if (payloadBytes(candidate) <= MAX_LEDGER_BYTES) {
          src.shift()
        } else {
          dst.pop()
          break
        }
      }
    }
    tryAdd(eRem, chunkE)
    tryAdd(hRem, chunkH)
    tryAdd(bRem, chunkB)
    tryAdd(tRem, chunkT)
    tryAdd(fRem, chunkF)
    tryAdd(rRem, chunkR)

    if (!chunkE.length && !chunkH.length && !chunkB.length && !chunkT.length && !chunkF.length && !chunkR.length) {
      throw new Error('sweep entry cannot fit within HCS 1000-byte payload limit')
    }
    const entry = makeEntry({ includeMeta: first, ensList: chunkE, tokens: chunkT, failed: chunkF, restricted: chunkR, hList: chunkH, bList: chunkB })
    out.push(entry)
    first = false
  }
  return out
}

// Splits overflow receipts into preceding partial sweep entries so the final shutdown strictly stays <= 1,000 bytes.
function planShutdownEntries(statement, { ens = [], ensAt = null, tokenSweeps = [], restrictedTokens = [], hederaSweeps = [], baseSweeps = [] }) {
  if (payloadBytes(statement) <= MAX_LEDGER_BYTES) return { overflow: [], statement }
  const keptTokens = [...tokenSweeps]
  const overflowTokens = []
  const keptRestricted = [...restrictedTokens]
  const overflowRestricted = []
  const keptEns = [...ens]
  const overflowEns = []
  let finalStmt = { ...statement }

  const spillArray = (kept, overflowArr, field, minKeep = 0) => {
    while (payloadBytes(finalStmt) > MAX_LEDGER_BYTES && kept.length > minKeep) {
      overflowArr.unshift(kept.pop())
      finalStmt = { ...finalStmt }
      if (kept.length) finalStmt[field] = [...kept]
      else delete finalStmt[field]
    }
  }

  spillArray(keptTokens, overflowTokens, 'token_sweeps', 0)
  spillArray(keptRestricted, overflowRestricted, 'restricted_tokens', 0)

  const overflow = []
  if (overflowTokens.length) {
    overflow.push(...buildSweepEntries({ agent: statement.agent, partial: true, ens: keptEns.slice(0, 1), ensAt, tokenSweeps: overflowTokens }))
  }
  if (overflowRestricted.length) {
    overflow.push(...buildSweepEntries({ agent: statement.agent, partial: true, ens: keptEns.slice(0, 1), ensAt, restrictedTokens: overflowRestricted }))
  }
  if (payloadBytes(finalStmt) > MAX_LEDGER_BYTES && hederaSweeps.length > 1) {
    delete finalStmt.hedera_sweeps
    overflow.push(...buildSweepEntries({ agent: statement.agent, partial: true, hederaSweeps }))
  }
  if (payloadBytes(finalStmt) > MAX_LEDGER_BYTES && baseSweeps.length > 1) {
    delete finalStmt.base_sweeps
    overflow.push(...buildSweepEntries({ agent: statement.agent, partial: true, baseSweeps }))
  }
  if (payloadBytes(finalStmt) > MAX_LEDGER_BYTES && keptEns.length > 1) {
    spillArray(keptEns, overflowEns, 'ens', 1)
    if (overflowEns.length) {
      overflow.push(...buildSweepEntries({ agent: statement.agent, partial: true, ens: overflowEns, ensAt }))
    }
  }
  if (payloadBytes(finalStmt) > MAX_LEDGER_BYTES) {
    throw new Error(`shutdown statement exceeds HCS 1000-byte payload limit (${payloadBytes(finalStmt)} bytes)`)
  }
  return { overflow, statement: finalStmt }
}

// Reads balances via Mirror Node (AccountBalanceQuery returns BUSY on consensus v0.77+ and omits HTS tokens)
// and only opens a signing client if funds remain to sweep, so CI runs without test-agent keys stay green.
export async function sweepHederaAccount(
  agent,
  log = console.log,
  {
    mirrorGet = mirror,
    accountId = accounts[agent.key],
    parentAccountId = accounts[fleet.parent.key],
    openClient = () => hederaClient(agent.key),
    sendTokenTransfer,
    sendHbarTransfer,
    allowRestricted = false,
    skipTokens = new Set(),
  } = {},
) {
  if (!accountId) return {}
  const acct = await mirrorGet(`/accounts/${accountId}?transactions=false`)
  if (!acct?.balance) return {}
  const hbarTinybars = BigInt(acct.balance.balance ?? 0)

  const tokens = []
  let path = `/accounts/${accountId}/tokens?limit=100`
  while (path) {
    const page = await mirrorGet(path)
    for (const t of page?.tokens ?? []) {
      const bal = BigInt(t.balance ?? 0)
      if (bal > 0n && !skipTokens.has(t.token_id)) tokens.push({ tokenId: t.token_id, balance: bal })
    }
    path = page?.links?.next?.replace('/api/v1', '') ?? null
  }

  if (!tokens.length && hbarTinybars <= HBAR_FEE_RESERVE) return {}

  const record = {}
  const failedTokens = []
  let attemptedTokens = 0
  const c = openClient()
  try {
    const tokenSweeps = []
    for (const { tokenId, balance } of tokens) {
      attemptedTokens++
      try {
        const txId = sendTokenTransfer
          ? await sendTokenTransfer(c, tokenId, balance)
          : await (async () => {
              const tx = await new TransferTransaction()
                .addTokenTransfer(tokenId, accountId, -balance)
                .addTokenTransfer(tokenId, parentAccountId, balance)
                .execute(c)
              await tx.getReceipt(c)
              return tx.transactionId.toString()
            })()
        tokenSweeps.push({ token: tokenId, amount: balance.toString(), tx: txId })
      } catch (e) {
        const recoverable = !PERMANENT_TOKEN_ERRORS.test(e.message)
        const reason = shortReason(e.message)
        failedTokens.push({ token: tokenId, amount: balance.toString(), reason, recoverable })
        log(`  HTS sweep failed for ${tokenId} (${recoverable ? 'recoverable' : 'restricted'}): ${reason}`)
      }
    }
    if (tokenSweeps.length) record.tokenSweeps = tokenSweeps

    // Reserve fees for every attempted token tx plus retry gas for recoverable failures so retries stay funded.
    const retryReserve = BigInt(failedTokens.filter(t => t.recoverable).length) * HTS_SWEEP_FEE_RESERVE
    const reserve = HBAR_FEE_RESERVE + BigInt(attemptedTokens) * HTS_SWEEP_FEE_RESERVE + retryReserve
    const amount = hbarTinybars - reserve
    if (amount > 0n) {
      try {
        record.hederaSweep = sendHbarTransfer
          ? await sendHbarTransfer(c, amount)
          : await (async () => {
              const tx = await new TransferTransaction()
                .addHbarTransfer(accountId, Hbar.fromTinybars((-amount).toString()))
                .addHbarTransfer(parentAccountId, Hbar.fromTinybars(amount.toString()))
                .execute(c)
              await tx.getReceipt(c)
              return tx.transactionId.toString()
            })()
      } catch (e) {
        e.partialHedera = { ...record, ...(failedTokens.length && { failedTokens }) }
        throw e
      }
    }
  } finally {
    c.close()
  }

  if (failedTokens.length) {
    if (allowRestricted && failedTokens.every(t => !t.recoverable)) {
      return { ...record, restrictedTokens: failedTokens }
    }
    const err = new Error(`HTS sweep incomplete: ${failedTokens.map(t => `${t.token} (${t.reason})`).join(', ')}`)
    err.partialHedera = { ...record, failedTokens }
    throw err
  }
  return record
}

async function defaultSweepBase(agent) {
  const name = `${agent.label}.${fleet.parent.name}`
  const signer = account(agent.key)
  const parent = account(fleet.parent.key)
  const usdcLeft = await usdcBalance(signer.address)
  if (usdcLeft > 0n) {
    return { baseSweep: await transferUsdc(signer, parent.address, usdcLeft, { port: 8789, memo: `Sweep of ${name} to the parent` }) }
  }
  return {}
}

function priorProgress(parentEntries, name) {
  const partials = parentEntries.filter(e => e.type === 'sweep' && e.partial && e.agent === name)
  const ens = dedupeTxIds(partials.flatMap(e => (Array.isArray(e.ens) ? e.ens : [])))
  const ensAt = partials.map(e => parseTime(e.ens_at)).filter(x => x != null).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))[0] ?? null
  const hederaSweeps = dedupeTxIds(partials.flatMap(e => [...(e.hedera_sweeps ?? []), ...(e.hedera_sweep ? [e.hedera_sweep] : [])]))
  const tokenSweeps = dedupeTokenSweeps(partials.flatMap(e => (Array.isArray(e.token_sweeps) ? e.token_sweeps : [])))
  const baseSweeps = dedupeTxIds(partials.flatMap(e => [...(e.base_sweeps ?? []), ...(e.base_sweep ? [e.base_sweep] : [])]))
  const restrictedTokens = dedupeRestricted(partials.flatMap(e => (Array.isArray(e.restricted_tokens) ? e.restricted_tokens : [])))
  const opIds = new Set(partials.map(e => e.op_id).filter(Boolean))
  return { ens, ensAt, hederaSweeps, hederaSweep: hederaSweeps.at(-1) ?? null, tokenSweeps, baseSweeps, baseSweep: baseSweeps.at(-1) ?? null, restrictedTokens, opIds }
}

function recordedReceipts(logicalEntries, name) {
  const relevant = logicalEntries.filter(e => e.agent === name && (e.type === 'shutdown' || e.type === 'sweep'))
  const hedera = new Set()
  const tokens = new Set()
  const base = new Set()
  const restricted = []
  for (const e of relevant) {
    for (const tx of [e.hedera_sweep, ...(e.hedera_sweeps ?? [])]) if (tx) hedera.add(safeNormalizeTxId(tx))
    for (const t of e.token_sweeps ?? []) if (t?.token && t?.tx) tokens.add(tokenKey(t))
    for (const tx of [e.base_sweep, ...(e.base_sweeps ?? [])]) if (tx) base.add(safeNormalizeTxId(tx))
    for (const t of e.restricted_tokens ?? []) if (t?.token) restricted.push(t)
  }
  return { hedera, tokens, base, restrictedTokens: dedupeRestricted(restricted) }
}

function hasNovelProgress(prior, { ens = [], hederaSweeps = [], tokenSweeps = [], baseSweeps = [], failedTokens = [], restrictedTokens = [] }) {
  const priorEns = new Set(prior.ens.map(safeNormalizeTxId))
  const priorH = new Set(prior.hederaSweeps.map(safeNormalizeTxId))
  const priorT = new Set(prior.tokenSweeps.map(tokenKey))
  const priorB = new Set(prior.baseSweeps.map(safeNormalizeTxId))
  const priorR = new Set(prior.restrictedTokens.map(t => t.token))
  return (
    failedTokens.length > 0 ||
    ens.some(tx => !priorEns.has(safeNormalizeTxId(tx))) ||
    hederaSweeps.some(tx => !priorH.has(safeNormalizeTxId(tx))) ||
    tokenSweeps.some(t => !priorT.has(tokenKey(t))) ||
    baseSweeps.some(tx => !priorB.has(safeNormalizeTxId(tx))) ||
    restrictedTokens.some(t => !priorR.has(t.token))
  )
}

async function appendPartialBestEffort(appendParent, payload, skipOpIds = new Set()) {
  const chunks = buildSweepEntries({ ...payload, partial: true })
  for (const entry of chunks) {
    if (entry.op_id && skipOpIds.has(entry.op_id)) continue
    await appendParent(entry).catch(() => {})
  }
}

async function shutdown(agent, books, verdict, hasBase, logicalEntries, { ens, sweepHedera, sweepBase, appendParent, readParentLedger, evmOf, parentHedera, parentEvm, log }) {
  const name = `${agent.label}.${fleet.parent.name}`
  const agentEvm = evmOf(agent)
  const resolver = await ens.getResolver(name)
  const statusResource = BigInt(keccak256(stringToHex('agent-status')))
  const prior = priorProgress(logicalEntries, name)

  const [roleBits, curStatus, ...curEndpoints] = await Promise.all([
    ens.readRoles(resolver, statusResource, agentEvm),
    ens.readText(name, 'agent-status'),
    ...ENDPOINT_KEYS.map(key => ens.readText(name, key)),
  ])

  const calls = []
  if (BigInt(roleBits) & ROLE_SET_TEXT) calls.push(encodeFunctionData({ abi: resolverAbi, functionName: 'revokeRoles', args: [statusResource, ROLE_SET_TEXT, agentEvm] }))
  if (curStatus !== 'insolvent') calls.push(encodeFunctionData({ abi: resolverAbi, functionName: 'setText', args: [dnsName(name), 'agent-status', 'insolvent'] }))
  for (let i = 0; i < ENDPOINT_KEYS.length; i++) {
    if (curEndpoints[i]) calls.push(encodeFunctionData({ abi: resolverAbi, functionName: 'setText', args: [dnsName(name), ENDPOINT_KEYS[i], ''] }))
  }

  let ensTx = null
  if (calls.length) ensTx = await ens.sendMulticall(resolver, calls)
  let allEns = dedupeTxIds([...prior.ens, ...(ensTx ? [ensTx] : [])])
  let ensAt = prior.ensAt
  const recovering = !calls.length || Boolean(prior.ens.length || prior.hederaSweeps.length || prior.tokenSweeps.length || prior.baseSweeps.length || prior.restrictedTokens.length)

  // Recover ENS shutdown tx hashes and/or block timestamp when recovering an already-revoked ENS state.
  if (!calls.length && ens.findShutdownTxs && (!allEns.length || ensAt == null)) {
    const parsed = parseEnsLookup(await ens.findShutdownTxs(resolver))
    allEns = dedupeTxIds([...allEns, ...parsed.txs])
    if (ensAt == null) ensAt = parsed.ensAt
  }
  const ensAtStr = formatNsSeconds(ensAt)

  const skipRestricted = new Set(prior.restrictedTokens.map(t => t.token))
  let hedera
  try {
    hedera = await sweepHedera(agent, log, skipRestricted.size ? { skipTokens: skipRestricted } : undefined)
  } catch (e) {
    const partialH = sortTxsByBookTime(dedupeTxIds([...prior.hederaSweeps, ...(e.partialHedera?.hederaSweep ? [e.partialHedera.hederaSweep] : [])]), books, 'hedera:mainnet')
    const partialT = dedupeTokenSweeps([...prior.tokenSweeps, ...(e.partialHedera?.tokenSweeps ?? [])])
    const failedTokens = e.partialHedera?.failedTokens ?? []
    if (allEns.length || partialH.length || partialT.length || failedTokens.length) {
      await appendPartialBestEffort(appendParent, { agent: name, ens: allEns, ensAt: ensAtStr, hederaSweeps: partialH, tokenSweeps: partialT, failedTokens, restrictedTokens: prior.restrictedTokens }, prior.opIds)
    }
    throw e
  }

  // Only backfill outbound transfers from public books when recovering an interrupted shutdown,
  // strictly bounded at or after the verified insolvency / ENS shutdown boundary.
  const shutdownSinceNs = maxNs(parseTime(insolvencyBoundary(books, parentHedera, parentEvm)), withSkewFloor(ensAt))
  const reconciled = recovering && shutdownSinceNs != null
    ? reconcileSweepsFromBooks(books, parentHedera, parentEvm, { sinceNs: shutdownSinceNs, hasBase })
    : { hederaSweep: null, hederaSweeps: [], tokenSweeps: [], baseSweep: null, baseSweeps: [] }

  const hederaSweeps = sortTxsByBookTime(
    dedupeTxIds([...reconciled.hederaSweeps, ...prior.hederaSweeps, ...(hedera.hederaSweep ? [hedera.hederaSweep] : [])]),
    books,
    'hedera:mainnet',
  )
  const hederaSweep = hederaSweeps.at(-1) ?? null
  const tokenSweeps = dedupeTokenSweeps([...reconciled.tokenSweeps, ...prior.tokenSweeps, ...(hedera.tokenSweeps ?? [])])
  const restrictedTokens = dedupeRestricted([...prior.restrictedTokens, ...(hedera.restrictedTokens ?? [])])

  let base = {}
  if (hasBase) {
    try {
      base = await sweepBase(agent)
    } catch (e) {
      if (allEns.length || hederaSweeps.length || tokenSweeps.length || restrictedTokens.length) {
        await appendPartialBestEffort(appendParent, { agent: name, ens: allEns, ensAt: ensAtStr, hederaSweeps, tokenSweeps, restrictedTokens }, prior.opIds)
      }
      throw e
    }
  }

  const baseSweeps = sortTxsByBookTime(
    dedupeTxIds([...(hasBase ? reconciled.baseSweeps : []), ...prior.baseSweeps, ...(base.baseSweep ? [base.baseSweep] : [])]),
    books,
    'eip155:8453',
  )
  const baseSweep = baseSweeps.at(-1) ?? null

  // Defer finalization when required operation evidence is missing or unindexed. Accounts that legitimately
  // sit at or below the effective fee reserve (including HTS fee reserve) finalize cleanly with null sweeps.
  const missingEvidence = []
  if (!allEns.length) missingEvidence.push('ens')
  if (recovering) {
    const attemptedNow = (hedera.tokenSweeps?.length ?? 0) + (hedera.restrictedTokens?.length ?? 0)
    const effectiveHbarReserve = HBAR_FEE_RESERVE + BigInt(attemptedNow) * HTS_SWEEP_FEE_RESERVE
    const allKnownHederaIndexed = hederaSweeps.every(tx => booksHasTx(books, 'hedera:mainnet', tx))
    if (!hedera.hederaSweep && allKnownHederaIndexed && books?.scope?.hedera?.length && bookHbarBalance(books) > effectiveHbarReserve) {
      missingEvidence.push('hedera_sweep')
    }
    const restrictedSet = new Set(restrictedTokens.map(t => t.token))
    for (const [tokenId, bal] of bookTokenBalances(books)) {
      if (bal <= 0n || restrictedSet.has(tokenId)) continue
      const sweptNow = (hedera.tokenSweeps ?? []).some(t => t.token === tokenId)
      const knownForToken = tokenSweeps.filter(t => t.token === tokenId)
      if (!sweptNow && knownForToken.every(t => booksHasTx(books, 'hedera:mainnet', t.tx))) {
        missingEvidence.push(`token_sweep:${tokenId}`)
      }
    }
    const allKnownBaseIndexed = baseSweeps.every(tx => booksHasTx(books, 'eip155:8453', tx))
    if (hasBase && !base.baseSweep && allKnownBaseIndexed && bookBaseBalance(books) > 0n) {
      missingEvidence.push('base_sweep')
    }
  }
  if (missingEvidence.length) {
    if (hasNovelProgress(prior, { ens: allEns, hederaSweeps, tokenSweeps, baseSweeps, restrictedTokens })) {
      await appendPartialBestEffort(appendParent, { agent: name, ens: allEns, ensAt: ensAtStr, hederaSweeps, tokenSweeps, baseSweeps, restrictedTokens }, prior.opIds)
    }
    throw new Error(`shutdown evidence pending: missing ${missingEvidence.join(', ')}`)
  }

  const rawStatement = {
    type: 'shutdown',
    op_id: shutdownOpId(name, allEns),
    agent: name,
    net_usd: usd(verdict.netUsd),
    loss_limit_usd: usd(verdict.lossLimitUsd),
    ens: allEns,
    ...(ensAtStr && { ens_at: ensAtStr }),
    hedera_sweep: hederaSweep,
    ...(hederaSweeps.length > 1 && { hedera_sweeps: hederaSweeps }),
    ...(tokenSweeps.length && { token_sweeps: tokenSweeps }),
    ...(restrictedTokens.length && { restricted_tokens: restrictedTokens }),
    base_sweep: baseSweep,
    ...(baseSweeps.length > 1 && { base_sweeps: baseSweeps }),
  }
  const { overflow, statement } = planShutdownEntries(rawStatement, { ens: allEns, ensAt: ensAtStr, tokenSweeps, restrictedTokens, hederaSweeps, baseSweeps })

  const appendedOverflowOps = new Set(prior.opIds)
  for (const chunk of overflow) {
    if (chunk.op_id && appendedOverflowOps.has(chunk.op_id)) continue
    await appendParent(chunk)
    if (chunk.op_id) appendedOverflowOps.add(chunk.op_id)
  }

  try {
    return await appendParent(statement)
  } catch (e) {
    // If Mirror Node already indexed this shutdown, return it without rethrowing; otherwise a later
    // stateless run may republish with the same deterministic op_id (deduplicated logically by consumers).
    const latest = logicalParentLedger(await readParentLedger().catch(() => []))
    const committed = latest.find(entry => entry.type === 'shutdown' && entry.agent === name)
    if (committed) return committed
    if (hasNovelProgress(prior, { ens: allEns, hederaSweeps, tokenSweeps, baseSweeps, restrictedTokens })) {
      await appendPartialBestEffort(appendParent, { agent: name, ens: allEns, ensAt: ensAtStr, hederaSweeps, tokenSweeps, baseSweeps, restrictedTokens }, appendedOverflowOps)
    }
    throw e
  }
}

// A shutdown is finished only once its statement is on the parent's ledger; until then each run resumes
// it (every step checks state first). After that, runs sweep anything that arrived late and reconcile
// any unrecorded post-shutdown transfers from public books.
export async function runReaper({
  execute = false,
  allowRestricted = false,
  agents = [...fleet.agents, ...activeTestAgents()],
  parentHedera = accounts[fleet.parent.key],
  parentEvm = fleetEvm.parent,
  evmOf = a => fleetEvm[a.key] ?? account(a.key).address,
  booksOf = defaultBooksOf,
  readParentLedger = () => read('parent'),
  // Submit shutdown and sweep entries once per invocation (no blind retries on getReceipt timeout);
  // cross-run deduplication is logical via deterministic op_id and logicalParentLedger().
  appendParent = entry => append(parentLedger, entry, entry.type === 'shutdown' || entry.type === 'sweep' ? 1 : 4),
  ens = defaultEns(),
  sweepHedera = (agent, log, opts) => sweepHederaAccount(agent, log, { allowRestricted, ...opts }),
  sweepBase = defaultSweepBase,
  log = console.log,
  error = console.error,
} = {}) {
  const parentEntries = await readParentLedger()
  const logical = logicalParentLedger(parentEntries)
  const shutdownByAgent = new Map(logical.filter(e => e.type === 'shutdown').map(e => [e.agent, e]))
  const errors = []

  for (const agent of agents) {
    const name = `${agent.label}.${fleet.parent.name}`
    try {
      const books = await booksOf(agent.label)
      const verdict = evaluate(books, parentHedera, parentEvm)
      const status = await ens.readText(name, 'agent-status')
      const hasBase = Boolean(books.scope?.base?.length)
      log(`${name}: ${verdict.status} (net ${usd(verdict.netUsd)}, limit ${usd(verdict.lossLimitUsd)}, headroom ${usd(verdict.headroomUsd)}); ENS status ${status}`)
      if (!execute || verdict.status === 'unseeded') continue

      const needsShutdown = verdict.status === 'insolvent' || status === 'insolvent'
      if (status !== 'insolvent') {
        const verdictEntry = {
          type: 'verdict',
          agent: name,
          status: verdict.status,
          net_usd: usd(verdict.netUsd),
          loss_limit_usd: usd(verdict.lossLimitUsd),
          headroom_usd: usd(verdict.headroomUsd),
        }
        if (needsShutdown) {
          // Never delay an urgent ENS revocation or fund sweep merely because the HCS verdict append failed.
          await appendParent(verdictEntry).catch(e => log(`${name}: verdict append failed before shutdown (${e.message}); proceeding to revoke ENS`))
        } else {
          await appendParent(verdictEntry)
        }
      }
      if (!needsShutdown) continue

      const priorShutdown = shutdownByAgent.get(name)
      if (!priorShutdown) {
        const stmt = await shutdown(agent, books, verdict, hasBase, logical, { ens, sweepHedera, sweepBase, appendParent, readParentLedger, evmOf, parentHedera, parentEvm, log })
        log(`${name}: shut down`, stmt)
      } else {
        const recorded = recordedReceipts(logical, name)
        // Skip permanently restricted tokens already acknowledged on the logical parent ledger so cron runs do not wedge.
        const skipTokens = new Set(recorded.restrictedTokens.map(t => t.token))
        let hedera = {}
        let hederaErr = null
        try {
          hedera = await sweepHedera(agent, log, { skipTokens })
        } catch (e) {
          hederaErr = e
          hedera = e.partialHedera ?? {}
        }
        let base = {}
        let baseErr = null
        if (hasBase) {
          try {
            base = await sweepBase(agent)
          } catch (e) {
            baseErr = e
          }
        }

        // Reconcile any unrecorded post-shutdown sweeps without creating a dead zone before priorShutdown.at.
        const initialTxs = new Set(
          [
            priorShutdown.hedera_sweep,
            ...(priorShutdown.hedera_sweeps ?? []),
            ...(priorShutdown.token_sweeps ?? []).map(t => t.tx),
            priorShutdown.base_sweep,
            ...(priorShutdown.base_sweeps ?? []),
          ]
            .filter(Boolean)
            .map(safeNormalizeTxId),
        )
        const initialSweepAt = maxNs(
          ...(books?.rows ?? []).filter(r => initialTxs.has(safeNormalizeTxId(r.tx))).map(r => parseTime(r.time)),
        )
        const verifiedSinceNs = maxNs(parseTime(insolvencyBoundary(books, parentHedera, parentEvm)), withSkewFloor(parseTime(priorShutdown.ens_at)))
        const lateSinceNs = maxNs(verifiedSinceNs, withSkewFloor(initialSweepAt)) ?? withSkewFloor(parseTime(priorShutdown.at))
        const reconciled = lateSinceNs != null
          ? reconcileSweepsFromBooks(books, parentHedera, parentEvm, {
              sinceNs: lateSinceNs,
              hasBase,
              excludeHedera: recorded.hedera,
              excludeTokens: recorded.tokens,
              excludeBase: recorded.base,
            })
          : { hederaSweep: null, hederaSweeps: [], tokenSweeps: [], baseSweep: null, baseSweeps: [] }

        const newHederaSweeps = sortTxsByBookTime(
          dedupeTxIds([...reconciled.hederaSweeps, ...(hedera.hederaSweep ? [hedera.hederaSweep] : [])]).filter(
            tx => !recorded.hedera.has(safeNormalizeTxId(tx)),
          ),
          books,
          'hedera:mainnet',
        )
        const newTokenSweeps = dedupeTokenSweeps([...reconciled.tokenSweeps, ...(hedera.tokenSweeps ?? [])]).filter(
          t => !recorded.tokens.has(tokenKey(t)),
        )
        const newBaseSweeps = sortTxsByBookTime(
          dedupeTxIds([...(hasBase ? reconciled.baseSweeps : []), ...(base.baseSweep ? [base.baseSweep] : [])]).filter(
            tx => !recorded.base.has(safeNormalizeTxId(tx)),
          ),
          books,
          'eip155:8453',
        )
        const failedTokens = hedera.failedTokens ?? []
        const restrictedTokens = hedera.restrictedTokens ?? []

        if (newHederaSweeps.length || newTokenSweeps.length || newBaseSweeps.length || failedTokens.length || restrictedTokens.length) {
          const sweepEntries = buildSweepEntries({
            agent: name,
            partial: false,
            hederaSweeps: newHederaSweeps,
            tokenSweeps: newTokenSweeps,
            baseSweeps: newBaseSweeps,
            failedTokens,
            restrictedTokens,
          })
          for (const entry of sweepEntries) {
            log(`${name}: late sweep`, await appendParent(entry))
          }
        } else if (!hederaErr && !baseErr) {
          // Only flag unindexed late sweeps when every already-recorded sweep on that chain is present in books.
          const allRecordedHederaIndexed = [...recorded.hedera].every(tx => booksHasTx(books, 'hedera:mainnet', tx))
          const allRecordedBaseIndexed = [...recorded.base].every(tx => booksHasTx(books, 'eip155:8453', tx))
          const allRecordedTokensIndexed = [...recorded.tokens].every(k => booksHasTx(books, 'hedera:mainnet', k.slice(k.indexOf(':') + 1)))
          if (allRecordedHederaIndexed && books?.scope?.hedera?.length && bookHbarBalance(books) > HBAR_FEE_RESERVE) {
            throw new Error('late sweep evidence pending: Hedera sweep transfer not yet indexed')
          }
          if (allRecordedTokensIndexed && books?.scope?.hedera?.length) {
            for (const [tokenId, bal] of bookTokenBalances(books)) {
              if (bal > 0n && !skipTokens.has(tokenId)) {
                throw new Error(`late sweep evidence pending: HTS token ${tokenId} transfer not yet indexed`)
              }
            }
          }
          if (hasBase && allRecordedBaseIndexed && bookBaseBalance(books) > 0n) {
            throw new Error('late sweep evidence pending: Base sweep transfer not yet indexed')
          }
        }

        if (hederaErr) throw hederaErr
        if (baseErr) throw baseErr
      }
    } catch (e) {
      error(`${name}: ${e.message}`)
      errors.push({ agent: name, error: e })
    }
  }
  if (!execute) log('dry run; pass --execute to post verdicts and shut down insolvent agents')
  return { errors }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const execute = process.argv.includes('--execute') || process.argv.includes('--send')
  const allowRestricted = process.argv.includes('--allow-restricted')
  const { errors } = await runReaper({ execute, allowRestricted })
  if (errors.length) process.exitCode = 1
}
