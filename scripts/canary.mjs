// Provisioning and lifecycle runner for the labelled test agent (canary.institor.eth).
// Stages: key | account | ledger | ens | spend [N] | revive
// Every mutating stage is dry-run by default, requires --send to act, checks state first, and is safe to rerun.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { createPublicClient, createWalletClient, encodeAbiParameters, encodeFunctionData, http, keccak256, parseEventLogs, stringToHex, zeroAddress } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { sepolia } from 'viem/chains'
import { normalize } from 'viem/ens'
import { AccountId, Client, Hbar, TopicCreateTransaction, TransferTransaction } from '@hashgraph/sdk'
import { decodePaymentRequiredHeader } from '@x402/core/http'
import { SEPOLIA_RPC, SERVICE_URL, account, chains, ens, fleet, fleetEvm } from '../src/config.mjs'
import { accounts, balanceOf, client as hederaClient, privateKey } from '../src/hedera.mjs'
import { keyOf } from '../src/keys.mjs'
import { read as readLedger } from '../src/ledger.mjs'
import { booksOf } from '../src/books/fetch.mjs'
import { evaluate } from '../src/solvency.mjs'
import { RHIZO_ENDPOINT, RHIZO_MAX_TINYBARS, RHIZO_MODEL, askRhizo } from '../src/inference.mjs'
import { factoryAbi, registryAbi, resolverAbi, RESOLVER_ALL_ROLES, ROLE_SET_TEXT, SUBNAME_TOKEN_ROLES } from '../src/ens/abi.mjs'
import { agentCalls, dnsName, statusSetter } from '../src/ens/profile.mjs'

const STAGES = new Set(['key', 'account', 'ledger', 'ens', 'spend', 'revive'])
const CANARY_NAME = `canary.${fleet.parent.name}`
// 7 HBAR seed -> 0.70 HBAR loss limit, clearing Hedera's ~0.44 HBAR topic creation fee with room for
// ~4 real Rhizo HBAR inference calls (~0.068 HBAR each); ~6.25 HBAR sweeps back to parent at shutdown.
export const SEED_HBAR = 7
const YEAR = 31_536_000n
const RESOLVER_VERSION = 3n
const KEYS_FILE = new URL('../.keys/agents.json', import.meta.url)
const STATE_FILE = new URL('../deployments/canary.json', import.meta.url)
const SEPOLIA_STATE = new URL('../deployments/sepolia.json', import.meta.url)

export function parseCanaryArgs(argv) {
  const send = argv.includes('--send') || argv.includes('--execute')
  const pos = argv.filter(a => !a.startsWith('--'))
  const [stage, rawCount] = pos
  if (!stage || !STAGES.has(stage)) {
    throw new Error('usage: node scripts/canary.mjs <key|account|ledger|ens|spend [N]|revive> [--send]')
  }
  const count = stage === 'spend' && rawCount !== undefined ? Number(rawCount) : 5
  if (!Number.isInteger(count) || count < 1) throw new Error('spend count must be a positive integer')
  return { stage, send, count }
}

function revertReason(e) {
  let cur = e
  while (cur) {
    if (cur.name === 'ContractFunctionRevertedError' || cur.data?.errorName) {
      const name = cur.data?.errorName
      const args = Array.isArray(cur.data?.args) && cur.data.args.length ? `(${cur.data.args.join(', ')})` : ''
      return name ? `${name}${args}` : (cur.shortMessage ?? cur.message)
    }
    cur = cur.cause
  }
  if (/reverted/i.test(e?.shortMessage ?? '') || /reverted/i.test(e?.message ?? '')) return e.shortMessage ?? e.message
  return null
}

export async function simulateRevive({ resolver, canaryEvm, simulateContract }) {
  try {
    await simulateContract({
      address: resolver,
      abi: resolverAbi,
      functionName: 'setText',
      args: [dnsName(CANARY_NAME), 'agent-status', 'solvent'],
      account: canaryEvm,
    })
    return { allowed: true, reason: null }
  } catch (e) {
    const reason = revertReason(e)
    if (!reason) throw e
    return { allowed: false, reason }
  }
}

const readState = () => (existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {})
const saveState = next => {
  mkdirSync(new URL('../deployments/', import.meta.url), { recursive: true })
  writeFileSync(STATE_FILE, JSON.stringify(next, null, 2) + '\n')
}

const salt = (tag, id, version) =>
  BigInt(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: id.length === 42 ? 'address' : 'bytes32' }, { type: 'uint256' }], [keccak256(stringToHex(tag)), id, version])))

