// Seeds an agent's Base wallet with USDC from the parent, with no ETH (see src/base-transfer.mjs).
import { account } from '../src/config.mjs'
import { transferUsdc, usdcBalance } from '../src/base-transfer.mjs'

const [role, amount] = [process.argv[2], process.argv[3]]
if (!['agent-a', 'agent-b'].includes(role) || !/^\d+(\.\d{1,6})?$/.test(amount ?? '')) throw new Error('usage: node scripts/fund-base.mjs <agent-a|agent-b> <usdc> [--send]')
const atomic = BigInt(Math.round(Number(amount) * 1e6))
const [parent, payee] = [account('parent'), account(role).address]
console.log(`parent ${Number(await usdcBalance(parent.address)) / 1e6} USDC; ${role} ${Number(await usdcBalance(payee)) / 1e6} USDC; moving ${amount}`)
if (!process.argv.includes('--send')) process.exit(console.log('dry run; pass --send to execute'))
console.log('settled', await transferUsdc(parent, payee, atomic, { memo: `Capital from the parent to ${role}` }))
