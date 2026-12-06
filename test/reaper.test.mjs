import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeFunctionData } from 'viem'
import { runReaper, sweepHederaAccount, reconcileSweepsFromBooks, logicalParentLedger, findShutdownTxsInChunks, insolvencyBoundary } from '../scripts/reaper.mjs'
import { resolverAbi, ROLE_SET_TEXT } from '../src/ens/abi.mjs'

const PARENT_HEDERA = '0.0.10977549'
const PARENT_EVM = '0xba9471bd0ead852afd9c573f656645df24c1f46a'
const CANARY_EVM = '0x1111111111111111111111111111111111111111'

function fakeEns({ roleBit = ROLE_SET_TEXT, status = 'solvent', endpoints = { 'agent-endpoint[x402]': 'https://example.com/canary/ping', 'agent-endpoint[web]': 'https://example.com' } } = {}) {
  const state = { roleBit, status, endpoints: { ...endpoints } }
  const multicalls = []
  return {
    state,
    multicalls,
    getResolver: async () => '0x2222222222222222222222222222222222222222',
    readRoles: async () => state.roleBit,
    readText: async (_name, key) => (key === 'agent-status' ? state.status : state.endpoints[key] ?? ''),
    sendMulticall: async (_resolver, calls) => {
      multicalls.push(calls)
      for (const data of calls) {
        const { functionName, args } = decodeFunctionData({ abi: resolverAbi, data })
        if (functionName === 'revokeRoles') state.roleBit = 0n
        if (functionName === 'setText') {
          const [, key, val] = args
          if (key === 'agent-status') state.status = val
          else state.endpoints[key] = val
        }
      }
      return `0xens${multicalls.length}`
    },
  }
}

test('reaper shuts down an insolvent test agent with no Base scope in one atomic multicall', async () => {
  const ens = fakeEns()
  const parentEntries = []
  let baseSweeps = 0
  let hederaSweeps = 0

  const canary = { key: 'canary', label: 'canary', test: true }
  const insolventBooks = {
    scope: { hedera: ['0.0.9990001'], base: [] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, amount: 300_000_000n, usd: 0.15, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', amount: -50_000_000n, usd: -0.025, tx: 'spend', time: '20' },
    ],
    totals: { revenueUsd: 0, costUsd: 0.025, netUsd: -0.025 },
  }

  await runReaper({
    execute: true,
    agents: [canary],
    parentHedera: PARENT_HEDERA,
    parentEvm: PARENT_EVM,
    evmOf: () => CANARY_EVM,
    booksOf: async () => insolventBooks,
    readParentLedger: async () => [...parentEntries],
    appendParent: async entry => (parentEntries.push(entry), entry),
    ens,
    sweepHedera: async () => {
      hederaSweeps++
      return { hederaSweep: '0.0.9990001@1796521000.000000001', tokenSweeps: [{ token: '0.0.456858', amount: '1000', tx: '0.0.9990001@1796521001.000000001' }] }
    },
    sweepBase: async () => {
      baseSweeps++
      return { baseSweep: '0xbase' }
    },
    log: () => {},
  })

  // One single atomic multicall containing revokeRoles + setText(agent-status, insolvent) + clearing both endpoints.
  assert.equal(ens.multicalls.length, 1)
  const fns = ens.multicalls[0].map(d => decodeFunctionData({ abi: resolverAbi, data: d }).functionName)
  assert.deepEqual(fns, ['revokeRoles', 'setText', 'setText', 'setText'])
  assert.equal(ens.state.roleBit, 0n)
  assert.equal(ens.state.status, 'insolvent')
  assert.equal(ens.state.endpoints['agent-endpoint[x402]'], '')
  assert.equal(ens.state.endpoints['agent-endpoint[web]'], '')
  assert.equal(hederaSweeps, 1)
  assert.equal(baseSweeps, 0)

  const shutdown = parentEntries.find(e => e.type === 'shutdown')
  assert.ok(shutdown)
  assert.equal(shutdown.agent, 'canary.institor.eth')
  assert.deepEqual(shutdown.ens, ['0xens1'])
  assert.equal(shutdown.hedera_sweep, '0.0.9990001@1796521000.000000001')
  assert.equal(shutdown.token_sweeps.length, 1)
  assert.equal(shutdown.base_sweep, null)
})

test('rerun after partial Base sweep failure preserves Hedera sweep tx and skips finished ENS and Hedera steps', async () => {
  const ens = fakeEns()
  const parentEntries = []
  let hbarLeft = 200_000_000n
  let hederaCalls = 0
  let baseAttempt = 0

  const agent = { key: 'agent-b', label: 'censor' }
  const insolventBooks = {
    scope: { hedera: ['0.0.10977857'], base: ['0x690932b5ec8c7a6078e3d106a1f90d3742b0b788'] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, amount: 300_000_000n, usd: 0.15, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', amount: -50_000_000n, usd: -0.025, tx: 'spend', time: '20' },
    ],
    totals: { revenueUsd: 0, costUsd: 0.025, netUsd: -0.025 },
  }

  const runOnce = () => runReaper({
    execute: true,
    agents: [agent],
    parentHedera: PARENT_HEDERA,
    parentEvm: PARENT_EVM,
    evmOf: () => '0x690932b5ec8c7a6078e3d106a1f90d3742b0b788',
    booksOf: async () => insolventBooks,
    readParentLedger: async () => [...parentEntries],
    appendParent: async entry => (parentEntries.push(entry), entry),
    ens,
    sweepHedera: async () => {
      if (hbarLeft <= 1_000_000n) return {}
      hederaCalls++
      hbarLeft = 1_000_000n
      return { hederaSweep: '0.0.10977857@1796522000.000000001' }
    },
    sweepBase: async () => {
      baseAttempt++
      if (baseAttempt === 1) throw new Error('facilitator timeout')
      return { baseSweep: '0xbase_sweep_2' }
    },
    log: () => {},
    error: () => {},
  })

  // First run: ENS + Hedera succeed, Base throws -> partial sweep saved, shutdown not yet finished.
  const first = await runOnce()
  assert.equal(first.errors.length, 1)
  assert.equal(ens.multicalls.length, 1)
  assert.equal(hederaCalls, 1)
  assert.equal(parentEntries.some(e => e.type === 'shutdown'), false)

  // Second run: ENS already done (0 calls), Hedera already drained (0 calls), Base succeeds -> final shutdown preserves prior ENS and Hedera tx IDs.
  const second = await runOnce()
  assert.equal(second.errors.length, 0)
  assert.equal(ens.multicalls.length, 1)
  assert.equal(hederaCalls, 1)
  assert.equal(baseAttempt, 2)

  const shutdown = parentEntries.find(e => e.type === 'shutdown')
  assert.ok(shutdown)
  assert.deepEqual(shutdown.ens, ['0xens1'])
  assert.equal(shutdown.hedera_sweep, '0.0.10977857@1796522000.000000001')
  assert.equal(shutdown.base_sweep, '0xbase_sweep_2')
})

