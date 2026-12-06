import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeFunctionData } from 'viem'
import { runReaper, sweepHederaAccount, reconcileSweepsFromBooks } from '../scripts/reaper.mjs'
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

  // Case 3: Lost response AFTER consensus committed shutdown -> treated as committed, never duplicated!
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
