// Recomputes every agent's books from public data, applies the solvency rule, posts a verdict to the
// parent's ledger, and shuts down any insolvent agent. Dry run by default; --execute acts.
//
// Shutdown order (docs/SPEC.md): revoke the agent's ENS record permission, clear its endpoints and
// mark it insolvent, sweep its balances to the parent, then post the final statement.
import { createPublicClient, createWalletClient, encodeFunctionData, http, keccak256, stringToHex } from 'viem'
import { sepolia } from 'viem/chains'
import { AccountBalanceQuery, Hbar, TransferTransaction } from '@hashgraph/sdk'
import { SEPOLIA_RPC, account, fleet, fleetEvm } from '../src/config.mjs'
import { accounts, client as hederaClient } from '../src/hedera.mjs'
import { append, read } from '../src/ledger.mjs'
import { booksOf } from '../src/books/fetch.mjs'
import { evaluate } from '../src/solvency.mjs'
import { resolverAbi, ROLE_SET_TEXT } from '../src/ens/abi.mjs'
import { dnsName } from '../src/ens/profile.mjs'
import { transferUsdc, usdcBalance } from '../src/base-transfer.mjs'
import { withEnsV2 } from '../src/ens/resolve.mjs'

const execute = process.argv.includes('--execute')
const parentLedger = { key: fleet.parent.key, label: 'parent' }
const ENDPOINT_KEYS = ['agent-endpoint[x402]', 'agent-endpoint[web]']
const HEDERA_FEE_RESERVE = new Hbar(0.01)
const sepoliaClient = withEnsV2(createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC) }))
const usd = x => (typeof x === 'number' ? x.toFixed(6) : 'n/a')

// Moves everything the agent still holds to the parent. Safe to repeat: it only moves what is there.
async function sweep(agent) {
  const name = `${agent.label}.${fleet.parent.name}`
  const signer = account(agent.key)
  const parent = account(fleet.parent.key)
  const record = {}
  const c = hederaClient(agent.key)
  try {
    const { hbars } = await new AccountBalanceQuery().setAccountId(accounts[agent.key]).execute(c)
    const sweep = hbars.toTinybars().subtract(HEDERA_FEE_RESERVE.toTinybars())
    if (sweep.greaterThan(0)) {
      const tx = await new TransferTransaction()
        .addHbarTransfer(accounts[agent.key], Hbar.fromTinybars(sweep.negate()))
        .addHbarTransfer(accounts[fleet.parent.key], Hbar.fromTinybars(sweep))
        .execute(c)
      await tx.getReceipt(c)
      record.hederaSweep = tx.transactionId.toString()
    }
  } finally {
    c.close()
  }

  const usdcLeft = await usdcBalance(signer.address)
  if (usdcLeft > 0n) record.baseSweep = await transferUsdc(signer, parent.address, usdcLeft, { port: 8789, memo: `Sweep of ${name} to the parent` })
  return record
}

async function shutdown(agent, verdict) {
  const name = `${agent.label}.${fleet.parent.name}`
  const signer = account(agent.key)
  const parent = account(fleet.parent.key)
  const wallet = createWalletClient({ chain: sepolia, transport: http(SEPOLIA_RPC), account: parent })
  const resolver = await sepoliaClient.getEnsResolver({ name })
  const statusResource = BigInt(keccak256(stringToHex('agent-status')))
  const record = {}

  const write = async (functionName, args) => {
    const hash = await wallet.writeContract({ address: resolver, abi: resolverAbi, functionName, args })
    const receipt = await sepoliaClient.waitForTransactionReceipt({ hash })
    if (receipt.status !== 'success') throw new Error(`${functionName} reverted: ${hash}`)
    return hash
  }

  if ((await sepoliaClient.readContract({ address: resolver, abi: resolverAbi, functionName: 'roles', args: [statusResource, signer.address] })) & ROLE_SET_TEXT)
    record.revoke = await write('revokeRoles', [statusResource, ROLE_SET_TEXT, signer.address])
  record.records = await write('multicall', [[
    encodeFunctionData({ abi: resolverAbi, functionName: 'setText', args: [dnsName(name), 'agent-status', 'insolvent'] }),
    ...ENDPOINT_KEYS.map(key => encodeFunctionData({ abi: resolverAbi, functionName: 'setText', args: [dnsName(name), key, ''] })),
  ]])

  Object.assign(record, await sweep(agent))

  return append(parentLedger, {
    type: 'shutdown',
    agent: name,
    net_usd: usd(verdict.netUsd),
    loss_limit_usd: usd(verdict.lossLimitUsd),
    ens: [record.revoke, record.records].filter(Boolean),
    hedera_sweep: record.hederaSweep ?? null,
    base_sweep: record.baseSweep ?? null,
  })
}

// A shutdown is finished only once its statement is on the parent's ledger; until then each run resumes
// it (every step checks state first). After that, runs only sweep anything that arrived late.
const finished = new Set((await read('parent')).filter(e => e.type === 'shutdown').map(e => e.agent))

for (const agent of fleet.agents) {
  const name = `${agent.label}.${fleet.parent.name}`
  try {
    const books = await booksOf(agent.label)
    const verdict = evaluate(books, accounts[fleet.parent.key], fleetEvm.parent)
    const status = await sepoliaClient.getEnsText({ name, key: 'agent-status' })
    console.log(`${name}: ${verdict.status} (net ${usd(verdict.netUsd)}, limit ${usd(verdict.lossLimitUsd)}, headroom ${usd(verdict.headroomUsd)}); ENS status ${status}`)
    if (!execute || verdict.status === 'unseeded') continue

    if (status !== 'insolvent')
      await append(parentLedger, {
        type: 'verdict',
        agent: name,
        status: verdict.status,
        net_usd: usd(verdict.netUsd),
        loss_limit_usd: usd(verdict.lossLimitUsd),
        headroom_usd: usd(verdict.headroomUsd),
      })
    if (verdict.status !== 'insolvent' && status !== 'insolvent') continue

    if (!finished.has(name)) console.log(`${name}: shut down`, await shutdown(agent, verdict))
    else {
      const late = await sweep(agent)
      if (late.hederaSweep || late.baseSweep) console.log(`${name}: late sweep`, await append(parentLedger, { type: 'sweep', agent: name, hedera_sweep: late.hederaSweep ?? null, base_sweep: late.baseSweep ?? null }))
    }
  } catch (e) {
    console.error(`${name}: ${e.message}`)
    process.exitCode = 1
  }
}
if (!execute) console.log('dry run; pass --execute to post verdicts and shut down insolvent agents')
