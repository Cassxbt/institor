import { test } from 'node:test'
import assert from 'node:assert/strict'
import { poolPriceUsd, assess } from '../src/products/scout.mjs'

test('sqrtPriceX96 of the USDC(6)/HBAR(8) pool converts to USD per HBAR', () => {
  // Read live from 0.0.3964804 slot0 on 2026-12-05: HBAR at $0.04845.
  assert.ok(Math.abs(poolPriceUsd(3599434649020848643384233449235n, 6, 8) - 0.04845) < 0.00001)
})

const fresh = { answer: 0.04858427, updatedAt: 1000, heartbeat: 86400 }
test('agreement, divergence and a stale oracle are told apart', () => {
  assert.equal(assess({ poolUsd: 0.04845, oracle: fresh, now: 1100 }).verdict, 'agree')
  assert.equal(Math.round(assess({ poolUsd: 0.04845, oracle: fresh, now: 1100 }).divergenceBps), -28)
  assert.equal(assess({ poolUsd: 0.0500, oracle: fresh, now: 1100 }).verdict, 'diverged')
  assert.equal(assess({ poolUsd: 0.04845, oracle: { ...fresh, updatedAt: 1000 }, now: 1000 + 86400 + 3601 }).verdict, 'oracle stale')
})

test('an unusable oracle answer is never treated as agreement', () => {
  for (const answer of [0, -1, NaN, Infinity, -Infinity]) {
    assert.equal(assess({ poolUsd: 0.04845, oracle: { ...fresh, answer }, now: 1100 }).verdict, 'oracle invalid')
  }
  assert.equal(assess({ poolUsd: 0.04845, oracle: { ...fresh, updatedAt: 2000 }, now: 1100 }).verdict, 'oracle invalid')
})

test('a pool price that cannot be computed is never agreement', () => {
  for (const poolUsd of [NaN, 0, -1, Infinity]) assert.equal(assess({ poolUsd, oracle: fresh, now: 1100 }).verdict, 'pool invalid')
})