test('reaper workflow restricts permissions, pins actions to commit SHAs, and skips npm lifecycle scripts', () => {
  const yml = readFileSync(new URL('../.github/workflows/reaper.yml', import.meta.url), 'utf8')
  assert.match(yml, /^permissions:\s*\n\s+contents:\s*read\b/m)
  const uses = [...yml.matchAll(/uses:\s*([^\s#]+)/g)].map(m => m[1])
  assert.ok(uses.length >= 2, 'expected at least two GitHub Actions uses lines')
  for (const ref of uses) assert.match(ref, /^[^@]+@[0-9a-f]{40}$/, `action not pinned to full commit SHA: ${ref}`)
  assert.match(yml, /\bnpm ci --ignore-scripts\b/)
})

test('sweepHederaAccount reads Mirror Node balances, skips opening a client when drained, and reserves HTS fees', async () => {
  let clientOpened = 0
  const emptyRes = await sweepHederaAccount(
    { key: 'canary', label: 'canary' },
    () => {},
    {
      accountId: '0.0.9990001',
      parentAccountId: PARENT_HEDERA,
      mirrorGet: async path => (path.includes('/tokens') ? { tokens: [] } : { balance: { balance: 1_000_000 } }),
      openClient: () => {
        clientOpened++
        return { close() {} }
      },
    },
  )
  assert.deepEqual(emptyRes, {})
  assert.equal(clientOpened, 0)

  let sweptHbar = 0n
  const sweptTokens = []
  const fullRes = await sweepHederaAccount(
    { key: 'canary', label: 'canary' },
    () => {},
    {
      accountId: '0.0.9990001',
      parentAccountId: PARENT_HEDERA,
      mirrorGet: async path => {
        if (path.includes('/tokens')) return { tokens: [{ token_id: '0.0.456858', balance: 5000 }, { token_id: '0.0.111111', balance: 0 }] }
        return { balance: { balance: 20_000_000 } }
      },
      openClient: () => {
        clientOpened++
        return { close() {} }
      },
      sendTokenTransfer: async (_c, tokenId, balance) => {
        sweptTokens.push({ tokenId, balance })
        return '0.0.9990001@1796523000.000000001'
      },
      sendHbarTransfer: async (_c, amount) => {
        sweptHbar = amount
        return '0.0.9990001@1796523001.000000001'
      },
    },
  )
  assert.equal(clientOpened, 1)
  assert.deepEqual(sweptTokens, [{ tokenId: '0.0.456858', balance: 5000n }])
  // 20_000_000 - 1_000_000 (base reserve) - 3_000_000 (1 HTS transfer fee reserve) = 16_000_000
  assert.equal(sweptHbar, 16_000_000n)
  assert.equal(fullRes.hederaSweep, '0.0.9990001@1796523001.000000001')
  assert.equal(fullRes.tokenSweeps.length, 1)
})

test('rerun after Hedera sweep failure preserves ENS multicall tx and partial HTS sweeps', async () => {
  const ens = fakeEns()
  const parentEntries = []
  let hederaAttempt = 0
  const agent = { key: 'canary', label: 'canary', test: true }
  const insolventBooks = {
    scope: { hedera: ['0.0.9990001'], base: [] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '20' },
    ],
    totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
  }

  const runOnce = () => runReaper({
    execute: true,
    agents: [agent],
    parentHedera: PARENT_HEDERA,
    parentEvm: PARENT_EVM,
    evmOf: () => CANARY_EVM,
    booksOf: async () => insolventBooks,
    readParentLedger: async () => [...parentEntries],
    appendParent: async entry => (parentEntries.push(entry), entry),
    ens,
    sweepHedera: async () => {
      hederaAttempt++
      if (hederaAttempt === 1) {
        const err = new Error('transient mirror timeout')
        err.partialHedera = { tokenSweeps: [{ token: '0.0.456858', amount: '5000', tx: '0.0.9990001@1796523000.000000001' }] }
        throw err
      }
      return { hederaSweep: '0.0.9990001@1796523002.000000001' }
    },
    sweepBase: async () => ({}),
    log: () => {},
    error: () => {},
  })

  const first = await runOnce()
  assert.equal(first.errors.length, 1)
  assert.equal(ens.multicalls.length, 1)
  assert.equal(parentEntries.some(e => e.type === 'sweep' && e.partial), true)

  const second = await runOnce()
  assert.equal(second.errors.length, 0)
  assert.equal(ens.multicalls.length, 1)
  const shutdown = parentEntries.find(e => e.type === 'shutdown')
  assert.ok(shutdown)
  assert.deepEqual(shutdown.ens, ['0xens1'])
  assert.equal(shutdown.hedera_sweep, '0.0.9990001@1796523002.000000001')
  assert.deepEqual(shutdown.token_sweeps, [{ token: '0.0.456858', amount: '5000', tx: '0.0.9990001@1796523000.000000001' }])
})

test('failed HTS transfer keeps shutdown incomplete, reserves attempt and retry fees, preserves earlier receipts, and succeeds on retry', async () => {
  const ens = fakeEns()
  const parentEntries = []
  let associated = false
  let sweptHbar = 0n
  let firstTokenDone = false
  const agent = { key: 'canary', label: 'canary', test: true }
  const insolventBooks = {
    scope: { hedera: ['0.0.9990001'], base: [] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '20' },
    ],
    totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
  }

  const runOnce = () => runReaper({
    execute: true,
    agents: [agent],
    parentHedera: PARENT_HEDERA,
    parentEvm: PARENT_EVM,
    evmOf: () => CANARY_EVM,
    booksOf: async () => insolventBooks,
    readParentLedger: async () => [...parentEntries],
    appendParent: async entry => (parentEntries.push(entry), entry),
    ens,
    sweepHedera: (a, log) => sweepHederaAccount(a, log, {
      accountId: '0.0.9990001',
      parentAccountId: PARENT_HEDERA,
      mirrorGet: async p => {
        if (p.includes('/tokens')) {
          return {
            tokens: [
              ...(firstTokenDone ? [] : [{ token_id: '0.0.111111', balance: 100 }]),
              ...(associated ? [{ token_id: '0.0.456858', balance: 5000 }] : [{ token_id: '0.0.456858', balance: 5000 }]),
            ],
          }
        }
        return { balance: { balance: firstTokenDone ? 7_000_000 : 20_000_000 } }
      },
      openClient: () => ({ close() {} }),
      sendTokenTransfer: async (_c, tokenId) => {
        if (tokenId === '0.0.111111') {
          firstTokenDone = true
          return '0.0.9990001@1796524000.000000001'
        }
        if (!associated) throw new Error('TOKEN_NOT_ASSOCIATED_TO_ACCOUNT')
        return '0.0.9990001@1796524002.000000001'
      },
      sendHbarTransfer: async (_c, amt) => {
        sweptHbar = amt
        return firstTokenDone && associated ? '0.0.9990001@1796524003.000000001' : '0.0.9990001@1796524001.000000001'
      },
    }),
    sweepBase: async () => ({}),
    log: () => {},
    error: () => {},
  })

  // First run: token 1 succeeds, token 2 fails (unassociated) -> shutdown MUST stay incomplete and reserve attempt + retry fees!
  const first = await runOnce()
  assert.equal(first.errors.length, 1)
  assert.equal(parentEntries.some(e => e.type === 'shutdown'), false)
  // 20_000_000 - 1_000_000 (base) - 2*3_000_000 (2 attempts) - 1*3_000_000 (1 recoverable retry) = 10_000_000
  assert.equal(sweptHbar, 10_000_000n)
  const partial = parentEntries.find(e => e.type === 'sweep' && e.partial)
  assert.ok(partial)
  assert.deepEqual(partial.ens, ['0xens1'])
  assert.equal(partial.token_sweeps.length, 1)
  assert.equal(partial.failed_tokens[0].token, '0.0.456858')
  assert.equal(partial.failed_tokens[0].recoverable, true)

  // Parent associates token 2 -> retry sweeps token 2 + remaining HBAR and finalizes with BOTH token receipts and original ENS tx.
  associated = true
  const second = await runOnce()
  assert.equal(second.errors.length, 0)
  const stmt = parentEntries.find(e => e.type === 'shutdown')
  assert.ok(stmt)
  assert.deepEqual(stmt.ens, ['0xens1'])
  assert.equal(stmt.token_sweeps.length, 2)
})

test('permanently untransferable token blocks default shutdown and records restricted_tokens only when explicitly allowed', async () => {
  const ens = fakeEns()
  const parentEntries = []
  const agent = { key: 'canary', label: 'canary', test: true }
  const insolventBooks = {
    scope: { hedera: ['0.0.9990001'], base: [] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '20' },
    ],
    totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
  }
  const makeSweep = allowRestricted => (a, log) => sweepHederaAccount(a, log, {
    accountId: '0.0.9990001',
    parentAccountId: PARENT_HEDERA,
    allowRestricted,
    mirrorGet: async p => (p.includes('/tokens') ? { tokens: [{ token_id: '0.0.777777', balance: 1 }] } : { balance: { balance: 10_000_000 } }),
    openClient: () => ({ close() {} }),
    sendTokenTransfer: async () => { throw new Error('ACCOUNT_FROZEN_FOR_TOKEN') },
    sendHbarTransfer: async () => '0.0.9990001@1796525000.000000001',
  })

  const blocked = await runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => insolventBooks, readParentLedger: async () => [...parentEntries],
    appendParent: async e => (parentEntries.push(e), e), ens, sweepHedera: makeSweep(false), sweepBase: async () => ({}), log: () => {}, error: () => {},
  })
  assert.equal(blocked.errors.length, 1)
  assert.equal(parentEntries.some(e => e.type === 'shutdown'), false)

  const allowed = await runReaper({
    execute: true, allowRestricted: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => insolventBooks, readParentLedger: async () => [...parentEntries],
    appendParent: async e => (parentEntries.push(e), e), ens, sweepHedera: makeSweep(true), sweepBase: async () => ({}), log: () => {}, error: () => {},
  })
  assert.equal(allowed.errors.length, 0)
  const stmt = parentEntries.find(e => e.type === 'shutdown')
  assert.ok(stmt)
  assert.equal(stmt.restricted_tokens[0].token, '0.0.777777')
  assert.equal(stmt.restricted_tokens[0].recoverable, false)
})

