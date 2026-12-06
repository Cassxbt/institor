// Recomputes every agent's books from public data, applies the solvency rule, posts a verdict to the
// parent's ledger, and shuts down any insolvent agent. Dry run by default; --execute (or --send) acts.
//
// Shutdown order (docs/SPEC.md): one atomic ENS multicall (revoke agent-status role, mark insolvent,
// clear endpoints), sweep Hedera HBAR + HTS tokens and Base USDC (when in scope) to the parent, then
// post the final statement. Partial sweeps are recorded so retries resume without losing tx ids.
import { pathToFileURL } from 'node:url'
import { createPublicClient, createWalletClient, decodeAbiParameters, encodeFunctionData, http, keccak256, stringToHex } from 'viem'
import { sepolia } from 'viem/chains'
import { normalize } from 'viem/ens'
import { Hbar, TransferTransaction } from '@hashgraph/sdk'
import { SEPOLIA_RPC, account, activeTestAgents, fleet, fleetEvm } from '../src/config.mjs'
import { accounts, client as hederaClient, mirror } from '../src/hedera.mjs'
import { append, read } from '../src/ledger.mjs'
import { booksOf as defaultBooksOf } from '../src/books/fetch.mjs'
import { evaluate } from '../src/solvency.mjs'
import { resolverAbi, ROLE_SET_TEXT } from '../src/ens/abi.mjs'
import { dnsName } from '../src/ens/profile.mjs'
import { transferUsdc, usdcBalance } from '../src/base-transfer.mjs'

const parentLedger = { key: fleet.parent.key, label: 'parent' }
const ENDPOINT_KEYS = ['agent-endpoint[x402]', 'agent-endpoint[web]']
const HBAR_FEE_RESERVE = 1_000_000n
const HTS_SWEEP_FEE_RESERVE = 3_000_000n
const TEXT_CHANGED_TOPIC = '0x14cf4389d9a790cb32a054e033d7e3d3b78119dee4fea3c0983aac1db3f54015'
const STATUS_RESOURCE_HEX = keccak256(stringToHex('agent-status'))
const ENS_LOG_LOOKBACK_BLOCKS = 10_000n
const PERMANENT_TOKEN_ERRORS = /\b(ACCOUNT_FROZEN_FOR_TOKEN|ACCOUNT_KYC_NOT_GRANTED_FOR_TOKEN|TOKEN_WAS_DELETED|TOKEN_IS_PAUSED|ACCOUNT_DELETED)\b/i
const usd = x => (typeof x === 'number' ? x.toFixed(6) : 'n/a')
const dedupeTokenSweeps = list => [...new Map(list.map(t => [t.tx, t])).values()]

