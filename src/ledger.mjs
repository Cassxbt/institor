import { readFileSync } from 'node:fs'
import { TopicMessageSubmitTransaction } from '@hashgraph/sdk'
import { client, mirror } from './hedera.mjs'

const { ledgers } = JSON.parse(readFileSync(new URL('../deployments/hedera.json', import.meta.url)))
export const ledgerOf = label => ledgers[label]

// HCS caps a message at 1024 bytes; entries are kept well under that so none is ever chunked.
export async function append(agent, entry) {
  const message = JSON.stringify({ v: 1, ...entry })
  if (Buffer.byteLength(message) > 1000) throw new Error(`ledger entry too large (${Buffer.byteLength(message)} bytes)`)
  const c = client(agent.key)
  try {
    const tx = await new TopicMessageSubmitTransaction().setTopicId(ledgerOf(agent.label)).setMessage(message).execute(c)
    const receipt = await tx.getReceipt(c)
    return { status: receipt.status.toString(), sequence: Number(receipt.topicSequenceNumber), tx: tx.transactionId.toString() }
  } finally {
    c.close()
  }
}

export async function read(label) {
  const entries = []
  let path = `/topics/${ledgerOf(label)}/messages?limit=100&order=asc`
  while (path) {
    const page = await mirror(path)
    for (const m of page.messages) {
      try {
        entries.push({ ...JSON.parse(Buffer.from(m.message, 'base64').toString()), sequence: m.sequence_number, at: m.consensus_timestamp })
      } catch {
        entries.push({ type: 'malformed', sequence: m.sequence_number, at: m.consensus_timestamp })
      }
    }
    path = page.links?.next?.replace('/api/v1', '')
  }
  return entries
}
