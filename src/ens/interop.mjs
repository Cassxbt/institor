import { concat, size, toHex } from 'viem'

// ERC-7930 v1 for eip155 chains: version | chain type | ref length | chain ref | address length | address
export function interopAddress(chainId, address) {
  const hex = BigInt(chainId).toString(16)
  const chainRef = `0x${hex.length % 2 ? '0' : ''}${hex}`
  const target = address ? address.toLowerCase() : '0x'
  return concat(['0x0001', '0x0000', toHex(size(chainRef), { size: 1 }), chainRef, toHex(size(target), { size: 1 }), target])
}

export const paymentPreference = entries => concat(entries.map(([chainId, token]) => interopAddress(chainId, token)))