function defaultEns() {
  const client = createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC, { timeout: 10_000, retryCount: 2 }) })
  return {
    getResolver: name => client.getEnsResolver({ name: normalize(name) }),
    readRoles: (resolver, resource, addr) => client.readContract({ address: resolver, abi: resolverAbi, functionName: 'roles', args: [resource, addr] }),
    readText: (name, key) => client.getEnsText({ name: normalize(name), key }),
    findShutdownTxs: async resolver => {
      const head = await client.getBlockNumber()
      const fromBlock = head > ENS_LOG_LOOKBACK_BLOCKS ? head - ENS_LOG_LOOKBACK_BLOCKS : 0n
      const logs = await client.getLogs({ address: resolver, fromBlock, toBlock: head })
      const txs = []
      for (const l of logs) {
        if (l.topics[0] !== TEXT_CHANGED_TOPIC || l.topics[2] !== STATUS_RESOURCE_HEX) continue
        try {
          const [key, value] = decodeAbiParameters([{ type: 'string' }, { type: 'string' }], l.data)
          if (key === 'agent-status' && value === 'insolvent') txs.push(l.transactionHash)
        } catch {}
      }
      return [...new Set(txs)]
    },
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

// Reconstructs outbound sweep receipts from already-loaded public chain rows when a prior run
// lost its HCS checkpoint during an outage.
export function reconcileSweepsFromBooks(books, parentHedera, parentEvm) {
  const rows = books?.rows ?? []
  const hederaOut = rows.filter(r => r.chain === 'hedera:mainnet' && r.kind === 'intercompany' && r.counterparty === parentHedera && BigInt(r.amount) < 0n)
  const hbarRow = hederaOut.filter(r => r.asset === 'HBAR').at(-1)
  const tokenSweeps = dedupeTokenSweeps(
    hederaOut
      .filter(r => r.asset !== 'HBAR')
      .map(r => ({ token: r.asset, amount: (-BigInt(r.amount)).toString(), tx: r.tx })),
  )
  const baseRow = parentEvm
    ? rows.filter(r => r.chain === 'eip155:8453' && r.kind === 'intercompany' && r.counterparty?.toLowerCase() === parentEvm.toLowerCase() && BigInt(r.amount) < 0n).at(-1)
    : null
  return { hederaSweep: hbarRow?.tx ?? null, tokenSweeps, baseSweep: baseRow?.tx ?? null }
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
      if (bal > 0n) tokens.push({ tokenId: t.token_id, balance: bal })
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
        failedTokens.push({ token: tokenId, amount: balance.toString(), reason: e.message, recoverable })
        log(`  HTS sweep failed for ${tokenId} (${recoverable ? 'recoverable' : 'restricted'}): ${e.message}`)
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
  const ens = [...new Set(partials.flatMap(e => (Array.isArray(e.ens) ? e.ens : [])))]
  const hederaSweep = partials.map(e => e.hedera_sweep).find(Boolean) ?? null
  const tokenSweeps = partials.flatMap(e => (Array.isArray(e.token_sweeps) ? e.token_sweeps : []))
  const baseSweep = partials.map(e => e.base_sweep).find(Boolean) ?? null
  return { ens, hederaSweep, tokenSweeps, baseSweep }
}

async function shutdown(agent, books, verdict, hasBase, parentEntries, { ens, sweepHedera, sweepBase, appendParent, readParentLedger, evmOf, parentHedera, parentEvm, log }) {
  const name = `${agent.label}.${fleet.parent.name}`
  const agentEvm = evmOf(agent)
  const resolver = await ens.getResolver(name)
  const statusResource = BigInt(keccak256(stringToHex('agent-status')))
  const prior = priorProgress(parentEntries, name)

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
  let allEns = [...new Set([...prior.ens, ...(ensTx ? [ensTx] : [])])]
  if (!calls.length && !allEns.length && ens.findShutdownTxs) {
    const found = await ens.findShutdownTxs(resolver).catch(() => [])
    allEns = [...new Set([...allEns, ...found])]
  }

  let hedera
  try {
    hedera = await sweepHedera(agent, log)
  } catch (e) {
    // Persist ENS multicall, completed sweeps, and explicit failed tokens before failing so retries never lose them.
    const partialTokens = dedupeTokenSweeps([...prior.tokenSweeps, ...(e.partialHedera?.tokenSweeps ?? [])])
    const partialHbar = e.partialHedera?.hederaSweep ?? prior.hederaSweep ?? null
    const failedTokens = e.partialHedera?.failedTokens ?? []
    if (ensTx || e.partialHedera?.hederaSweep || e.partialHedera?.tokenSweeps?.length || failedTokens.length) {
      await appendParent({
        type: 'sweep',
        agent: name,
        partial: true,
        ens: allEns,
        hedera_sweep: partialHbar,
        ...(partialTokens.length && { token_sweeps: partialTokens }),
        ...(failedTokens.length && { failed_tokens: failedTokens }),
      }).catch(() => {})
    }
    throw e
  }

  const reconciled = reconcileSweepsFromBooks(books, parentHedera, parentEvm)
  const hederaSweep = hedera.hederaSweep ?? prior.hederaSweep ?? reconciled.hederaSweep ?? null
  const tokenSweeps = dedupeTokenSweeps([...prior.tokenSweeps, ...(hedera.tokenSweeps ?? []), ...reconciled.tokenSweeps])
  const restrictedTokens = hedera.restrictedTokens ?? []

  let base = {}
  if (hasBase) {
    try {
      base = await sweepBase(agent)
    } catch (e) {
      // Persist completed ENS + Hedera sweep receipts before failing so the next retry never loses them.
      if (ensTx || hedera.hederaSweep || hedera.tokenSweeps?.length) {
        await appendParent({
          type: 'sweep',
          agent: name,
          partial: true,
          ens: allEns,
          hedera_sweep: hederaSweep,
          ...(tokenSweeps.length && { token_sweeps: tokenSweeps }),
          ...(restrictedTokens.length && { restricted_tokens: restrictedTokens }),
        }).catch(() => {})
      }
      throw e
    }
  }

  const baseSweep = base.baseSweep ?? prior.baseSweep ?? (hasBase ? reconciled.baseSweep : null) ?? null
  const statement = {
    type: 'shutdown',
    agent: name,
    net_usd: usd(verdict.netUsd),
    loss_limit_usd: usd(verdict.lossLimitUsd),
    ens: allEns,
    hedera_sweep: hederaSweep,
    ...(tokenSweeps.length && { token_sweeps: tokenSweeps }),
    ...(restrictedTokens.length && { restricted_tokens: restrictedTokens }),
    base_sweep: baseSweep,
  }
  try {
    return await appendParent(statement)
  } catch (e) {
    // Distinguish a lost response after HCS consensus from an actual outage so retries never duplicate shutdown.
    const latest = await readParentLedger().catch(() => [])
    const committed = latest.find(entry => entry.type === 'shutdown' && entry.agent === name)
    if (committed) return committed
    if (allEns.length || hederaSweep || tokenSweeps.length || baseSweep) {
      await appendParent({
        type: 'sweep',
        agent: name,
        partial: true,
        ens: allEns,
        hedera_sweep: hederaSweep,
        ...(tokenSweeps.length && { token_sweeps: tokenSweeps }),
        ...(restrictedTokens.length && { restricted_tokens: restrictedTokens }),
        ...(baseSweep && { base_sweep: baseSweep }),
      }).catch(() => {})
    }
    throw e
  }
}

// A shutdown is finished only once its statement is on the parent's ledger; until then each run resumes
// it (every step checks state first). After that, runs only sweep anything that arrived late.
export async function runReaper({
  execute = false,
  allowRestricted = false,
  agents = [...fleet.agents, ...activeTestAgents()],
  parentHedera = accounts[fleet.parent.key],
  parentEvm = fleetEvm.parent,
  evmOf = a => fleetEvm[a.key] ?? account(a.key).address,
  booksOf = defaultBooksOf,
  readParentLedger = () => read('parent'),
  appendParent = entry => append(parentLedger, entry),
  ens = defaultEns(),
  sweepHedera = (agent, log) => sweepHederaAccount(agent, log, { allowRestricted }),
  sweepBase = defaultSweepBase,
  log = console.log,
  error = console.error,
} = {}) {
  const parentEntries = await readParentLedger()
  const finished = new Set(parentEntries.filter(e => e.type === 'shutdown').map(e => e.agent))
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

      if (status !== 'insolvent')
        await appendParent({
          type: 'verdict',
          agent: name,
          status: verdict.status,
          net_usd: usd(verdict.netUsd),
          loss_limit_usd: usd(verdict.lossLimitUsd),
          headroom_usd: usd(verdict.headroomUsd),
        })
      if (verdict.status !== 'insolvent' && status !== 'insolvent') continue

      if (!finished.has(name)) {
        const stmt = await shutdown(agent, books, verdict, hasBase, parentEntries, { ens, sweepHedera, sweepBase, appendParent, readParentLedger, evmOf, parentHedera, parentEvm, log })
        log(`${name}: shut down`, stmt)
      } else {
        const hedera = await sweepHedera(agent, log)
        const base = hasBase ? await sweepBase(agent) : {}
        if (hedera.hederaSweep || hedera.tokenSweeps?.length || base.baseSweep) {
          log(`${name}: late sweep`, await appendParent({
            type: 'sweep',
            agent: name,
            hedera_sweep: hedera.hederaSweep ?? null,
            ...(hedera.tokenSweeps?.length && { token_sweeps: hedera.tokenSweeps }),
            base_sweep: base.baseSweep ?? null,
          }))
        }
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
