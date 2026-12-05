import { readFileSync } from 'node:fs'
import { AccountId, Client, Hbar, PrivateKey, TransferTransaction } from '@hashgraph/sdk'

const keys = JSON.parse(readFileSync(new URL('../.keys/agents.json', import.meta.url)))
const [from, to, amount] = [process.argv[2] ?? 'parent', process.argv[3] ?? 'agent-a', Number(process.argv[4] ?? 0.1)]
const payer = AccountId.fromString(process.argv[5] ?? '0.0.10977549')

const client = Client.forMainnet().setOperator(payer, PrivateKey.fromStringECDSA(keys[from].privateKey.slice(2)))
const receipt = await (await new TransferTransaction()
  .addHbarTransfer(payer, new Hbar(-amount))
  .addHbarTransfer(AccountId.fromEvmAddress(0, 0, keys[to].evmAddress), new Hbar(amount))
  .execute(client)).getReceipt(client)
console.log(from, '->', to, amount, 'HBAR:', receipt.status.toString())
client.close()