test('final HCS outage preserves ENS and sweep receipts via partial fallback AND via public-chain reconciliation on total outage', async () => {
  // Case 1: shutdown write fails while fallback partial write succeeds (in-process retry).
  const ens1 = fakeEns()
  const entries1 = []
  let drained1 = false
  let failedOnce = false
  const agent = { key: 'canary', label: 'canary', test: true }
  const books1 = {
    scope: { hedera: ['0.0.9990001'], base: [] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '20' },
    ],
    totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
  }
  const deps1 = {
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => books1, readParentLedger: async () => [...entries1],
    appendParent: async e => {
      if (e.type === 'shutdown' && !failedOnce) { failedOnce = true; throw new Error('HCS unavailable') }
      entries1.push(e); return e
    },
    ens: ens1,
    sweepHedera: async () => (drained1 ? {} : ((drained1 = true), { hederaSweep: 'actual-hbar-receipt' })),
    sweepBase: async () => ({}), log: () => {}, error: () => {},
  }
  assert.equal((await runReaper(deps1)).errors.length, 1)
  assert.equal((await runReaper(deps1)).errors.length, 0)
  const stmt1 = entries1.find(e => e.type === 'shutdown')
  assert.deepEqual(stmt1.ens, ['0xens1'])
  assert.equal(stmt1.hedera_sweep, 'actual-hbar-receipt')
  assert.equal(ens1.multicalls.length, 1)

  // Case 2: TOTAL HCS outage on Run 1 (both shutdown and partial fail) -> fresh restart reconciles from public chain logs + books!
  const ens2 = fakeEns()
  ens2.findShutdownTxs = async () => ['0xens1']
  const entries2 = []
  let hcsDown = true
  let drained2 = false
  const booksWithSweep = () => ({
    ...books1,
    rows: [
      ...books1.rows,
      ...(drained2 ? [{ chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -600_000_000n, usd: -0.30, tx: 'reconciled-hbar-tx', time: '30' }] : []),
    ],
  })
  const deps2 = {
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => booksWithSweep(), readParentLedger: async () => [...entries2],
    appendParent: async e => {
      if (hcsDown && (e.type === 'shutdown' || e.type === 'sweep')) throw new Error('HCS totally unreachable')
      entries2.push(e); return e
    },
    ens: ens2,
    sweepHedera: async () => (drained2 ? {} : ((drained2 = true), { hederaSweep: 'reconciled-hbar-tx' })),
    sweepBase: async () => ({}), log: () => {}, error: () => {},
  }
  assert.equal((await runReaper(deps2)).errors.length, 1)
  assert.equal(entries2.filter(e => e.type === 'sweep' || e.type === 'shutdown').length, 0)
  hcsDown = false
  assert.equal((await runReaper(deps2)).errors.length, 0)
  const stmt2 = entries2.find(e => e.type === 'shutdown')
  assert.deepEqual(stmt2.ens, ['0xens1'])
  assert.equal(stmt2.hedera_sweep, 'reconciled-hbar-tx')
  assert.equal(reconcileSweepsFromBooks(booksWithSweep(), PARENT_HEDERA, PARENT_EVM).hederaSweep, 'reconciled-hbar-tx')

  // Case 3: Lost response AFTER consensus committed shutdown -> returns committed entry when Mirror Node already indexed it.
  const ens3 = fakeEns()
  const entries3 = []
  let lostOnce = false
  const deps3 = {
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => books1, readParentLedger: async () => [...entries3],
    appendParent: async e => {
      entries3.push(e)
      if (e.type === 'shutdown' && !lostOnce) { lostOnce = true; throw new Error('receipt timeout after consensus') }
      return e
    },
    ens: ens3,
    sweepHedera: async () => ({ hederaSweep: 'tx-consensus' }),
    sweepBase: async () => ({}), log: () => {}, error: () => {},
  }
  assert.equal((await runReaper(deps3)).errors.length, 0)
  assert.equal(entries3.filter(e => e.type === 'shutdown').length, 1)
})

test('late sweep preserves partial Hedera receipts, still sweeps Base, and skips previously acknowledged restricted tokens', async () => {
  const ens = fakeEns({ roleBit: 0n, status: 'insolvent', endpoints: { 'agent-endpoint[x402]': '', 'agent-endpoint[web]': '' } })
  const agent = { key: 'agent-b', label: 'censor' }
  const books = {
    scope: { hedera: ['0.0.10977857'], base: ['0x690932b5ec8c7a6078e3d106a1f90d3742b0b788'] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '20' },
    ],
    totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
  }

  // Case 1: Late HTS token fails after HBAR sweeps -> HBAR receipt + failed_tokens still recorded AND Base sweep still runs!
  const entries1 = [{ type: 'shutdown', agent: 'censor.institor.eth', ens: ['0xens1'], hedera_sweep: 'old', base_sweep: null }]
  let baseCalled = 0
  const res1 = await runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => '0x690932b5ec8c7a6078e3d106a1f90d3742b0b788',
    booksOf: async () => books, readParentLedger: async () => [...entries1],
    appendParent: async e => (entries1.push(e), e), ens,
    sweepHedera: (a, log, opts) => sweepHederaAccount(a, log, {
      ...opts,
      accountId: '0.0.10977857',
      parentAccountId: PARENT_HEDERA,
      mirrorGet: async p => (p.includes('/tokens') ? { tokens: [{ token_id: '0.0.456858', balance: 5000 }] } : { balance: { balance: 20_000_000 } }),
      openClient: () => ({ close() {} }),
      sendTokenTransfer: async () => { throw new Error('TOKEN_NOT_ASSOCIATED_TO_ACCOUNT') },
      sendHbarTransfer: async () => '0.0.10977857@1796529000.000000001',
    }),
    sweepBase: async () => { baseCalled++; return { baseSweep: '0xlatebase' } },
    log: () => {}, error: () => {},
  })
  assert.equal(res1.errors.length, 1)
  assert.equal(baseCalled, 1)
  const lateSweep = entries1.find(e => e.type === 'sweep')
  assert.ok(lateSweep)
  assert.equal(lateSweep.hedera_sweep, '0.0.10977857@1796529000.000000001')
  assert.equal(lateSweep.base_sweep, '0xlatebase')
  assert.equal(lateSweep.failed_tokens[0].token, '0.0.456858')

  // Case 2: Previously acknowledged restricted token on shutdown is skipped on subsequent cron runs without --allow-restricted!
  const entries2 = [{ type: 'shutdown', agent: 'censor.institor.eth', ens: ['0xens1'], hedera_sweep: 'old', restricted_tokens: [{ token: '0.0.777777', amount: '1', reason: 'ACCOUNT_FROZEN_FOR_TOKEN', recoverable: false }], base_sweep: null }]
  let clientOpened = 0
  const res2 = await runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => '0x690932b5ec8c7a6078e3d106a1f90d3742b0b788',
    booksOf: async () => books, readParentLedger: async () => [...entries2],
    appendParent: async e => (entries2.push(e), e), ens,
    sweepHedera: (a, log, opts) => sweepHederaAccount(a, log, {
      ...opts,
      accountId: '0.0.10977857',
      parentAccountId: PARENT_HEDERA,
      mirrorGet: async p => (p.includes('/tokens') ? { tokens: [{ token_id: '0.0.777777', balance: 1 }] } : { balance: { balance: 1_000_000 } }),
      openClient: () => { clientOpened++; return { close() {} } },
      sendTokenTransfer: async () => { throw new Error('ACCOUNT_FROZEN_FOR_TOKEN') },
    }),
    sweepBase: async () => ({}),
    log: () => {}, error: () => {},
  })
  assert.equal(res2.errors.length, 0)
  assert.equal(clientOpened, 0)
})

