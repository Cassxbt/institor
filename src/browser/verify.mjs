// Recomputes an agent's books in the browser from public data and compares them with what the server
// claims. Uses the same modules as the server (books, lineage, Base, solvency), so the two can only
// disagree if the data or the server is wrong. Every check reports one of four verdicts.
import { createPublicClient, http } from 'viem'
import { sepolia, base } from 'viem/chains'
import { normalize } from 'viem/ens'
import { BASE_GENESIS_BLOCK, SEPOLIA_RPC, builderWallets, chains, fleet, fleetEvm, hederaAccounts } from '../config.mjs'
import { buildBooks, traceTargets, usdPerHbar } from '../books/books.mjs'
import { baseRows, usdcTransfers, BASE_RPC } from '../books/base.mjs'
import { createLineage } from '../books/lineage.mjs'
import { ownedAccounts } from '../ens/read.mjs'
import { evaluate } from '../solvency.mjs'

export const VERDICTS = { ok: 'recomputed', bad: 'mismatch', na: 'unavailable', reported: 'reported, not verified here' }

const MIRROR = 'https://mainnet-public.mirrornode.hedera.com/api/v1'

async function get(path, attempt = 0) {
  const res = await fetch(`${MIRROR}${path}`)
  if (res.status === 404) return null
  if ((res.status === 429 || res.status >= 500) && attempt < 3) {
    await new Promise(r => setTimeout(r, 600 * 2 ** attempt))
    return get(path, attempt + 1)
  }
  if (!res.ok) throw new Error(`mirror ${res.status}`)
  return res.json()
}

async function pages(path) {
  const out = []
  while (path) {
    const page = await get(path)
    out.push(page)
    path = page?.links?.next?.replace('/api/v1', '') ?? null
  }
  return out
}

async function ledgerOf(topic) {
  const entries = []
  for (const page of await pages(`/topics/${topic}/messages?limit=100&order=asc`))
    for (const m of page.messages) {
      try {
        entries.push({ ...JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(m.message), c => c.charCodeAt(0)))), sequence: m.sequence_number, at: m.consensus_timestamp })
      } catch {
        entries.push({ type: 'malformed', sequence: m.sequence_number, at: m.consensus_timestamp })
      }
    }
  return entries
}

// Excludes HCS entries consensus-stamped after the server's snapshot, so a sale landing mid-refresh cannot flip a prior payment's verdict.
export function ledgerAsOf(entries, asOf) {
  return entries.filter(e => e.at == null || Number(e.at) <= asOf)
}

const close = (a, b) => Math.abs(a - b) < 1e-9

// Rows compared as multisets on every field that matters, so a duplicated or altered row is caught.
const rowKey = r => [r.tx, r.kind, r.counterparty, r.asset, String(r.amount), Number(r.usd).toFixed(9)].join('|')
function differences(mine, theirs) {
  const counts = new Map()
  for (const r of mine) counts.set(rowKey(r), (counts.get(rowKey(r)) ?? 0) + 1)
  for (const r of theirs) counts.set(rowKey(r), (counts.get(rowKey(r)) ?? 0) - 1)
  return [...counts.values()].reduce((a, n) => a + Math.abs(n), 0)
}
const usd = x => `${x < 0 ? "−" : ""}$${Math.abs(x).toFixed(6)}`
const solvencyDetail = (v, claimedStatus) =>
  v.seedUsd != null && v.lossLimitUsd != null
    ? `${v.status}: net ${usd(v.netUsd)} against a loss limit of ${usd(v.lossLimitUsd)} (10% of ${usd(v.seedUsd)} seed). Server says ${claimedStatus}.`
    : `${v.status}: net ${usd(v.netUsd)} (unseeded). Server says ${claimedStatus}.`

function ensGateResult(ensStatus, claimedStatus) {
  const shutDown = claimedStatus === 'insolvent'
  if (shutDown && ensStatus === 'insolvent') {
    return { verdict: VERDICTS.ok, detail: 'ENS says "insolvent", matching the insolvent verdict; the service refuses to sell.' }
  }
  return { verdict: !shutDown && ensStatus === 'solvent' ? VERDICTS.ok : VERDICTS.reported, detail: `ENS says "${ensStatus}". The service refuses to sell unless it reads "solvent".` }
}

