import { readFileSync } from 'node:fs'
import { AccountId, Client, Hbar, PrivateKey, TransferTransaction } from '@hashgraph/sdk'

const send = process.argv.includes('--send')
const args = process.argv.slice(2).filter(a => a !== '--send')
const [from, to, amount] = [args[0] ?? 'parent', args[1] ?? 'agent-a', Number(args[2] ?? 0.1)]
const payer = AccountId.fromString(args[3] ?? '0.0.10977549')

if (!send) {
  console.log(`dry run: would send ${amount} HBAR from ${from} (${payer}) to ${to}; pass --send to execute`)
  process.exit(0)
}

const keys = JSON.parse(readFileSync(new URL('../.keys/agents.json', import.meta.url)))
const client = Client.forMainnet().setOperator(payer, PrivateKey.fromStringECDSA(keys[from].privateKey.slice(2)))
try {
  const receipt = await (await new TransferTransaction()
    .addHbarTransfer(payer, new Hbar(-amount))
    .addHbarTransfer(AccountId.fromEvmAddress(0, 0, keys[to].evmAddress), new Hbar(amount))
    .execute(client)).getReceipt(client)
  console.log(from, '->', to, amount, 'HBAR:', receipt.status.toString())
} finally {
  client.close()
}
