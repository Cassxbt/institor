import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCanaryArgs, simulateRevive } from '../scripts/canary.mjs'

test('parseCanaryArgs defaults to dry-run and parses stage, count and --send', () => {
  assert.deepEqual(parseCanaryArgs(['key']), { stage: 'key', send: false, count: 5 })
  assert.deepEqual(parseCanaryArgs(['account', '--send']), { stage: 'account', send: true, count: 5 })
  assert.deepEqual(parseCanaryArgs(['spend', '4', '--send']), { stage: 'spend', send: true, count: 4 })
  assert.deepEqual(parseCanaryArgs(['revive']), { stage: 'revive', send: false, count: 5 })
  assert.throws(() => parseCanaryArgs([]), /usage/i)
  assert.throws(() => parseCanaryArgs(['unknown']), /usage/i)
  assert.throws(() => parseCanaryArgs(['spend', '0']), /positive/i)
})

test('simulateRevive reports refused when the resolver reverts EACUnauthorizedAccountRoles', async () => {
  const res = await simulateRevive({
    resolver: '0x2222222222222222222222222222222222222222',
    canaryEvm: '0x1111111111111111111111111111111111111111',
    simulateContract: async () => {
      const err = new Error('The contract function "setText" reverted with error EACUnauthorizedAccountRoles')
      err.shortMessage = 'EACUnauthorizedAccountRoles(resource, 16, 0x1111...)'
      throw err
    },
  })
  assert.equal(res.allowed, false)
  assert.match(res.reason, /EACUnauthorizedAccountRoles/)

  const ok = await simulateRevive({
    resolver: '0x2222222222222222222222222222222222222222',
    canaryEvm: '0x1111111111111111111111111111111111111111',
    simulateContract: async () => ({ result: undefined }),
  })
  assert.equal(ok.allowed, true)
})