// onCheck(id, { title, verdict, detail }) is called as each check starts and finishes.
export async function verifyAgent(label, claim, ledgerTopic, onCheck, deps = {}) {
  const ens = deps.ens ?? createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC) })
  const baseClient = deps.baseClient ?? createPublicClient({ chain: base, transport: http(BASE_RPC) })
  const mirrorGet = deps.get ?? get
  const mirrorPages = deps.pages ?? (async path => {
    const out = []
    while (path) {
      const page = await mirrorGet(path)
      out.push(page)
      path = page?.links?.next?.replace('/api/v1', '') ?? null
    }
    return out
  })
  const readOwned = deps.ownedAccounts ?? ownedAccounts
  const readLedger = deps.ledgerOf ?? ledgerOf
  const readUsdcTransfers = deps.usdcTransfers ?? usdcTransfers
  const name = `${label}.${fleet.parent.name}`
  const check = async (id, title, fn) => {
    onCheck(id, { title, verdict: 'running' })
    try {
      const { verdict, detail } = await fn()
      onCheck(id, { title, verdict, detail })
      return verdict
    } catch (e) {
      onCheck(id, { title, verdict: VERDICTS.na, detail: `could not run here: ${e.message}` })
      return VERDICTS.na
    }
  }

  let scope
  await check('scope', `${name} lists its accounts on ENS (ENSIP-28)`, async () => {
    const [h, b] = await Promise.all([readOwned(ens, name, chains.hedera), readOwned(ens, name, chains.base)])
    const hedera = []
    for (const { account, verified } of h) {
      if (!verified) continue
      const id = (await mirrorGet(`/accounts/${account}?transactions=false`))?.account
      if (id) hedera.push(id)
    }
    scope = { hedera, base: b.filter(a => a.verified).map(a => a.account) }
    const same = JSON.stringify(scope.hedera) === JSON.stringify(claim.scope.hedera) && scope.base.map(a => a.toLowerCase()).join() === claim.scope.base.map(a => a.toLowerCase()).join()
    return { verdict: same && scope.hedera.length ? VERDICTS.ok : VERDICTS.bad, detail: `consent signatures verified in this browser: Hedera ${scope.hedera.join(', ') || 'none'}; Base ${scope.base.join(', ') || 'none'}` }
  })
  if (!scope) return

  const asOf = Date.parse(claim.at) / 1000
  const roots = new Set([...Object.values(hederaAccounts), ...builderWallets.hedera])
  const evmRoots = new Set([...Object.values(fleetEvm), ...builderWallets.evm])
  let ledgerPromise
  // Loaded inside check() so a mirror-node error reports unavailable instead of aborting the whole run.
  const loadLedger = () => (ledgerPromise ??= readLedger(ledgerTopic).then(entries => ledgerAsOf(entries, asOf)))
  const rows = []
  const unverifiable = new Set()

  const hederaVerdict = await check('hedera', 'Hedera rows rebuilt from the mirror node', async () => {
    const ledger = await loadLedger()
    const lineage = createLineage(mirrorGet)
    for (const account of scope.hedera) {
      const created = (await mirrorGet(`/accounts/${account}?transactions=false`))?.created_timestamp
      if (!created) throw new Error(`account ${account} not found on mirror node`)
      const rawTxs = (await mirrorPages(`/transactions?account.id=${account}&limit=100&order=asc&timestamp=gte:${created}`)).flatMap(p => p?.transactions ?? [])
      const txs = rawTxs.filter(t => Number(t.consensus_timestamp) <= asOf)
      const rates = new Map()
      for (const t of txs) {
        const hour = Math.floor(Number(t.consensus_timestamp) / 3600)
        if (!rates.has(hour)) rates.set(hour, usdPerHbar(await mirrorGet(`/network/exchangerate?timestamp=${t.consensus_timestamp}`)))
      }
      const exclude = new Set([...roots, ...scope.hedera])
      const toTrace = traceTargets({ agent: account, txs, ledger, exclude })
      const traces = {}
      for (const a of toTrace) traces[a] = await lineage.trace(a, roots)
      for (const [a, t] of Object.entries(traces)) if (t.unverifiable) unverifiable.add(a)
      const books = buildBooks({
        agent: account,
        txs,
        ledger,
        isRelated: a => roots.has(a) || scope.hedera.includes(a) || Boolean(traces[a]?.related),
        isUnverified: a => Boolean(traces[a]?.unverifiable),
        rateAt: ts => rates.get(Math.floor(Number(ts) / 3600)),
      })
      rows.push(...books.rows.map(r => ({ ...r, chain: 'hedera:mainnet' })))
    }
    const mine = rows.filter(r => r.chain === 'hedera:mainnet' && Number(r.time) <= asOf)
    const theirs = claim.rows.filter(r => r.chain === 'hedera:mainnet')
    const differ = differences(mine, theirs)
    return { verdict: differ ? VERDICTS.bad : VERDICTS.ok, detail: `${mine.length} rows from ${scope.hedera.join(', ')}; ${differ ? `${differ} differ from the server` : 'every row matches the server, duplicates included'}` }
  })

  const baseVerdict = await check('base', 'Base rows rebuilt from USDC transfer logs', async () => {
    if (scope.base.length) {
      const ledger = await loadLedger()
      for (const address of scope.base) {
        const transfers = (await readUsdcTransfers(address, BASE_GENESIS_BLOCK, baseClient)).filter(t => Number(t.time) <= asOf)
        rows.push(...baseRows({ address, transfers, ledger, isRelated: a => evmRoots.has(a.toLowerCase()) }))
      }
    }
    const mine = rows.filter(r => r.chain === 'eip155:8453' && Number(r.time) <= asOf)
    const theirs = claim.rows.filter(r => r.chain === 'eip155:8453')
    const differ = differences(mine, theirs)
    return { verdict: differ ? VERDICTS.bad : VERDICTS.ok, detail: `${mine.length} USDC transfers on Base; ${differ ? `${differ} differ from the server` : 'they match the server'}` }
  })

  const chainsUnavailable = hederaVerdict === VERDICTS.na || baseVerdict === VERDICTS.na
  // The server's claim is cached; compare only what had happened when it was computed.
  const inScope = rows.filter(r => Number(r.time) <= asOf)
  const sum = pred => inScope.filter(pred).reduce((a, r) => a + r.usd, 0)
  const totals = { revenueUsd: sum(r => r.kind === 'revenue'), costUsd: -sum(r => r.kind === 'cost') }
  totals.netUsd = totals.revenueUsd - totals.costUsd

  await check('totals', 'Revenue, cost and net income', async () => {
    if (chainsUnavailable) return { verdict: VERDICTS.na, detail: 'could not verify totals because chain data was unavailable' }
    const same = close(totals.revenueUsd, claim.totals.revenueUsd) && close(totals.costUsd, claim.totals.costUsd) && close(totals.netUsd, claim.totals.netUsd)
    return { verdict: same ? VERDICTS.ok : VERDICTS.bad, detail: `this browser: revenue ${usd(totals.revenueUsd)}, cost ${usd(totals.costUsd)}, net ${usd(totals.netUsd)}. Server: revenue ${usd(claim.totals.revenueUsd)}, cost ${usd(claim.totals.costUsd)}, net ${usd(claim.totals.netUsd)}` }
  })

  await check('solvency', 'Solvency verdict under the loss limit', async () => {
    if (chainsUnavailable) return { verdict: VERDICTS.na, detail: 'could not verify solvency because chain data was unavailable' }
    const v = evaluate({ rows: inScope, totals }, hederaAccounts.parent, fleetEvm.parent)
    const same = v.status === claim.verdict.status && close(v.netUsd, claim.verdict.netUsd ?? v.netUsd) && close(v.lossLimitUsd ?? 0, claim.verdict.lossLimitUsd ?? 0) && close(v.seedUsd ?? 0, claim.verdict.seedUsd ?? 0)
    return { verdict: same ? VERDICTS.ok : VERDICTS.bad, detail: solvencyDetail(v, claim.verdict.status) }
  })

  await check('lineage', 'Payers whose funding could not be read', async () => {
    if (hederaVerdict === VERDICTS.na) return { verdict: VERDICTS.na, detail: 'could not trace payers because Hedera data was unavailable' }
    if (!unverifiable.size) return { verdict: VERDICTS.ok, detail: 'every sale payer and outbound counterparty was traced to a verdict in this browser' }
    return { verdict: VERDICTS.reported, detail: `${[...unverifiable].join(', ')}: funding window not readable within the page budget; their payments are excluded from revenue` }
  })

  let ensStatus = null
  await check('ens-gate', `${name} is allowed to sell (agent-status on ENS)`, async () => {
    ensStatus = await ens.getEnsText({ name: normalize(name), key: 'agent-status' })
    return ensGateResult(ensStatus, claim.verdict.status)
  })

  return chainsUnavailable ? null : { scope, rows, inScope, totals, unverifiable, ensStatus }
}

