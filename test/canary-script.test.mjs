import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SEED_HBAR, parseCanaryArgs, simulateRevive } from '../scripts/canary.mjs'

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