async function stageKey(send) {
  if (!existsSync(KEYS_FILE)) throw new Error('missing .keys/agents.json')
  const keys = JSON.parse(readFileSync(KEYS_FILE, 'utf8'))
  const state = readState()
  if (keys.canary) {
    console.log(`canary key already present: ${keys.canary.evmAddress}`)
    const evm = keys.canary.evmAddress.toLowerCase()
    if (state.evm !== evm) {
      if (!send) return console.log(`dry run: would record evm ${evm} in deployments/canary.json; pass --send to write`)
      saveState({ ...state, evm })
      console.log(`recorded evm ${evm} in deployments/canary.json`)
    }
    return
  }
  if (!send) {
    console.log('dry run: would generate canary key in .keys/agents.json and record its EVM address in deployments/canary.json; pass --send to execute')
    return
  }
  const pk = generatePrivateKey()
  const evmAddress = privateKeyToAccount(pk).address
  keys.canary = { privateKey: pk, evmAddress }
  writeFileSync(KEYS_FILE, JSON.stringify(keys, null, 2) + '\n', { mode: 0o600 })
  saveState({ ...state, evm: evmAddress.toLowerCase() })
  console.log(`canary key added: ${evmAddress}`)
}

async function stageAccount(send) {
  const state = readState()
  const evm = (state.evm ?? keyOf('canary').evmAddress).toLowerCase()
  const existing = await balanceOf(state.hedera ?? evm)
  if (existing) {
    console.log(`canary account already exists: ${existing.account} (${existing.hbar} HBAR)`)
    if (state.hedera !== existing.account || state.evm !== evm) {
      if (!send) return console.log(`dry run: would record ${existing.account} in deployments/canary.json; pass --send to write`)
      saveState({ ...state, evm, hedera: existing.account })
      console.log(`recorded ${existing.account} in deployments/canary.json`)
    }
    return
  }
  const parent = await balanceOf(accounts.parent)
  if (!parent) throw new Error(`could not read parent balance for ${accounts.parent}`)
  console.log(`parent ${accounts.parent}: ${parent.hbar} HBAR`)
  console.log(`canary -> ${evm} (new account): +${SEED_HBAR} HBAR`)
  if (SEED_HBAR > parent.hbar - 5) throw new Error('seed would leave the parent under 5 HBAR')
  if (!send) return console.log('dry run; pass --send to create account and transfer seed')

  const c = hederaClient('parent')
  let txId
  try {
    const tx = await new TransferTransaction()
      .addHbarTransfer(accounts.parent, new Hbar(-SEED_HBAR))
      .addHbarTransfer(AccountId.fromEvmAddress(0, 0, evm), new Hbar(SEED_HBAR))
      .execute(c)
    const receipt = await tx.getReceipt(c)
    txId = tx.transactionId.toString()
    console.log(`seed transfer: ${receipt.status} ${txId}`)
  } finally {
    c.close()
  }

  let created = null
  for (let i = 0; i < 15; i++) {
    created = await balanceOf(evm)
    if (created?.account) break
    await new Promise(r => setTimeout(r, 2000))
  }
  if (!created?.account) throw new Error(`account for ${evm} not indexed on mirror node yet; rerun stage account to record its id`)
  saveState({ ...state, evm, hedera: created.account })
  console.log(`canary account created: ${created.account} (${created.hbar} HBAR)`)
}

async function stageLedger(send) {
  const state = readState()
  if (!state.hedera) throw new Error('run stage account first so deployments/canary.json has hedera')
  if (state.ledger) {
    console.log(`canary ledger already exists: ${state.ledger}`)
    return
  }
  console.log(`canary ${state.hedera}: would create immutable HCS topic (no admin key, submit key = canary)`)
  if (!send) return console.log('dry run; pass --send to create HCS topic')

  const key = privateKey('canary')
  const c = Client.forMainnet().setOperator(AccountId.fromString(state.hedera), key)
  try {
    const tx = await new TopicCreateTransaction()
      .setTopicMemo(`institor test ledger: ${CANARY_NAME}`)
      .setSubmitKey(key.publicKey)
      .execute(c)
    const { topicId, status } = await tx.getReceipt(c)
    const id = topicId.toString()
    saveState({ ...state, ledger: id })
    console.log(`canary ledger created: ${status} ${id} (${tx.transactionId})`)
  } finally {
    c.close()
  }
}