test('retry deduplicates SDK vs Mirror Node token tx ids, keeps latest prior sweep, and propagates findShutdownTxs RPC errors', async () => {
  const ens = fakeEns({ roleBit: 0n, status: 'insolvent', endpoints: { 'agent-endpoint[x402]': '', 'agent-endpoint[web]': '' } })
  const agent = { key: 'canary', label: 'canary', test: true }
  const booksWithMirrorSweep = {
    scope: { hedera: ['0.0.9990001'], base: [] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '20' },
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: '0.0.456858', amount: -5000n, usd: -0.005, tx: '0.0.9990001-1796523000-000000001', time: '30' },
    ],
    totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
  }
  const entries = [
    { type: 'sweep', partial: true, agent: 'canary.institor.eth', ens: ['0xens1'], hedera_sweep: '0.0.9990001@1796523001.000000001', token_sweeps: [{ token: '0.0.456858', amount: '5000', tx: '0.0.9990001@1796523000.000000001' }] },
    { type: 'sweep', partial: true, agent: 'canary.institor.eth', ens: ['0xens1'], hedera_sweep: '0.0.9990001@1796523002.000000001', token_sweeps: [{ token: '0.0.456858', amount: '5000', tx: '0.0.9990001@1796523000.000000001' }] },
  ]
  const res = await runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => booksWithMirrorSweep, readParentLedger: async () => [...entries],
    appendParent: async e => (entries.push(e), e), ens,
    sweepHedera: async () => ({}), sweepBase: async () => ({}), log: () => {}, error: () => {},
  })
  assert.equal(res.errors.length, 0)
  const stmt = entries.find(e => e.type === 'shutdown')
  assert.equal(stmt.token_sweeps.length, 1)
  assert.equal(stmt.hedera_sweep, '0.0.9990001@1796523002.000000001')

  // Transient Sepolia RPC error in findShutdownTxs must fail the retry instead of cementing ens: [].
  const ensErr = fakeEns({ roleBit: 0n, status: 'insolvent', endpoints: { 'agent-endpoint[x402]': '', 'agent-endpoint[web]': '' } })
  ensErr.findShutdownTxs = async () => { throw new Error('Sepolia RPC 503') }
  const entriesErr = []
  const errRes = await runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => booksWithMirrorSweep, readParentLedger: async () => [...entriesErr],
    appendParent: async e => (entriesErr.push(e), e), ens: ensErr,
    sweepHedera: async () => ({}), sweepBase: async () => ({}), log: () => {}, error: () => {},
  })
  assert.equal(errRes.errors.length, 1)
  assert.equal(entriesErr.some(e => e.type === 'shutdown'), false)
})

test('missing recovery evidence defers shutdown, paginated log scan recovers older blocks, and zero-balance completes cleanly', async () => {
  const agent = { key: 'canary', label: 'canary', test: true }
  const baseBooks = {
    scope: { hedera: ['0.0.9990001'], base: [] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '20' },
    ],
    totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
  }

  // Case 1: Total HCS outage on Run 1, empty lookup + lagging books on Run 2 -> defers finalization; Run 3 converges cleanly.
  const ens1 = fakeEns()
  let indexed = false
  ens1.findShutdownTxs = async () => (indexed ? [{ tx: '0xens1', at: '25' }] : [])
  const entries1 = []
  let outage = true
  let drained = false
  const deps1 = {
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => ({
      ...baseBooks,
      rows: [
        ...baseBooks.rows,
        ...(indexed ? [{ chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -600_000_000n, usd: -0.30, tx: 'actual-sweep-tx', time: '30' }] : []),
      ],
    }),
    readParentLedger: async () => [...entries1],
    appendParent: async e => {
      if (outage && e.type !== 'verdict') throw new Error('HCS outage')
      entries1.push(e)
      return e
    },
    ens: ens1,
    sweepHedera: async () => (drained ? {} : ((drained = true), { hederaSweep: 'actual-sweep-tx' })),
    sweepBase: async () => ({}), log: () => {}, error: () => {},
  }
  assert.equal((await runReaper(deps1)).errors.length, 1)
  outage = false
  const pendingRes = await runReaper(deps1)
  assert.equal(pendingRes.errors.length, 1)
  assert.match(pendingRes.errors[0].error.message, /shutdown evidence pending/)
  assert.equal(entries1.some(e => e.type === 'shutdown'), false)

  indexed = true
  assert.equal((await runReaper(deps1)).errors.length, 0)
  const completed = entries1.filter(e => e.type === 'shutdown')
  assert.equal(completed.length, 1)
  assert.deepEqual(completed[0].ens, ['0xens1'])
  assert.equal(completed[0].hedera_sweep, 'actual-sweep-tx')
  assert.match(completed[0].op_id, /^shutdown:/)

  // Case 2: Legitimately zero-balance account (spent down to <= fee reserve, including Base scope with 0 USDC) finalizes with null sweeps.
  const ensZero = fakeEns({ roleBit: 0n, status: 'insolvent', endpoints: { 'agent-endpoint[x402]': '', 'agent-endpoint[web]': '' } })
  ensZero.findShutdownTxs = async () => [{ tx: '0xenszero', at: '25' }]
  const zeroEntries = []
  const zeroBooks = {
    scope: { hedera: ['0.0.9990001'], base: ['0x1111111111111111111111111111111111111111'] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -699_500_000n, usd: -0.34975, tx: 'spend', time: '20' },
      { chain: 'eip155:8453', kind: 'intercompany', counterparty: PARENT_EVM, asset: 'USDC (Base)', amount: 100_000n, usd: 0.10, tx: '0xbaseseed', time: '10' },
      { chain: 'eip155:8453', kind: 'cost', counterparty: '0xe9030014f5dae217d0a152f02a043567b16c1abf', asset: 'USDC (Base)', amount: -100_000n, usd: -0.10, tx: '0xbasespend', time: '20' },
    ],
    totals: { revenueUsd: 0, costUsd: 0.44975, netUsd: -0.44975 },
  }
  const zeroRes = await runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => zeroBooks, readParentLedger: async () => [...zeroEntries],
    appendParent: async e => (zeroEntries.push(e), e), ens: ensZero,
    sweepHedera: async () => ({}), sweepBase: async () => ({}), log: () => {}, error: () => {},
  })
  assert.equal(zeroRes.errors.length, 0)
  const zeroStmt = zeroEntries.find(e => e.type === 'shutdown')
  assert.deepEqual(zeroStmt.ens, ['0xenszero'])
  assert.equal(zeroStmt.hedera_sweep, null)
  assert.equal(zeroStmt.base_sweep, null)

  // Case 3: findShutdownTxsInChunks paginates backwards across multiple 10k-block windows and surfaces pruned-history errors.
  const scanned = []
  const textTopic = '0x14cf4389d9a790cb32a054e033d7e3d3b78119dee4fea3c0983aac1db3f54015'
  const statusTopic = '0xc92545da9d0cb787ea661b520ea7cccb135531670cfe99b94d301e8e673dba27'
  const { encodeAbiParameters } = await import('viem')
  const logData = encodeAbiParameters([{ type: 'string' }, { type: 'string' }], ['agent-status', 'insolvent'])
  const foundOlder = await findShutdownTxsInChunks(
    {
      getBlockNumber: async () => 12_300_000n,
      getLogs: async ({ fromBlock, toBlock }) => {
        scanned.push([fromBlock, toBlock])
        if (fromBlock <= 12_276_000n && toBlock >= 12_276_000n) {
          return [{ topics: [textTopic, '0x00', statusTopic], data: logData, transactionHash: '0xoldens', blockNumber: 12_276_000n }]
        }
        return []
      },
      getBlock: async ({ blockNumber }) => ({ number: blockNumber, timestamp: 1796521000n }),
    },
    '0x2222222222222222222222222222222222222222',
    { fromBlock: 12_274_000n },
  )
  assert.equal(scanned.length, 3)
  assert.deepEqual(foundOlder, [{ tx: '0xoldens', at: '1796521000' }])

  await assert.rejects(
    findShutdownTxsInChunks(
      {
        getBlockNumber: async () => 12_300_000n,
        getLogs: async ({ fromBlock }) => {
          if (fromBlock < 12_290_000n) throw new Error('pruned history unavailable')
          return []
        },
      },
      '0x2222222222222222222222222222222222222222',
      { fromBlock: 12_274_000n },
    ),
    /pruned history unavailable/,
  )
})

