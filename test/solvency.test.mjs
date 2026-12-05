import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluate } from '../src/solvency.mjs'

const PARENT = '0.0.10977549'
const seed = { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT, amount: 1_500_000_000n, usd: 0.68, tx: 'seed' }
const books = netUsd => ({ rows: [seed], totals: { netUsd } })

test('within the loss limit the agent is solvent, with its headroom reported', () => {
  const v = evaluate(books(-0.023), PARENT)
  assert.equal(v.status, 'solvent')
  assert.ok(Math.abs(v.lossLimitUsd - 0.068) < 1e-12)
  assert.ok(Math.abs(v.headroomUsd - 0.045) < 1e-12)
})

test('losing more than 10% of seed capital is insolvent; exactly 10% is not', () => {
  assert.equal(evaluate(books(-0.0681), PARENT).status, 'insolvent')
  assert.equal(evaluate(books(-0.068), PARENT).status, 'solvent')
})

test('earning more than 10% of seed capital allows a spawn', () => {
  assert.equal(evaluate(books(0.069), PARENT).status, 'may-spawn')
})

test('a later top-up from the parent is not the seed, and an agent without a seed is not judged', () => {
  const later = { ...seed, amount: 50_000_000n, usd: 0.02, tx: 'later' }
  assert.deepEqual(evaluate({ rows: [seed, later], totals: { netUsd: 0 } }, PARENT).seedTxs, ['seed', 'later'])
  assert.equal(evaluate({ rows: [], totals: { netUsd: -5 } }, PARENT).status, 'unseeded')
})

test('seed capital is everything the parent sent before the agent first paid for anything (scout came in two parts)', () => {
  const part1 = { ...seed, amount: 10_000_000n, usd: 0.0045, tx: 'create', time: '1' }
  const part2 = { ...seed, amount: 1_490_000_000n, usd: 0.6755, tx: 'topup', time: '2' }
  const firstFee = { chain: 'hedera:mainnet', kind: 'cost', counterparty: 'network fee', amount: -44_000_000n, usd: -0.02, tx: '0.0.10977550-3-0', time: '3' }
  const afterwards = { ...seed, amount: 50_000_000n, usd: 0.02, tx: 'sale', time: '4' }
  const v = evaluate({ rows: [part1, part2, firstFee, afterwards], totals: { netUsd: -0.02 } }, PARENT, '0.0.10977550')
  assert.equal(v.status, 'solvent')
  assert.ok(Math.abs(v.seedUsd - 0.68) < 1e-12)
})

test('seed capital counts each chain up to the agent’s first spend on that chain', () => {
  const hbarSeed = { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: PARENT, amount: 1_500_000_000n, usd: 0.68, tx: 'h-seed', time: '1' }
  const hederaFee = { chain: 'hedera:mainnet', kind: 'cost', counterparty: 'network fee', amount: -44_000_000n, usd: -0.02, tx: '0.0.10977857-2-0', time: '2' }
  const usdcSeed = { chain: 'eip155:8453', kind: 'intercompany', counterparty: '0xba9471bd0ead852afd9c573f656645df24c1f46a', amount: 900_000n, usd: 0.9, tx: 'b-seed', time: '3' }
  const inference = { chain: 'eip155:8453', kind: 'cost', counterparty: '0xe903', amount: -2000n, usd: -0.002, tx: 'b-cost', time: '4' }
  const lateUsdc = { ...usdcSeed, usd: 0.5, tx: 'b-late', time: '5' }
  const v = evaluate({ rows: [hbarSeed, hederaFee, usdcSeed, inference, lateUsdc], totals: { netUsd: -0.1 } }, PARENT, '0.0.10977857', '0xba9471bd0ead852afd9c573f656645df24c1f46a')
  assert.ok(Math.abs(v.seedUsd - 1.58) < 1e-12)
  assert.deepEqual(v.seedTxs, ['h-seed', 'b-seed'])
  assert.equal(v.status, 'solvent')
})
