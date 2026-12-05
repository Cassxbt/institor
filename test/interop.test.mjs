import { test } from 'node:test'
import assert from 'node:assert/strict'
import { interopAddress, paymentPreference } from '../src/ens/interop.mjs'

test('ERC-7930 entries match the ENSIP-31 examples', () => {
  assert.equal(interopAddress(1, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'), '0x00010000010114a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48')
  assert.equal(interopAddress(8453, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'), '0x0001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda02913')
  assert.equal(interopAddress(1), '0x00010000010100')
})

test('payment-preference concatenates entries in order', () => {
  assert.equal(
    paymentPreference([[1, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'], [8453, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'], [1]]),
    '0x00010000010114a0b86991c6218b36c1d19d4a2e9eb0ce3606eb480001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda0291300010000010100',
  )
})

test('ENSIP-25 registry example encodes', () => {
  assert.equal(interopAddress(1, '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432'), '0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432')
})

test('payment-preference parsing keeps valid entries and drops the whole record on any malformed one', async () => {
  const { parsePaymentPreference } = await import('../src/ens/read.mjs')
  const good = paymentPreference([[295], [8453, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913']])
  assert.deepEqual(parsePaymentPreference(good), [{ chainId: 295, token: null }, { chainId: 8453, token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' }])
  const solana = '0x0001000220' + 'ab'.repeat(32) + '00'
  assert.equal(parsePaymentPreference(good + solana.slice(2)).length, 3)
  assert.deepEqual(parsePaymentPreference(good + '0001'), [])
  assert.deepEqual(parsePaymentPreference('0x0002000001010100'), [])
})