test('late sweep receipt recovers from indexed books after HCS outage, handles partial token + Base, and is idempotent on rerun', async () => {
  const ens = fakeEns({ roleBit: 0n, status: 'insolvent', endpoints: { 'agent-endpoint[x402]': '', 'agent-endpoint[web]': '' } })
  const agent = { key: 'agent-b', label: 'censor' }
  const shutdownEntry = { type: 'shutdown', op_id: 'shutdown:base1', agent: 'censor.institor.eth', ens: ['0xens1'], hedera_sweep: 'initial-sweep', base_sweep: null }
  const entries = [shutdownEntry]
  let hbarDrained = false
  let baseDrained = false
  let tokenAssociated = false
  let outage = true
  let baseCalls = 0

  const makeBooks = () => ({
    scope: { hedera: ['0.0.10977857'], base: ['0x690932b5ec8c7a6078e3d106a1f90d3742b0b788'] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '20' },
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -600_000_000n, usd: -0.30, tx: 'initial-sweep', time: '25' },
      { chain: 'hedera:mainnet', kind: 'unmatched', counterparty: '0.0.5555555', asset: 'HBAR', amount: 50_000_000n, usd: 0.025, tx: 'late-in', time: '28' },
      { chain: 'eip155:8453', kind: 'unmatched', counterparty: '0x9999999999999999999999999999999999999999', asset: 'USDC (Base)', amount: 500_000n, usd: 0.5, tx: '0xlatein', time: '28' },
      ...(hbarDrained ? [{ chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -50_000_000n, usd: -0.025, tx: 'late-hbar-tx', time: '30' }] : []),
      ...(tokenAssociated ? [{ chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: '0.0.456858', amount: -5000n, usd: -0.005, tx: 'late-hts-tx', time: '35' }] : []),
      ...(baseDrained ? [{ chain: 'eip155:8453', kind: 'intercompany', counterparty: PARENT_EVM, asset: 'USDC (Base)', amount: -500_000n, usd: -0.5, tx: '0xlatebase', time: '30' }] : []),
    ],
    totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
  })

  const runOnce = () => runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM,
    evmOf: () => '0x690932b5ec8c7a6078e3d106a1f90d3742b0b788',
    booksOf: async () => makeBooks(),
    readParentLedger: async () => [...entries],
    appendParent: async e => {
      if (outage) throw new Error('HCS outage')
      entries.push(e)
      return e
    },
    ens,
    sweepHedera: async () => {
      if (!tokenAssociated) {
        hbarDrained = true
        const err = new Error('TOKEN_NOT_ASSOCIATED_TO_ACCOUNT')
        err.partialHedera = { hederaSweep: 'late-hbar-tx', failedTokens: [{ token: '0.0.456858', amount: '5000', reason: 'TOKEN_NOT_ASSOCIATED_TO_ACCOUNT', recoverable: true }] }
        throw err
      }
      return {}
    },
    sweepBase: async () => {
      if (baseDrained) return {}
      baseCalls++
      baseDrained = true
      return { baseSweep: '0xlatebase' }
    },
    log: () => {}, error: () => {},
  })

  // Run 1: HBAR sweeps, HTS fails, Base sweeps, HCS append fails -> error returned, zero sweep entries yet.
  assert.equal((await runOnce()).errors.length, 1)
  assert.equal(baseCalls, 1)
  assert.equal(entries.filter(e => e.type === 'sweep').length, 0)

  // Run 2 (fresh invocation after outage & token swept): recovers late-hbar-tx, late-hts-tx, and 0xlatebase with ZERO second Base transfer!
  outage = false
  tokenAssociated = true
  assert.equal((await runOnce()).errors.length, 0)
  assert.equal(baseCalls, 1)
  const sweeps = entries.filter(e => e.type === 'sweep')
  assert.equal(sweeps.length, 1)
  assert.equal(sweeps[0].hedera_sweep, 'late-hbar-tx')
  assert.equal(sweeps[0].base_sweep, '0xlatebase')
  assert.deepEqual(sweeps[0].token_sweeps, [{ token: '0.0.456858', amount: '5000', tx: 'late-hts-tx' }])

  // Run 3 (no-op rerun): adds zero new sweeps.
  assert.equal((await runOnce()).errors.length, 0)
  assert.equal(entries.filter(e => e.type === 'sweep').length, 1)
})

