import { test } from 'node:test'
import assert from 'node:assert/strict'
import { activeTestAgents, allAgents, fleet, fleetEvm, hederaAccounts } from '../src/config.mjs'

test('fleet keeps production agents separate from fleet.test and works cleanly without deployments/canary.json', () => {
  assert.deepEqual(fleet.agents.map(a => a.label), ['scout', 'censor'])
  assert.deepEqual(fleet.test.map(a => a.label), ['canary'])
  assert.equal(fleet.test[0].test, true)
  assert.deepEqual(allAgents().map(a => a.label), ['scout', 'censor', 'canary'])
  // Before deployments/canary.json is created, activeTestAgents is empty and production maps stay clean.
  if (!hederaAccounts.canary) {
    assert.deepEqual(activeTestAgents(), [])
    assert.equal(fleetEvm.canary, undefined)
  } else {
    assert.deepEqual(activeTestAgents().map(a => a.label), ['canary'])
    assert.ok(fleetEvm.canary)
  }
})
