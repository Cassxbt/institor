import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseBuyArgs, resolveBuyTarget } from '../scripts/buy.mjs'
import { paymentPreference } from '../src/ens/interop.mjs'
import { chains, usdc } from '../src/config.mjs'

const hbarPref = paymentPreference([[chains.hedera]])
const baseUsdcPref = paymentPreference([[chains.base, usdc.base]])

const stubEns = ({ status = 'solvent', endpoint = 'https://institor-inky.vercel.app/scout/read', pref = hbarPref } = {}) => ({
  readText: async (_name, key) => (key === 'agent-status' ? status : key === 'agent-endpoint[x402]' ? endpoint : ''),
  readRawData: async () => pref,
})

test('resolveBuyTarget passes through raw https URLs without touching ENS', async () => {
  const res = await resolveBuyTarget('https://example.com/paid', {
    readText: async () => { throw new Error('should not query ENS') },
    readRawData: async () => { throw new Error('should not query ENS') },
    log: () => {},
  })
  assert.equal(res.url, 'https://example.com/paid')
  assert.equal(res.ens, null)
})

test('resolveBuyTarget resolves a solvent ENS name with x402 endpoint and HBAR on Hedera preference', async () => {
  const lines = []
  const res = await resolveBuyTarget('scout.institor.eth', { ...stubEns(), log: l => lines.push(l) })
  assert.equal(res.url, 'https://institor-inky.vercel.app/scout/read')
  assert.equal(res.ens.status, 'solvent')
  assert.ok(lines.some(l => l.includes('agent-status: solvent')))
  assert.ok(lines.some(l => l.includes('agent-endpoint[x402]: https://institor-inky.vercel.app/scout/read')))
  assert.ok(lines.some(l => l.includes('payment-preference: HBAR on Hedera')))

  const withQuery = await resolveBuyTarget('censor.institor.eth?account=0.0.10977550', {
    ...stubEns({ endpoint: 'https://institor-inky.vercel.app/censor/check' }),
    log: () => {},
  })
  assert.equal(withQuery.url, 'https://institor-inky.vercel.app/censor/check?account=0.0.10977550')
})

test('resolveBuyTarget refuses when ENS status is not solvent', async () => {
  await assert.rejects(
    resolveBuyTarget('scout.institor.eth', { ...stubEns({ status: 'insolvent' }), log: () => {} }),
    /not solvent/i,
  )
})

test('resolveBuyTarget refuses when x402 endpoint is missing or payment preference is not HBAR on Hedera', async () => {
  await assert.rejects(
    resolveBuyTarget('scout.institor.eth', { ...stubEns({ endpoint: '' }), log: () => {} }),
    /endpoint/i,
  )
  await assert.rejects(
    resolveBuyTarget('scout.institor.eth', { ...stubEns({ pref: baseUsdcPref }), log: () => {} }),
    /HBAR on Hedera/i,
  )
})

test('parseBuyArgs validates role account, cap, and rejects unknown flags', () => {
  const known = { parent: '0.0.10977549', 'agent-a': '0.0.10977550' }
  assert.deepEqual(parseBuyArgs(['parent', 'scout.institor.eth'], known), { role: 'parent', target: 'scout.institor.eth', cap: 100_000_000n, send: false })
  assert.deepEqual(parseBuyArgs(['scout', 'scout.institor.eth', '0.25', '--send'], known), { role: 'agent-a', target: 'scout.institor.eth', cap: 25_000_000n, send: true })
  assert.throws(() => parseBuyArgs(['typo', 'scout.institor.eth'], known), /no Hedera account/i)
  assert.throws(() => parseBuyArgs(['parent', 'scout.institor.eth', '--sent'], known), /unknown flag/i)
  assert.throws(() => parseBuyArgs(['parent', 'scout.institor.eth', '0.0000000001'], known), /invalid cap/i)
})