test('pre-shutdown HBAR/HTS/Base returns are excluded, multi-asset same-tx transfers preserved, and payloads stay under 1000 bytes', async () => {
  const agent = { key: 'agent-b', label: 'censor' }
  const ens = fakeEns({ roleBit: 0n, status: 'insolvent', endpoints: { 'agent-endpoint[x402]': '', 'agent-endpoint[web]': '' } })
  ens.findShutdownTxs = async () => [{ tx: '0xens3', at: '25' }]

  // Historical HBAR, HTS, and Base returns at time 15 (before insolvency at 20 and ENS at 25), plus 12 real post-shutdown HTS sweeps (two sharing one tx id!).
  const postTokens = Array.from({ length: 12 }, (_, i) => ({
    chain: 'hedera:mainnet',
    kind: 'intercompany',
    counterparty: PARENT_HEDERA,
    asset: `0.0.${500000 + i}`,
    amount: BigInt(-(i + 1) * 1000),
    usd: 0,
    tx: i < 2 ? '0.0.10977857-1796524000-000000001' : `0.0.10977857-17965240${String(i).padStart(2, '0')}-000000001`,
    time: String(30 + i),
  }))
  const books = {
    scope: { hedera: ['0.0.10977857'], base: ['0x690932b5ec8c7a6078e3d106a1f90d3742b0b788'] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -200_000_000n, usd: -0.10, tx: 'old-hbar-return', time: '15' },
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: '0.0.456858', amount: -1000n, usd: -0.001, tx: 'old-hts-return', time: '15' },
      { chain: 'eip155:8453', kind: 'intercompany', counterparty: PARENT_EVM, asset: 'USDC (Base)', amount: -100_000n, usd: -0.10, tx: '0xoldbasereturn', time: '15' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '20' },
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -400_000_000n, usd: -0.20, tx: 'real-hbar-sweep', time: '30' },
      { chain: 'eip155:8453', kind: 'intercompany', counterparty: PARENT_EVM, asset: 'USDC (Base)', amount: -200_000n, usd: -0.20, tx: '0xrealbasesweep', time: '31' },
      ...postTokens,
    ],
    totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
  }

  const entries = []
  const runOnce = () => runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM,
    evmOf: () => '0x690932b5ec8c7a6078e3d106a1f90d3742b0b788',
    booksOf: async () => books, readParentLedger: async () => [...entries],
    appendParent: async e => {
      const bytes = Buffer.byteLength(JSON.stringify({ v: 1, ...e }))
      assert.ok(bytes <= 1000, `HCS entry exceeded 1000 bytes: ${bytes}`)
      entries.push(e)
      return e
    },
    ens, sweepHedera: async () => ({}), sweepBase: async () => ({}), log: () => {}, error: () => {},
  })

  assert.equal((await runOnce()).errors.length, 0)
  const stmt = entries.find(e => e.type === 'shutdown')
  assert.equal(stmt.hedera_sweep, 'real-hbar-sweep')
  assert.equal(stmt.base_sweep, '0xrealbasesweep')
  const allRecordedTokens = entries.flatMap(e => e.token_sweeps ?? [])
  assert.equal(allRecordedTokens.length, 12)
  assert.ok(!allRecordedTokens.some(t => t.tx === 'old-hts-return'))
  assert.ok(allRecordedTokens.some(t => t.token === '0.0.500000' && t.tx === '0.0.10977857-1796524000-000000001'))
  assert.ok(allRecordedTokens.some(t => t.token === '0.0.500001' && t.tx === '0.0.10977857-1796524000-000000001'))

  // Rerun must append zero new entries (no duplicates).
  const countBefore = entries.length
  assert.equal((await runOnce()).errors.length, 0)
  assert.equal(entries.length, countBefore)
})

test('delayed HCS index across independent runs produces identical op_id and collapses to one logical shutdown or sweep', async () => {
  const agent = { key: 'canary', label: 'canary', test: true }
  const committed = []
  const visible = []
  let drained = false
  let loseResponse = true
  let indexLag = false
  let seq = 0

  const ens = fakeEns()
  ens.findShutdownTxs = async () => [{ tx: '0xens1', at: '25' }]
  const makeBooks = () => ({
    scope: { hedera: ['0.0.9990001'], base: [] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '20' },
      ...(drained ? [{ chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -600_000_000n, usd: -0.30, tx: 'actual-sweep-tx', time: '30' }] : []),
    ],
    totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
  })
  const runOnce = () => runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => makeBooks(),
    readParentLedger: async () => [...visible],
    appendParent: async e => {
      const stored = { ...e, sequence: ++seq }
      committed.push(stored)
      if (e.type === 'shutdown' && loseResponse) {
        loseResponse = false
        indexLag = true
        throw new Error('receipt timeout; committed but not indexed')
      }
      if (!indexLag) visible.push(stored)
      return stored
    },
    ens,
    sweepHedera: async () => (drained ? {} : ((drained = true), { hederaSweep: 'actual-sweep-tx' })),
    sweepBase: async () => ({}), log: () => {}, error: () => {},
  })

  // Process 1: commits shutdown, loses receipt while Mirror Node starts lagging (hides both shutdown & partial).
  assert.equal((await runOnce()).errors.length, 1)
  // Process 2 (prompt retry while Mirror Node still lags): at-least-once publication carries identical deterministic op_id and zero second transfer.
  assert.equal((await runOnce()).errors.length, 0)
  const rawShutdowns = committed.filter(e => e.type === 'shutdown')
  assert.equal(rawShutdowns.length, 2)
  assert.ok(rawShutdowns.every(s => s.op_id === rawShutdowns[0].op_id && s.hedera_sweep === 'actual-sweep-tx' && s.ens[0] === '0xens1'))

  // Mirror Node catches up: logical consumer collapses duplicate physical messages to ONE logical shutdown (earliest sequence).
  visible.splice(0, visible.length, ...committed)
  indexLag = false
  const logical = logicalParentLedger(visible)
  const logicalShutdowns = logical.filter(e => e.type === 'shutdown' && e.agent === 'canary.institor.eth')
  assert.equal(logicalShutdowns.length, 1)
  assert.equal(logicalShutdowns[0].sequence, rawShutdowns[0].sequence)

  // Process 3 (after convergence): zero further shutdown submissions.
  const committedBefore = committed.filter(e => e.type === 'shutdown').length
  assert.equal((await runOnce()).errors.length, 0)
  assert.equal(committed.filter(e => e.type === 'shutdown').length, committedBefore)

  // End-to-end lagging late sweep also publishes identical op_id and collapses to one logical late sweep.
  const lateCommitted = [logicalShutdowns[0]]
  const lateVisible = [logicalShutdowns[0]]
  let lateDrained = false
  let lateLose = true
  let lateLag = false
  const runLate = () => runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => ({
      scope: { hedera: ['0.0.9990001'], base: [] },
      rows: [
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
        { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '20' },
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -600_000_000n, usd: -0.30, tx: 'actual-sweep-tx', time: '30' },
        { chain: 'hedera:mainnet', kind: 'unmatched', counterparty: '0.0.5555555', asset: 'HBAR', amount: 50_000_000n, usd: 0.025, tx: 'late-in', time: '35' },
        ...(lateDrained ? [{ chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -50_000_000n, usd: -0.025, tx: 'late-lag-tx', time: '40' }] : []),
      ],
      totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
    }),
    readParentLedger: async () => [...lateVisible],
    appendParent: async e => {
      const stored = { ...e, sequence: ++seq }
      lateCommitted.push(stored)
      if (e.type === 'sweep' && lateLose) { lateLose = false; lateLag = true; throw new Error('receipt timeout') }
      if (!lateLag) lateVisible.push(stored)
      return stored
    },
    ens,
    sweepHedera: async () => (lateDrained ? {} : ((lateDrained = true), { hederaSweep: 'late-lag-tx' })),
    sweepBase: async () => ({}), log: () => {}, error: () => {},
  })
  assert.equal((await runLate()).errors.length, 1)
  assert.equal((await runLate()).errors.length, 0)
  const rawLates = lateCommitted.filter(e => e.type === 'sweep' && !e.partial)
  assert.equal(rawLates.length, 2)
  assert.equal(rawLates[0].op_id, rawLates[1].op_id)
  lateVisible.splice(0, lateVisible.length, ...lateCommitted)
  lateLag = false
  assert.equal(logicalParentLedger(lateVisible).filter(e => e.type === 'sweep' && !e.partial).length, 1)
  assert.equal((await runLate()).errors.length, 0)
  assert.equal(lateCommitted.filter(e => e.type === 'sweep' && !e.partial).length, 2)
})