// Builds a tampered claim by inflating revenue and net income, then recomputing the solvency verdict
// on the altered totals so both totals and solvency are tested against the browser's cached rows.
export function dishonestClaim(claim, cached, extraUsd = 1) {
  const totals = { ...claim.totals, revenueUsd: claim.totals.revenueUsd + extraUsd, netUsd: claim.totals.netUsd + extraUsd }
  const verdict = evaluate({ rows: cached.inScope, totals }, hederaAccounts.parent, fleetEvm.parent)
  return { ...claim, totals, verdict }
}

// Re-runs the claim checks against already-fetched chain rows with zero network requests.
export async function compareCached(label, claim, cached, onCheck) {
  const name = `${label}.${fleet.parent.name}`
  const { scope, rows, inScope, totals, unverifiable, ensStatus } = cached
  const asOf = Date.parse(claim.at) / 1000

  const sameScope = JSON.stringify(scope.hedera) === JSON.stringify(claim.scope.hedera) && scope.base.map(a => a.toLowerCase()).join() === claim.scope.base.map(a => a.toLowerCase()).join()
  onCheck('scope', {
    title: `${name} lists its accounts on ENS (ENSIP-28)`,
    verdict: sameScope && scope.hedera.length ? VERDICTS.ok : VERDICTS.bad,
    detail: `consent signatures verified in this browser: Hedera ${scope.hedera.join(', ') || 'none'}; Base ${scope.base.join(', ') || 'none'}`,
  })

  const hMine = rows.filter(r => r.chain === 'hedera:mainnet' && Number(r.time) <= asOf)
  const hDiff = differences(hMine, claim.rows.filter(r => r.chain === 'hedera:mainnet'))
  onCheck('hedera', {
    title: 'Hedera rows rebuilt from the mirror node',
    verdict: hDiff ? VERDICTS.bad : VERDICTS.ok,
    detail: `${hMine.length} rows from ${scope.hedera.join(', ')}; ${hDiff ? `${hDiff} differ from the server` : 'every row matches the server, duplicates included'}`,
  })

  const bMine = rows.filter(r => r.chain === 'eip155:8453' && Number(r.time) <= asOf)
  const bDiff = differences(bMine, claim.rows.filter(r => r.chain === 'eip155:8453'))
  onCheck('base', {
    title: 'Base rows rebuilt from USDC transfer logs',
    verdict: bDiff ? VERDICTS.bad : VERDICTS.ok,
    detail: `${bMine.length} USDC transfers on Base; ${bDiff ? `${bDiff} differ from the server` : 'they match the server'}`,
  })

  const sameTotals = close(totals.revenueUsd, claim.totals.revenueUsd) && close(totals.costUsd, claim.totals.costUsd) && close(totals.netUsd, claim.totals.netUsd)
  onCheck('totals', {
    title: 'Revenue, cost and net income',
    verdict: sameTotals ? VERDICTS.ok : VERDICTS.bad,
    detail: `this browser: revenue ${usd(totals.revenueUsd)}, cost ${usd(totals.costUsd)}, net ${usd(totals.netUsd)}. Server: revenue ${usd(claim.totals.revenueUsd)}, cost ${usd(claim.totals.costUsd)}, net ${usd(claim.totals.netUsd)}`,
  })

  const v = evaluate({ rows: inScope, totals }, hederaAccounts.parent, fleetEvm.parent)
  const sameSolvency = v.status === claim.verdict.status && close(v.netUsd, claim.verdict.netUsd ?? v.netUsd) && close(v.lossLimitUsd ?? 0, claim.verdict.lossLimitUsd ?? 0) && close(v.seedUsd ?? 0, claim.verdict.seedUsd ?? 0)
  onCheck('solvency', {
    title: 'Solvency verdict under the loss limit',
    verdict: sameSolvency ? VERDICTS.ok : VERDICTS.bad,
    detail: solvencyDetail(v, claim.verdict.status),
  })

  onCheck('lineage', {
    title: 'Payers whose funding could not be read',
    verdict: unverifiable.size ? VERDICTS.reported : VERDICTS.ok,
    detail: unverifiable.size
      ? `${[...unverifiable].join(', ')}: funding window not readable within the page budget; their payments are excluded from revenue`
      : 'every sale payer and outbound counterparty was traced to a verdict in this browser',
  })

  onCheck('ens-gate', {
    title: `${name} is allowed to sell (agent-status on ENS)`,
    ...ensGateResult(ensStatus, claim.verdict.status),
  })
}

export async function verifySpec(parentLedgerTopic, onCheck) {
  onCheck('spec', { title: 'The rules on this site are the rules anchored on Hedera', verdict: 'running' })
  try {
    const bytes = new Uint8Array(await (await fetch('/api/spec')).arrayBuffer())
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('')
    const anchors = (await ledgerOf(parentLedgerTopic)).filter(e => e.type === 'spec')
    const hit = anchors.find(a => a.sha256 === digest)
    onCheck('spec', {
      title: 'The rules on this site are the rules anchored on Hedera',
      verdict: hit ? VERDICTS.ok : VERDICTS.bad,
      detail: hit ? `sha256 ${digest.slice(0, 16)}… matches anchor #${hit.sequence} on the parent's ledger (commit ${hit.commit.slice(0, 7)})` : `sha256 ${digest.slice(0, 16)}… matches none of the ${anchors.length} anchors on the parent's ledger`,
    })
  } catch (e) {
    onCheck('spec', { title: 'The rules on this site are the rules anchored on Hedera', verdict: VERDICTS.na, detail: `could not run here: ${e.message}` })
  }
}

