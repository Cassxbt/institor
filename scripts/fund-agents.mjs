import { AccountId, Hbar, TransferTransaction } from '@hashgraph/sdk'
import { accounts, balanceOf, client, evmAddress } from '../src/hedera.mjs'

const FLOAT_HBAR = 15
const send = process.argv.includes('--send')
const parent = await balanceOf(accounts.parent)

const plan = []
for (const role of ['agent-a', 'agent-b']) {
  const current = await balanceOf(accounts[role] ?? evmAddress(role))
  const topUp = Math.round((FLOAT_HBAR - (current?.hbar ?? 0)) * 1e8) / 1e8
  if (topUp > 0) plan.push({ role, to: current?.account ?? evmAddress(role), exists: Boolean(current), topUp })
}
const total = plan.reduce((a, p) => a + p.topUp, 0)
console.log(`parent ${accounts.parent}: ${parent.hbar} HBAR`)
for (const p of plan) console.log(`  ${p.role} -> ${p.to}${p.exists ? '' : ' (new account)'}: +${p.topUp} HBAR`)
if (total > parent.hbar - 5) throw new Error('plan would leave the parent under 5 HBAR')
if (!send) process.exit(console.log('dry run; pass --send to execute'))

const c = client('parent')
for (const p of plan) {
  const to = p.exists ? AccountId.fromString(p.to) : AccountId.fromEvmAddress(0, 0, p.to)
  const tx = await new TransferTransaction().addHbarTransfer(accounts.parent, new Hbar(-p.topUp)).addHbarTransfer(to, new Hbar(p.topUp)).execute(c)
  const receipt = await tx.getReceipt(c)
  console.log(`${p.role}: ${receipt.status} ${tx.transactionId}`)
}
c.close()
