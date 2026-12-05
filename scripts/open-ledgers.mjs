import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { TopicCreateTransaction } from '@hashgraph/sdk'
import { client, privateKey } from '../src/hedera.mjs'
import { fleet } from '../src/config.mjs'

const STATE = new URL('../deployments/hedera.json', import.meta.url)
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE)) : { ledgers: {} }

// No admin key: once created, nobody (including us) can delete the topic or change who may write to it.
for (const agent of [{ key: fleet.parent.key, label: 'parent' }, ...fleet.agents]) {
  if (state.ledgers[agent.label]) {
    console.log(`${agent.label}: ledger ${state.ledgers[agent.label]}`)
    continue
  }
  const c = client(agent.key)
  const tx = await new TopicCreateTransaction()
    .setTopicMemo(`institor ledger: ${agent.label === 'parent' ? '' : `${agent.label}.`}institor.eth`)
    .setSubmitKey(privateKey(agent.key).publicKey)
    .execute(c)
  const { topicId, status } = await tx.getReceipt(c)
  c.close()
  state.ledgers[agent.label] = topicId.toString()
  writeFileSync(STATE, JSON.stringify(state, null, 2) + '\n')
  console.log(`${agent.label}: ${status} ledger ${topicId} (${tx.transactionId})`)
}