export async function stageEns(send, deps = {}) {
  const getState = deps.readState ?? readState
  const writeState = deps.saveState ?? saveState
  const log = deps.log ?? console.log
  const state = getState()
  if (!state.evm) throw new Error('run stage key first so deployments/canary.json has evm')
  const subRegistry = deps.subRegistry ?? JSON.parse(readFileSync(SEPOLIA_STATE, 'utf8'))['subname registry']
  const client = deps.client ?? createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC, { timeout: 10_000, retryCount: 2 }) })
  const readParent = deps.readParentLedger ?? (() => readLedger('parent'))
  const statusResource = BigInt(keccak256(stringToHex('agent-status')))

  const registered = await client.readContract({ address: subRegistry, abi: registryAbi, functionName: 'getResolver', args: ['canary'] })
  const resolverAddr = state.resolver ?? (registered !== zeroAddress ? registered : null)
  const resolverCode = resolverAddr ? await client.getCode({ address: resolverAddr }) : null
  const hasResolver = Boolean(resolverCode && resolverCode !== '0x')
  const hasRole = hasResolver
    ? Boolean((await client.readContract({ address: resolverAddr, abi: resolverAbi, functionName: 'roles', args: [statusResource, state.evm] })) & ROLE_SET_TEXT)
    : false

  // Refuse ordinary provisioning once canary has been terminally shut down so reruns never restore a revoked role.
  const parentEntries = await readParent()
  const parentShutDown = parentEntries.some(e => e.type === 'shutdown' && e.agent === CANARY_NAME)
  const ensStatus = registered !== zeroAddress && typeof client.getEnsText === 'function'
    ? await client.getEnsText({ name: normalize(CANARY_NAME), key: 'agent-status' })
    : null
  const revokedAfterProvisioning = hasResolver && registered !== zeroAddress && !hasRole
  if (parentShutDown || ensStatus === 'insolvent' || revokedAfterProvisioning) {
    const why = parentShutDown ? 'parent ledger records shutdown' : ensStatus === 'insolvent' ? 'ENS agent-status is insolvent' : 'subname is registered with status role already revoked'
    throw new Error(`${CANARY_NAME} is terminally shut down (${why}); refusing to re-provision or regrant roles`)
  }

  log(`${CANARY_NAME}:`)
  log(`  resolver:  ${hasResolver ? resolverAddr : 'will deploy new PermissionedResolver proxy'}`)
  log(`  EAC role:  ${hasRole ? 'granted (agent-status only)' : 'will grant ROLE_SET_TEXT on agent-status only'}`)
  log(`  subname:   ${registered !== zeroAddress ? `registered (${registered})` : `will register under ${subRegistry}`}`)
  if (!send) return log('dry run; pass --send to deploy and register on Sepolia')

  const parent = (deps.parentAccount ?? (() => account(fleet.parent.key)))()
  const canary = (deps.canaryAccount ?? (() => account('canary')))()
  const wallet = deps.wallet ?? createWalletClient({ chain: sepolia, transport: http(SEPOLIA_RPC, { timeout: 10_000, retryCount: 2 }), account: parent })
  const sendTx = async (request, what) => {
    const hash = await wallet.writeContract(request)
    const receipt = await client.waitForTransactionReceipt({ hash })
    if (receipt.status !== 'success') throw new Error(`${what} reverted: ${hash}`)
    log(`  ${what}: ${hash}`)
    return receipt
  }

  let resolver = hasResolver ? resolverAddr : null
  if (!resolver) {
    const texts = {
      alias: 'Canary (test agent)',
      description: 'Test agent for live solvency shutdown verification: returns a timestamped ping while solvent, and 410 once shut down.',
      'agent-context': [
        '# Canary (test agent)',
        'Labelled test agent used to demonstrate live on-chain solvency shutdown by rule. Excluded from production fleet totals.',
        `Paid over x402: GET ${SERVICE_URL}/canary/ping costs 0.01 HBAR on Hedera mainnet while agent-status is "solvent", and returns 410 once shut down.`,
      ].join('\n'),
      'agent-status': 'solvent',
      'agent-endpoint[x402]': `${SERVICE_URL}/canary/ping`,
      'agent-endpoint[web]': SERVICE_URL,
    }
    const calls = await agentCalls({ name: CANARY_NAME, signer: canary, texts, owned: [chains.hedera] })
    const init = encodeFunctionData({ abi: resolverAbi, functionName: 'initialize', args: [[{ account: parent.address, roleBitmap: RESOLVER_ALL_ROLES }], calls] })
    const { request } = await client.simulateContract({
      address: ens.verifiableFactory,
      abi: factoryAbi,
      functionName: 'deployProxy',
      args: [ens.permissionedResolverImpl, salt('OwnedResolver', parent.address, RESOLVER_VERSION), init],
      account: parent,
    })
    const receipt = await sendTx(request, `${CANARY_NAME} resolver deployed`)
    const [ev] = parseEventLogs({ abi: factoryAbi, eventName: 'ProxyDeployed', logs: receipt.logs })
    resolver = ev.args.proxyAddress
    writeState({ ...state, resolver })
  }

  if (!((await client.readContract({ address: resolver, abi: resolverAbi, functionName: 'roles', args: [statusResource, canary.address] })) & ROLE_SET_TEXT)) {
    await sendTx({ address: resolver, abi: resolverAbi, functionName: 'grantSetterRoles', args: [statusSetter, canary.address] }, `${CANARY_NAME} grant agent-status role`)
  }

  if ((await client.readContract({ address: subRegistry, abi: registryAbi, functionName: 'getResolver', args: ['canary'] })) === zeroAddress) {
    const expiry = BigInt(Math.floor(Date.now() / 1000)) + YEAR
    await sendTx({ address: subRegistry, abi: registryAbi, functionName: 'register', args: ['canary', parent.address, zeroAddress, resolver, SUBNAME_TOKEN_ROLES, expiry] }, `register ${CANARY_NAME}`)
  }
}

