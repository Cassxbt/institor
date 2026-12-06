import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SEED_HBAR, parseCanaryArgs, simulateRevive, stageEns } from '../scripts/canary.mjs'
import { ROLE_SET_TEXT } from '../src/ens/abi.mjs'

test('SEED_HBAR keeps canary solvent after ~0.44 HBAR HCS topic creation fee', () => {
  // 10% loss limit must clear mainnet CONSENSUSCREATETOPIC (~0.44 HBAR) with room for multiple Rhizo calls.
  assert.ok(SEED_HBAR * 0.1 >= 0.6, `10% of ${SEED_HBAR} HBAR is too small for HCS topic creation + Rhizo spend`)
})

test('parseCanaryArgs defaults to dry-run and parses stage, count, --send, and --execute', () => {
  assert.deepEqual(parseCanaryArgs(['key']), { stage: 'key', send: false, count: 5 })
  assert.deepEqual(parseCanaryArgs(['account', '--send']), { stage: 'account', send: true, count: 5 })
  assert.deepEqual(parseCanaryArgs(['account', '--execute']), { stage: 'account', send: true, count: 5 })
  assert.deepEqual(parseCanaryArgs(['spend', '4', '--send']), { stage: 'spend', send: true, count: 4 })
  assert.deepEqual(parseCanaryArgs(['revive']), { stage: 'revive', send: false, count: 5 })
  assert.throws(() => parseCanaryArgs([]), /usage/i)
  assert.throws(() => parseCanaryArgs(['unknown']), /usage/i)
  assert.throws(() => parseCanaryArgs(['spend', '0']), /positive/i)
})

test('simulateRevive surfaces decoded EACUnauthorizedAccountRoles revert and rethrows RPC failures', async () => {
  const res = await simulateRevive({
    resolver: '0x2222222222222222222222222222222222222222',
    canaryEvm: '0x1111111111111111111111111111111111111111',
    simulateContract: async () => {
      const cause = Object.assign(new Error('reverted'), {
        name: 'ContractFunctionRevertedError',
        data: { errorName: 'EACUnauthorizedAccountRoles', args: ['0xabc', 16n, '0x1111111111111111111111111111111111111111'] },
      })
      throw Object.assign(new Error('ContractFunctionExecutionError'), {
        name: 'ContractFunctionExecutionError',
        shortMessage: 'The contract function "setText" reverted.',
        cause,
      })
    },
  })
  assert.equal(res.allowed, false)
  assert.match(res.reason, /EACUnauthorizedAccountRoles/)

  await assert.rejects(
    simulateRevive({
      resolver: '0x2222222222222222222222222222222222222222',
      canaryEvm: '0x1111111111111111111111111111111111111111',
      simulateContract: async () => { throw new Error('HTTP request failed: 503') },
    }),
    /HTTP request failed: 503/,
  )

  const ok = await simulateRevive({
    resolver: '0x2222222222222222222222222222222222222222',
    canaryEvm: '0x1111111111111111111111111111111111111111',
    simulateContract: async () => ({ result: undefined }),
  })
  assert.equal(ok.allowed, true)
})

test('stageEns refuses to regrant revoked role after shutdown while allowing pre-shutdown partial resume', async () => {
  const resolver = '0x2222222222222222222222222222222222222222'
  const evm = '0x1111111111111111111111111111111111111111'
  const zero = '0x0000000000000000000000000000000000000000'

  const makeDeps = ({ registered = resolver, roleBits = 0n, ensStatus = 'insolvent', parentEntries = [] } = {}) => {
    const writes = []
    let curRole = roleBits
    let curReg = registered
    return {
      writes,
      deps: {
        readState: () => ({ evm, resolver }),
        saveState: () => {},
        subRegistry: '0x3333333333333333333333333333333333333333',
        readParentLedger: async () => parentEntries,
        client: {
          getCode: async () => '0x1234',
          getEnsText: async () => ensStatus,
          readContract: async r => (r.functionName === 'getResolver' ? curReg : curRole),
          waitForTransactionReceipt: async () => ({ status: 'success', logs: [] }),
        },
        parentAccount: () => ({ address: '0xba9471bd0ead852afd9c573f656645df24c1f46a' }),
        canaryAccount: () => ({ address: evm }),
        wallet: {
          writeContract: async r => {
            writes.push(r.functionName)
            if (r.functionName === 'grantSetterRoles') curRole = ROLE_SET_TEXT
            if (r.functionName === 'register') curReg = resolver
            return '0xtx'
          },
        },
        log: () => {},
      },
    }
  }

  // 1. Post-shutdown on-chain insolvent status refuses and sends zero txs.
  const caseInsolvent = makeDeps({ registered: resolver, roleBits: 0n, ensStatus: 'insolvent', parentEntries: [] })
  await assert.rejects(stageEns(true, caseInsolvent.deps), /terminally shut down|refusing/i)
  assert.deepEqual(caseInsolvent.writes, [])

  // 2. Post-shutdown parent ledger record refuses even if status read were stale.
  const caseLedger = makeDeps({ registered: resolver, roleBits: 0n, ensStatus: 'solvent', parentEntries: [{ type: 'shutdown', agent: 'canary.institor.eth' }] })
  await assert.rejects(stageEns(true, caseLedger.deps), /terminally shut down|refusing/i)
  assert.deepEqual(caseLedger.writes, [])

  // 3. Already registered subname with revoked role refuses even when status is unset.
  const caseRevoked = makeDeps({ registered: resolver, roleBits: 0n, ensStatus: null, parentEntries: [] })
  await assert.rejects(stageEns(true, caseRevoked.deps), /revoked|terminally shut down|refusing/i)
  assert.deepEqual(caseRevoked.writes, [])

  // 4. Pre-shutdown partial provisioning (resolver deployed, not yet registered, solvent, no shutdown record) still resumes cleanly!
  const casePartial = makeDeps({ registered: zero, roleBits: 0n, ensStatus: 'solvent', parentEntries: [] })
  await stageEns(true, casePartial.deps)
  assert.deepEqual(casePartial.writes, ['grantSetterRoles', 'register'])
})
