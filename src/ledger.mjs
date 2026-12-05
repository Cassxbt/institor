import { TopicMessageSubmitTransaction } from '@hashgraph/sdk'
import { client, mirror } from './hedera.mjs'

import deployment from '../deployments/hedera.json' with { type: 'json' }

const { ledgers } = deployment
export const ledgerOf = label => ledgers[label]

// Writes from one account go out one at a time, in order: a sale and its inference cost never race,
// and a slow consensus round (writes take up to ~13 s) cannot reorder them.
const queues = new Map()
export function append(agent, entry) {
  const run = (queues.get(agent.label) ?? Promise.resolve()).then(() => submit(agent, entry))
  queues.set(agent.label, run.catch(() => {}))
  return run
}

// HCS caps a message at 1024 bytes; entries are kept well under that so none is ever chunked.
async function submit(agent, entry) {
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