test('total HCS outage does not delay urgent ENS revocation, and restricted-token reserve does not deadlock shutdown', async () => {
  const agent = { key: 'canary', label: 'canary', test: true }
  const books = {
    scope: { hedera: ['0.0.9990001'], base: [] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '20' },
    ],
    totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
  }

  // Case 1: Total HCS outage (verdict + shutdown + partial all throw) must still revoke ENS and sweep funds urgently.
  const ensOutage = fakeEns()
  let swept = false
  const outRes = await runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => books, readParentLedger: async () => [],
    appendParent: async () => { throw new Error('HCS totally down') },
    ens: ensOutage,
    sweepHedera: async () => { swept = true; return { hederaSweep: 'urgent-sweep' } },
    sweepBase: async () => ({}), log: () => {}, error: () => {},
  })
  assert.equal(outRes.errors.length, 1)
  assert.equal(ensOutage.multicalls.length, 1)
  assert.equal(ensOutage.state.roleBit, 0n)
  assert.equal(ensOutage.state.status, 'insolvent')
  assert.equal(swept, true)

  // Case 2: --allow-restricted with 3.5M tinybars + 1 frozen token (HBAR below 1M + 3M reserve) completes without deadlocking.
  const ensRes = fakeEns()
  const resEntries = []
  const resBooks = {
    scope: { hedera: ['0.0.9990001'], base: [] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -696_500_000n, usd: -0.34825, tx: 'spend', time: '20' },
      { chain: 'hedera:mainnet', kind: 'unmatched', counterparty: '0.0.5555555', asset: '0.0.777777', amount: 1n, usd: 0, tx: 'spam-tok', time: '21' },
    ],
    totals: { revenueUsd: 0, costUsd: 0.34825, netUsd: -0.34825 },
  }
  const allowedRes = await runReaper({
    execute: true, allowRestricted: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => resBooks, readParentLedger: async () => [...resEntries],
    appendParent: async e => (resEntries.push(e), e), ens: ensRes,
    sweepHedera: (a, log, opts) => sweepHederaAccount(a, log, {
      ...opts, allowRestricted: true, accountId: '0.0.9990001', parentAccountId: PARENT_HEDERA,
      mirrorGet: async p => (p.includes('/tokens') ? { tokens: [{ token_id: '0.0.777777', balance: 1 }] } : { balance: { balance: 3_500_000 } }),
      openClient: () => ({ close() {} }),
      sendTokenTransfer: async () => { throw new Error('ACCOUNT_FROZEN_FOR_TOKEN') },
    }),
    sweepBase: async () => ({}), log: () => {}, error: () => {},
  })
  assert.equal(allowedRes.errors.length, 0)
  const stmt = resEntries.find(e => e.type === 'shutdown')
  assert.equal(stmt.hedera_sweep, null)
  assert.equal(stmt.restricted_tokens[0].token, '0.0.777777')
})

