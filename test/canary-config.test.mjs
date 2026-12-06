import { test } from 'node:test'
import assert from 'node:assert/strict'
import { activeTestAgents, allAgents, fleet, fleetEvm, hederaAccounts, isCanaryReady } from '../src/config.mjs'

test('fleet keeps production agents separate from fleet.test and works cleanly without deployments/canary.json', () => {
  assert.deepEqual(fleet.agents.map(a => a.label), ['scout', 'censor'])
  assert.deepEqual(fleet.test.map(a => a.label), ['canary'])
  assert.equal(fleet.test[0].test, true)
  assert.deepEqual(allAgents().map(a => a.label), ['scout', 'censor', 'canary'])
  if (!isCanaryReady()) {
    assert.deepEqual(activeTestAgents(), [])
  } else {
    assert.deepEqual(activeTestAgents().map(a => a.label), ['canary'])
    assert.ok(hederaAccounts.canary)
    assert.ok(fleetEvm.canary)
  }
})

test('activeTestAgents stays empty for partial canary deployment states until all four fields exist', () => {
  assert.deepEqual(activeTestAgents(null), [])
  assert.deepEqual(activeTestAgents({ evm: '0x1111111111111111111111111111111111111111' }), [])
  assert.deepEqual(activeTestAgents({ evm: '0x1111111111111111111111111111111111111111', hedera: '0.0.9990001' }), [])
  assert.deepEqual(activeTestAgents({ evm: '0x1111111111111111111111111111111111111111', hedera: '0.0.9990001', ledger: '0.0.9990002' }), [])
  assert.deepEqual(
    activeTestAgents({ evm: '0x1111111111111111111111111111111111111111', hedera: '0.0.9990001', ledger: '0.0.9990002', resolver: '0x2222222222222222222222222222222222222222' }).map(a => a.label),
    ['canary'],
  )
})
