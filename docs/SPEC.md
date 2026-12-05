# Institor: books and solvency rules

Written on 2026-12-05 before the first sale. Commit history shows these rules were fixed before any results existed.

## Fleet

| Role | ENS (Sepolia) | Hedera account | Ledger topic | Base wallet |
|---|---|---|---|---|
| parent | institor.eth | 0.0.10977549 | (verdicts, later) | 0xBA9471Bd0eaD852Afd9C573F656645Df24c1F46a |
| scout | scout.institor.eth | 0.0.10977550 | 0.0.10977861 | 0xb4A6d6d913f7aED77B1810478F860adCDfEce3Be |
| censor | censor.institor.eth | 0.0.10977857 | 0.0.10977862 | 0x690932b5EC8c7A6078e3d106a1F90D3742B0B788 |

Each agent uses one secp256k1 key on Hedera (as its ECDSA alias account) and on Base.

## Scope of an agent's books

An agent's books cover exactly the accounts its ENS name lists as owned accounts (ENSIP-28) whose consent proofs verify, on Hedera (chain 295) and Base (chain 8453). Anything outside that list is a counterparty.

The **fleet** is the parent plus every agent under institor.eth. The **related set** is the fleet plus the accounts that funded it: the builder's wallet that seeded the parent (0.0.10977535) is related, so the builder paying an agent never counts as revenue.

A counterparty is **related** if it is in the related set, or if its funding lineage (who funded it, and who funded that, two hops back) reaches the related set. An account's funder is the payer of the transaction that created it, read from the public mirror node.

An ancestor that has itself created 25 or more accounts is treated as a hub (a wallet provider, exchange or custodian) and is not followed, because sharing it says nothing about common control. Balance is not a usable test: HashPack's account creator 0.0.1319851 holds about 30,000 HBAR and has created far more than 100 accounts, including the builder's wallet. The verifier shows where each trace stopped.

## What counts

Every number is rebuilt from public data: the Hedera mirror node, Base USDC transfer logs, and the agent's HCS ledger. The ledger records what the agent claims; the chain decides.

| Inbound payment to the agent | Booked as |
|---|---|
| Matches a `sale` entry on the agent's ledger, and the payer is not related | **Revenue** |
| From a related account (seed capital, or a sale to another fleet agent) | **Intercompany**, excluded from revenue |
| Matches no `sale` entry (for example unsolicited 1-tinybar spam) | **Unmatched**, excluded from revenue |

| Outbound value from the agent | Booked as |
|---|---|
| Hedera network fee where the agent is the paying account | **Cost** |
| Payment to an unrelated counterparty (inference, data) | **Cost**, matched to a `cost` entry where one exists; an unexplained payment is still a cost |
| Transfer to a related account (sweep, return of capital) | **Intercompany**, not a cost |

HBAR amounts convert to USD at the Hedera network exchange rate in force at each transaction's consensus time (mirror node `/network/exchangerate?timestamp=`). USDC counts at $1.

**Net income** is revenue minus costs since the agent's genesis.

## Solvency rule

- Each agent is seeded with 15 HBAR from the parent. That is its capital, not income.
- **Loss limit: 10% of seed capital** (1.5 HBAR, valued at the rate at seeding). An agent whose net income falls below minus the loss limit is insolvent.
- An insolvent agent is shut down by the parent, in this order: revoke its ENS record permission, clear its endpoints and set `agent-status` to `insolvent`, sweep its remaining balances back to the parent, then write the final statement to the parent's verdict ledger.
- An agent whose net income exceeds 10% of its seed capital may seed a new agent from its own retained earnings, never from a top-up by the parent.

## Ledger entries

One JSON object per HCS message, written only by the agent's key.

```
{"v":1,"type":"sale","service":"censor.check","tx":"<settlement tx id>","payer":"0.0.x","asset":"0.0.0","amount":"<tinybars>","req":"<sha256 of request>"}
{"v":1,"type":"cost","what":"inference","chain":"eip155:8453","tx":"<tx hash>","asset":"usdc","amount":"<atomic>","vendor":"blockrun.ai"}
{"v":1,"type":"epoch","n":<n>,"revenue_usd":"...","cost_usd":"...","net_usd":"...","status":"solvent|insolvent"}
```

An `epoch` entry is the agent's own claim about its books. The verifier recomputes the same figures from the chain and shows any disagreement.

## Known limits

- The funding trace looks at the first funder of each payer. A related party that launders funds through a chain of fresh accounts can evade it; the trace makes that costlier, it does not make it impossible.
- Two cooperating parties can produce the same records (ENSIP-28 says so too). The rules exclude the fleet's own money, not collusion with strangers.
- Price risk on HBAR held as float is not booked as a cost or gain; equity is reported separately at the current rate.
