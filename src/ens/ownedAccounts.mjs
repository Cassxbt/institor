import { decodeAbiParameters, encodeAbiParameters, hashDomain, isAddress, isAddressEqual, keccak256, recoverTypedDataAddress, sliceHex, stringToHex, getAddress, zeroAddress } from 'viem'

const MAX_VALIDITY = 2n * 365n * 86400n

const types = {
  Consent: [
    { name: 'node', type: 'bytes32' },
    { name: 'accountChainId', type: 'uint256' },
    { name: 'account', type: 'address' },
    { name: 'expiresAt', type: 'uint256' },
  ],
}

const domain = chainId => ({ name: 'ENS Name Owned Accounts', version: '1', chainId })

export const CONSENT_TYPEHASH = keccak256(stringToHex('Consent(bytes32 node,uint256 accountChainId,address account,uint256 expiresAt)'))

export const domainSeparator = chainId =>
  hashDomain({ domain: domain(chainId), types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }] } })

export const accountsKey = chainId => `accounts[${chainId}]`
export const proofKey = (chainId, account) => `accounts[${chainId}][${account.toLowerCase()}]`

export const encodeAccounts = list => encodeAbiParameters(list.map(() => ({ type: 'address' })), list)

export function decodeAccounts(value) {
  const words = (value.length - 2) / 64
  return Array.from({ length: words }, (_, i) => getAddress(sliceHex(value, i * 32 + 12, (i + 1) * 32)))
}

export async function signConsent(signer, { recordsChainId, node, accountChainId, expiresAt }) {
  const signature = await signer.signTypedData({
    domain: domain(recordsChainId),
    types,
    primaryType: 'Consent',
    message: { node, accountChainId: BigInt(accountChainId), account: signer.address, expiresAt },
  })
  return encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes' }], [expiresAt, signature])
}

// EOA path only; callers must route accounts with code through ERC-1271 first, as ENSIP-28 requires.
export async function verifyConsent({ recordsChainId, node, accountChainId, account, proof, now = BigInt(Math.floor(Date.now() / 1000)) }) {
  if (!proof || proof === '0x') return false
  if (!account || !isAddress(account) || isAddressEqual(account, zeroAddress)) return false
  let expiresAt
  let signature
  try {
    ;[expiresAt, signature] = decodeAbiParameters([{ type: 'uint256' }, { type: 'bytes' }], proof)
  } catch {
    return false
  }
  if (expiresAt === 0n || signature === '0x' || now >= expiresAt || expiresAt - now > MAX_VALIDITY) return false
  const recovered = await recoverTypedDataAddress({
    domain: domain(recordsChainId),
    types,
    primaryType: 'Consent',
    message: { node, accountChainId: BigInt(accountChainId), account, expiresAt },
    signature,
  }).catch(() => null)
  return recovered !== null && !isAddressEqual(recovered, zeroAddress) && isAddressEqual(recovered, account)
}

