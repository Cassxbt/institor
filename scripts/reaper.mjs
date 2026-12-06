// Recomputes every agent's books from public data, applies the solvency rule, posts a verdict to the
// parent's ledger, and shuts down any insolvent agent. Dry run by default; --execute (or --send) acts.
//
// Shutdown order (docs/SPEC.md): one atomic ENS multicall (revoke agent-status role, mark insolvent,
// clear endpoints), sweep Hedera HBAR + HTS tokens and Base USDC (when in scope) to the parent, then
// post the final statement. Partial sweeps are recorded so retries resume without losing tx ids.
import { pathToFileURL } from 'node:url'
import { createPublicClient, createWalletClient, encodeFunctionData, http, keccak256, stringToHex } from 'viem'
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
const usd = x => (typeof x === 'number' ? x.toFixed(6) : 'n/a')
const dedupeTokenSweeps = list => [...new Map(list.map(t => [t.tx, t])).values()]

function defaultEns() {
  const client = createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC, { timeout: 10_000, retryCount: 2 }) })
  return {
    getResolver: name => client.getEnsResolver({ name: normalize(name) }),
    readRoles: (resolver, resource, addr) => client.readContract({ address: resolver, abi: resolverAbi, functionName: 'roles', args: [resource, addr] }),
    readText: (name, key) => client.getEnsText({ name: normalize(name), key }),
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
  const c = openClient()
  try {
    const tokenSweeps = []
    for (const { tokenId, balance } of tokens) {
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
        log(`  HTS sweep skipped for ${tokenId}: ${e.message}`)
      }
    }
    if (tokenSweeps.length) record.tokenSweeps = tokenSweeps

    const reserve = HBAR_FEE_RESERVE + BigInt(tokenSweeps.length) * HTS_SWEEP_FEE_RESERVE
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
        e.partialHedera = record
        throw e
      }
    }
  } finally {
    c.close()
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

async function shutdown(agent, verdict, hasBase, parentEntries, { ens, sweepHedera, sweepBase, appendParent, evmOf, log }) {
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
  const allEns = [...new Set([...prior.ens, ...(ensTx ? [ensTx] : [])])]

  let hedera
  try {
    hedera = await sweepHedera(agent, log)
  } catch (e) {
    // Persist ENS multicall and any completed HTS sweeps before failing so retries never drop them.
    const partialTokens = dedupeTokenSweeps([...prior.tokenSweeps, ...(e.partialHedera?.tokenSweeps ?? [])])
    if (ensTx || e.partialHedera?.tokenSweeps?.length) {
      await appendParent({
        type: 'sweep',
        agent: name,
        partial: true,
        ens: allEns,
        hedera_sweep: prior.hederaSweep ?? null,
        ...(partialTokens.length && { token_sweeps: partialTokens }),
      })
    }
    throw e
  }

  const hederaSweep = hedera.hederaSweep ?? prior.hederaSweep ?? null
  const tokenSweeps = dedupeTokenSweeps([...prior.tokenSweeps, ...(hedera.tokenSweeps ?? [])])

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
        })
      }
      throw e
    }
  }

  const baseSweep = base.baseSweep ?? prior.baseSweep ?? null
  return appendParent({
    type: 'shutdown',
    agent: name,
    net_usd: usd(verdict.netUsd),
    loss_limit_usd: usd(verdict.lossLimitUsd),
    ens: allEns,
    hedera_sweep: hederaSweep,
    ...(tokenSweeps.length && { token_sweeps: tokenSweeps }),
    base_sweep: baseSweep,
  })
}

// A shutdown is finished only once its statement is on the parent's ledger; until then each run resumes
// it (every step checks state first). After that, runs only sweep anything that arrived late.
export async function runReaper({
  execute = false,
  agents = [...fleet.agents, ...activeTestAgents()],
  parentHedera = accounts[fleet.parent.key],
  parentEvm = fleetEvm.parent,
  evmOf = a => fleetEvm[a.key] ?? account(a.key).address,
  booksOf = defaultBooksOf,
  readParentLedger = () => read('parent'),
  appendParent = entry => append(parentLedger, entry),
  ens = defaultEns(),
  sweepHedera = sweepHederaAccount,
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
        const stmt = await shutdown(agent, verdict, hasBase, parentEntries, { ens, sweepHedera, sweepBase, appendParent, evmOf, log })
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
  const { errors } = await runReaper({ execute })
  if (errors.length) process.exitCode = 1
}
