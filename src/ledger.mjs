import { TopicMessageSubmitTransaction } from '@hashgraph/sdk'
import { client, mirror } from './hedera.mjs'
import { canaryDeployment } from './canary-deployment.mjs'

import deployment from '../deployments/hedera.json' with { type: 'json' }

const { ledgers } = deployment
export const ledgerOf = label => (label === 'canary' ? canaryDeployment?.ledger : ledgers[label])

// Writes from one account go out one at a time, in order: a sale and its inference cost never race,
// and a slow consensus round (writes take up to ~13 s) cannot reorder them.
const queues = new Map()
// A submission can time out reaching a node (seen from GitHub's runners); each retry picks fresh nodes.
export function append(agent, entry, attempts = 4) {
  const withRetry = async () => {
    for (let i = 1; ; i++) {
      try {
        return await submit(agent, entry)
      } catch (e) {
        // Never blindly resubmit with a fresh TransactionId once a consensus node already accepted the tx (e.tx set).
        if (i >= attempts || e?.tx || /too large/.test(e?.message ?? '')) throw e
        await new Promise(r => setTimeout(r, 2000 * 2 ** (i - 1)))
      }
    }
  }
  const run = (queues.get(agent.label) ?? Promise.resolve()).then(withRetry)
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
    try {
      const receipt = await tx.getReceipt(c)
      return { status: receipt.status.toString(), sequence: Number(receipt.topicSequenceNumber), tx: tx.transactionId.toString() }
    } catch (e) {
      if (e && typeof e === 'object') e.tx = tx.transactionId.toString()
      throw e
    }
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