async function stageSpend(count, send) {
  const state = readState()
  if (!state.hedera || !state.ledger || !state.resolver) throw new Error('run account, ledger and ens stages before spend')
  const books = await booksOf('canary')
  const verdict = evaluate(books, accounts.parent, fleetEvm.parent)
  console.log(`canary books: ${verdict.status} (net $${verdict.netUsd.toFixed(6)}, limit $${(verdict.lossLimitUsd ?? 0).toFixed(6)}, headroom $${(verdict.headroomUsd ?? 0).toFixed(6)})`)
  if (verdict.status === 'insolvent') {
    console.log('canary is already insolvent; skipping spend')
    return
  }

  const probe = await fetch(RHIZO_ENDPOINT, {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: RHIZO_MODEL, max_tokens: 32, messages: [{ role: 'user', content: 'Say ok.' }] }),
  })
  const reqHeader = probe.headers.get('payment-required')
  const offer = reqHeader ? decodePaymentRequiredHeader(reqHeader).accepts.find(a => a.network === 'hedera:mainnet' && a.asset === '0.0.0') : null
  if (!offer) throw new Error(`could not read Rhizo HBAR offer (status ${probe.status})`)
  const eachHbar = Number(offer.amount) / 1e8
  console.log(`Rhizo quote: ${offer.amount} tinybars (${eachHbar.toFixed(6)} HBAR) each; up to ${count} calls (~${(eachHbar * count).toFixed(4)} HBAR)`)
  if (BigInt(offer.amount) > RHIZO_MAX_TINYBARS) throw new Error(`Rhizo quote ${offer.amount} exceeds cap ${RHIZO_MAX_TINYBARS}`)
  if (!send) return console.log('dry run; pass --send to make Rhizo inference purchases from canary')

  const agent = { key: 'canary', label: 'canary' }
  for (let i = 1; i <= count; i++) {
    const res = await askRhizo(agent, `Reply in five words confirming test call ${i}.`, { maxTokens: 32, hederaAccount: state.hedera })
    const rec = await res.record()
    console.log(`  call ${i}/${count}: tx ${res.cost.tx}, ledger #${rec.sequence}, answer "${res.text.trim()}"`)
    await new Promise(r => setTimeout(r, 4000))
    const latest = evaluate(await booksOf('canary'), accounts.parent, fleetEvm.parent)
    console.log(`  verdict now: ${latest.status} (net $${latest.netUsd.toFixed(6)}, headroom $${(latest.headroomUsd ?? 0).toFixed(6)})`)
    if (latest.status === 'insolvent') {
      console.log('loss limit crossed; stopping spend early')
      break
    }
  }
}

async function stageRevive() {
  const state = readState()
  if (!state.evm) throw new Error('deployments/canary.json missing evm')
  const client = createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC, { timeout: 10_000, retryCount: 2 }) })
  const resolver = state.resolver ?? (await client.getEnsResolver({ name: normalize(CANARY_NAME) }))
  const status = await client.getEnsText({ name: normalize(CANARY_NAME), key: 'agent-status' })
  console.log(`${CANARY_NAME}: resolver ${resolver}, current agent-status "${status}"`)
  const res = await simulateRevive({ resolver, canaryEvm: state.evm, simulateContract: args => client.simulateContract(args) })
  if (res.allowed) console.log('revive simulation: ALLOWED (agent still holds ROLE_SET_TEXT; run reaper --execute first)')
  else console.log(`revive simulation: REFUSED (${res.reason})`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { stage, send, count } = parseCanaryArgs(process.argv.slice(2))
  if (stage === 'key') await stageKey(send)
  else if (stage === 'account') await stageAccount(send)
  else if (stage === 'ledger') await stageLedger(send)
  else if (stage === 'ens') await stageEns(send)
  else if (stage === 'spend') await stageSpend(count, send)
  else if (stage === 'revive') await stageRevive()
}
