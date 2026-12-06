import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeAbiParameters, namehash, zeroAddress } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { CONSENT_TYPEHASH, domainSeparator, signConsent, verifyConsent, encodeAccounts, decodeAccounts } from '../src/ens/ownedAccounts.mjs'

test('type hash and Sepolia domain separator match ENSIP-28', () => {
  assert.equal(CONSENT_TYPEHASH, '0x8dff32c14409d396587044aa7663b77f60b1d374ec13710f3f0acdc3a810a94d')
  assert.equal(domainSeparator(1), '0xefbd5fd6831eeaf1b039217878898cb25c5afb12a1789321e1e4b870d56bdab0')
  assert.equal(domainSeparator(11155111), '0x0e8de794261382cbb6e04b05bebc36d7e32e3461ee7f992d81fb7236a1419cd6')
})

test('a consent verifies only for its own name, chain and account', async () => {
  const signer = privateKeyToAccount(generatePrivateKey())
  const other = privateKeyToAccount(generatePrivateKey())
  const node = namehash('scout.institor.eth')
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 86400 * 30)
  const proof = await signConsent(signer, { recordsChainId: 11155111, node, accountChainId: 295, expiresAt })
  const ctx = { recordsChainId: 11155111, node, accountChainId: 295, account: signer.address, proof }
  assert.equal(await verifyConsent(ctx), true)
  assert.equal(await verifyConsent({ ...ctx, node: namehash('censor.institor.eth') }), false)
  assert.equal(await verifyConsent({ ...ctx, accountChainId: 8453 }), false)
  assert.equal(await verifyConsent({ ...ctx, recordsChainId: 1 }), false)
  assert.equal(await verifyConsent({ ...ctx, account: other.address }), false)
})

test('expired or over-long proofs are rejected', async () => {
  const signer = privateKeyToAccount(generatePrivateKey())
  const node = namehash('scout.institor.eth')
  const now = BigInt(Math.floor(Date.now() / 1000))
  for (const expiresAt of [now - 1n, now + 86400n * 800n]) {
    const proof = await signConsent(signer, { recordsChainId: 11155111, node, accountChainId: 295, expiresAt })
    assert.equal(await verifyConsent({ recordsChainId: 11155111, node, accountChainId: 295, account: signer.address, proof }), false)
  }
})

test('accounts list round-trips as 32-byte words', () => {
  const list = ['0xb4A6d6d913f7aED77B1810478F860adCDfEce3Be', '0x690932b5EC8c7A6078e3d106a1F90D3742B0B788']
  const encoded = encodeAccounts(list)
  assert.equal((encoded.length - 2) / 2, 64)
  assert.deepEqual(decodeAccounts(encoded), list)
})

test('malformed proof returns false without throwing and zeroAddress is always rejected', async () => {
  const signer = privateKeyToAccount(generatePrivateKey())
  const node = namehash('scout.institor.eth')
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 86400 * 30)

  for (const badProof of ['0x1234', '0xdeadbeef', 'not-hex']) {
    assert.equal(await verifyConsent({ recordsChainId: 11155111, node, accountChainId: 295, account: signer.address, proof: badProof }), false)
  }

  const fakeSigProof = encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes' }], [expiresAt, '0x' + '11'.repeat(65)])
  assert.equal(await verifyConsent({ recordsChainId: 11155111, node, accountChainId: 295, account: zeroAddress, proof: fakeSigProof }), false)
})