test('partial recovery guards unindexed second sweeps, excludes post-insolvency pre-ENS returns, handles dead-zone and logical receipts, and spills restricted tokens under 1000 bytes', async () => {
  const agent = { key: 'canary', label: 'canary', test: true }

  // Case 1: Unindexed 2nd HBAR sweep after partial tx1 defers shutdown until tx2 indexes, then records both without dead-zone loss.
  const ens1 = fakeEns({ roleBit: 0n, status: 'insolvent', endpoints: { 'agent-endpoint[x402]': '', 'agent-endpoint[web]': '' } })
  ens1.findShutdownTxs = async () => [{ tx: '0xens1', at: '1796523600' }]
  const entries1 = [{ type: 'sweep', partial: true, op_id: 'partial:1', agent: 'canary.institor.eth', ens: ['0xens1'], ens_at: '1796523600', hedera_sweep: 'tx1', base_sweep: null }]
  let tx2Indexed = false
  const runSplit = () => runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => ({
      scope: { hedera: ['0.0.9990001'], base: [] },
      rows: [
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '1796520010' },
        { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '1796520020' },
        // Pre-shutdown return AFTER insolvency (1796520020) but BEFORE ENS shutdown (1796523600): must be excluded!
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'pre-ens-return', time: '1796520500' },
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -200_000_000n, usd: -0.10, tx: 'tx1', time: '1796523605' },
        ...(tx2Indexed ? [{ chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -300_000_000n, usd: -0.15, tx: 'tx2', time: '1796523610' }] : []),
      ],
      totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
    }),
    readParentLedger: async () => [...entries1],
    appendParent: async e => (entries1.push(e), e),
    ens: ens1, sweepHedera: async () => ({}), sweepBase: async () => ({}), log: () => {}, error: () => {},
  })
  assert.equal((await runSplit()).errors.length, 1)
  assert.equal(entries1.some(e => e.type === 'shutdown'), false)
  tx2Indexed = true
  assert.equal((await runSplit()).errors.length, 0)
  const stmt1 = entries1.find(e => e.type === 'shutdown')
  assert.equal(stmt1.hedera_sweep, 'tx2')
  assert.deepEqual(stmt1.hedera_sweeps, ['tx1', 'tx2'])
  assert.ok(!stmt1.hedera_sweeps.includes('pre-ens-return'))

  // Case 2: Recorded receipts come from logical ledger (an extra sweep only on a dropped duplicate shutdown is still recovered as a late sweep),
  // AND late sweeps between initialSweepAt and priorShutdown.at are not dropped, AND an already-recorded unindexed late sweep does not false-error.
  const entries2 = [
    { type: 'shutdown', op_id: 'shutdown:x', agent: 'canary.institor.eth', ens: ['0xens1'], ens_at: '1796521000', hedera_sweep: 'init-tx', base_sweep: null, at: '1796521045', sequence: 1 },
    { type: 'shutdown', op_id: 'shutdown:x', agent: 'canary.institor.eth', ens: ['0xens1'], ens_at: '1796521000', hedera_sweep: 'dead-zone-tx', hedera_sweeps: ['init-tx', 'dead-zone-tx'], base_sweep: null, at: '1796521050', sequence: 2 },
  ]
  const res2 = await runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => ({
      scope: { hedera: ['0.0.9990001'], base: [] },
      rows: [
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '1796520010' },
        { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '1796520020' },
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -500_000_000n, usd: -0.25, tx: 'init-tx', time: '1796521010' },
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'dead-zone-tx', time: '1796521020' },
      ],
      totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
    }),
    readParentLedger: async () => [...entries2],
    appendParent: async e => (entries2.push(e), e),
    ens: ens1, sweepHedera: async () => ({}), sweepBase: async () => ({}), log: () => {}, error: () => {},
  })
  assert.equal(res2.errors.length, 0)
  assert.equal(entries2.find(e => e.type === 'sweep')?.hedera_sweep, 'dead-zone-tx')

  // Case 3: Unindexed late HTS token triggers pending error, while already-recorded unindexed late HBAR sweep does not false-error.
  const lateHtsRes = await runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => ({
      scope: { hedera: ['0.0.9990001'], base: [] },
      rows: [
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
        { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '20' },
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -600_000_000n, usd: -0.30, tx: 'init-tx', time: '25' },
        { chain: 'hedera:mainnet', kind: 'unmatched', counterparty: '0.0.5555555', asset: '0.0.456858', amount: 5000n, usd: 0.005, tx: 'tok-in', time: '30' },
      ],
      totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
    }),
    readParentLedger: async () => [{ type: 'shutdown', agent: 'canary.institor.eth', ens: ['0xens1'], hedera_sweep: 'init-tx', base_sweep: null }],
    appendParent: async e => e,
    ens: ens1, sweepHedera: async () => ({}), sweepBase: async () => ({}), log: () => {}, error: () => {},
  })
  assert.equal(lateHtsRes.errors.length, 1)
  assert.match(lateHtsRes.errors[0].error.message, /late sweep evidence pending: HTS token 0\.0\.456858/)

  const recordedLateUnindexedRes = await runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => ({
      scope: { hedera: ['0.0.9990001'], base: [] },
      rows: [
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
        { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '20' },
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -600_000_000n, usd: -0.30, tx: 'init-tx', time: '25' },
        { chain: 'hedera:mainnet', kind: 'unmatched', counterparty: '0.0.5555555', asset: 'HBAR', amount: 50_000_000n, usd: 0.025, tx: 'late-in', time: '30' },
      ],
      totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
    }),
    readParentLedger: async () => [
      { type: 'shutdown', agent: 'canary.institor.eth', ens: ['0xens1'], hedera_sweep: 'init-tx', base_sweep: null },
      { type: 'sweep', op_id: 'sweep:1', agent: 'canary.institor.eth', hedera_sweep: 'late-already-recorded', base_sweep: null },
    ],
    appendParent: async e => e,
    ens: ens1, sweepHedera: async () => ({}), sweepBase: async () => ({}), log: () => {}, error: () => {},
  })
  assert.equal(recordedLateUnindexedRes.errors.length, 0)

  // Case 4: 10 restricted_tokens stay strictly <= 1000 bytes per HCS entry and logicalParentLedger collapses duplicate partial overflows.
  const manyRestricted = Array.from({ length: 10 }, (_, i) => ({ token: `0.0.${700000 + i}`, amount: '1', reason: 'ACCOUNT_FROZEN_FOR_TOKEN', recoverable: false }))
  const entries4 = []
  const ens4 = fakeEns()
  const res4 = await runReaper({
    execute: true, allowRestricted: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => ({
      scope: { hedera: ['0.0.9990001'], base: [] },
      rows: [
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
        { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '20' },
      ],
      totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
    }),
    readParentLedger: async () => [...entries4],
    appendParent: async e => {
      assert.ok(Buffer.byteLength(JSON.stringify({ v: 1, ...e })) <= 1000, 'payload exceeded 1000 bytes')
      entries4.push(e)
      return e
    },
    ens: ens4,
    sweepHedera: async () => ({ hederaSweep: '0.0.9990001@1796525000.000000001', restrictedTokens: manyRestricted }),
    sweepBase: async () => ({}), log: () => {}, error: () => {},
  })
  assert.equal(res4.errors.length, 0)
  assert.equal(entries4.flatMap(e => e.restricted_tokens ?? []).length, 10)
  const dupPartials = [
    { type: 'sweep', partial: true, op_id: 'partial:dup', agent: 'canary.institor.eth', token_sweeps: [{ token: '0.0.1', amount: '1', tx: 't1' }], sequence: 1 },
    { type: 'shutdown', op_id: 'shutdown:dup', agent: 'canary.institor.eth', ens: ['0x1'], hedera_sweep: 'h1', base_sweep: null, sequence: 2 },
    { type: 'sweep', partial: true, op_id: 'partial:dup', agent: 'canary.institor.eth', token_sweeps: [{ token: '0.0.1', amount: '1', tx: 't1' }], sequence: 3 },
  ]
  assert.deepEqual(logicalParentLedger(dupPartials).map(e => e.sequence), [1, 2])

  // Case 5: insolvencyBoundary nets same-timestamp rows, reconcileSweepsFromBooks normalizes exclusions & bigint seconds, and fleet.js deduplicates timeline().
  const sameTimeBooks = {
    scope: { hedera: ['0.0.9990001'], base: [] },
    rows: [
      { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '10' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -80_000_000n, usd: -0.04, tx: 'loss1', time: '15' },
      { chain: 'hedera:mainnet', kind: 'revenue', counterparty: '0.0.5555555', asset: 'HBAR', amount: 40_000_000n, usd: 0.02, tx: 'rev2', time: '20' },
      { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -40_000_000n, usd: -0.02, tx: 'loss2', time: '20' },
    ],
  }
  assert.equal(insolvencyBoundary(sameTimeBooks, PARENT_HEDERA, PARENT_EVM), '15')

  const recNorm = reconcileSweepsFromBooks(
    {
      scope: { hedera: ['0.0.9990001'], base: [] },
      rows: [
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -100n, usd: 0, tx: 'old-pre', time: '1796520000' },
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -100n, usd: 0, tx: '0.0.9990001-1796521010-000000001', time: '1796521010' },
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -100n, usd: 0, tx: '0.0.9990001-1796521020-000000001', time: '1796521020' },
      ],
    },
    PARENT_HEDERA,
    PARENT_EVM,
    { since: 1796521000n, excludeHedera: new Set(['0.0.9990001@1796521010.000000001']) },
  )
  assert.deepEqual(recNorm.hederaSweeps, ['0.0.9990001-1796521020-000000001'])

  const fleetJs = readFileSync(new URL('../public/assets/fleet.js', import.meta.url), 'utf8')
  assert.match(fleetJs, /document\.getElementById\('timeline'\)\.replaceChildren\(\s*\.\.\.logicalParentEntries\(parent\.entries\)/)

  // Case 6: Normal Run-1 shutdown (without ens_at) still uses skewed initialSweepAt on Run 2 so pre-shutdown returns never become fake late sweeps,
  // and historical token_sweeps do not inflate effectiveHbarReserve for an unindexed HBAR sweep.
  const entries6 = [
    { type: 'shutdown', op_id: 'shutdown:6', agent: 'canary.institor.eth', ens: ['0xens6'], hedera_sweep: 'init-sweep-6', base_sweep: null },
  ]
  const res6 = await runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => ({
      scope: { hedera: ['0.0.9990001'], base: [] },
      rows: [
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '1796520010' },
        { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'spend', time: '1796521000' },
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -100_000_000n, usd: -0.05, tx: 'pre-shutdown-return', time: '1796521500' },
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: -500_000_000n, usd: -0.25, tx: 'init-sweep-6', time: '1796522005' },
      ],
      totals: { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 },
    }),
    readParentLedger: async () => [...entries6],
    appendParent: async e => (entries6.push(e), e),
    ens: ens1, sweepHedera: async () => ({}), sweepBase: async () => ({}), log: () => {}, error: () => {},
  })
  assert.equal(res6.errors.length, 0)
  assert.equal(entries6.filter(e => e.type === 'sweep').length, 0)

  const histTokens = Array.from({ length: 10 }, (_, i) => ({ token: `0.0.${600000 + i}`, amount: '1', tx: `0.0.9990001-17965210${String(i).padStart(2, '0')}-000000001` }))
  const entries7 = [{ type: 'sweep', partial: true, op_id: 'partial:hist', agent: 'canary.institor.eth', ens: ['0xens7'], ens_at: '1796521000', hedera_sweep: null, token_sweeps: histTokens, base_sweep: null }]
  const res7 = await runReaper({
    execute: true, agents: [agent], parentHedera: PARENT_HEDERA, parentEvm: PARENT_EVM, evmOf: () => CANARY_EVM,
    booksOf: async () => ({
      scope: { hedera: ['0.0.9990001'], base: [] },
      rows: [
        { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT_HEDERA, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, tx: 'seed', time: '1796520010' },
        { chain: 'hedera:mainnet', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -675_000_000n, usd: -0.3375, tx: 'spend', time: '1796520020' },
      ],
      totals: { revenueUsd: 0, costUsd: 0.3375, netUsd: -0.3375 },
    }),
    readParentLedger: async () => [...entries7],
    appendParent: async e => (entries7.push(e), e),
    ens: ens1, sweepHedera: async () => ({}), sweepBase: async () => ({}), log: () => {}, error: () => {},
  })
  assert.equal(res7.errors.length, 1)
  assert.match(res7.errors[0].error.message, /shutdown evidence pending: missing hedera_sweep/)
  assert.equal(entries7.some(e => e.type === 'shutdown'), false)
})
