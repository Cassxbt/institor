# Institor: books and solvency rules

First written on 2026-12-05 at 05:39 ET, before the first sale (05:44 ET, a purchase by the parent, which books as intercompany). The related-party rules were revised twice that day after independent stress tests found ways around them; every revision is in git. From the third revision on, the sha256 of the committed file is posted to the parent's ledger (0.0.10977951), so its time is fixed by Hedera consensus rather than by commit timestamps. The first anchor (sequence 1) hashed the file without its trailing newline and does not match `git show bb97837:docs/SPEC.md`; later anchors hash the exact bytes.

## Fleet

| Role | ENS (Sepolia) | Hedera account | Ledger topic | Base wallet |
|---|---|---|---|---|
| parent | institor.eth | 0.0.10977549 | see deployments/hedera.json | 0xBA9471Bd0eaD852Afd9C573F656645Df24c1F46a |
| scout | scout.institor.eth | 0.0.10977550 | 0.0.10977861 | 0xb4A6d6d913f7aED77B1810478F860adCDfEce3Be |
| censor | censor.institor.eth | 0.0.10977857 | 0.0.10977862 | 0x690932b5EC8c7A6078e3d106a1F90D3742B0B788 |

Each agent uses one secp256k1 key on Hedera (as its ECDSA alias account) and on Base.

## Scope of an agent's books

An agent's books cover exactly the accounts its ENS name lists as owned accounts (ENSIP-28) whose consent proofs verify, on Hedera (chain 295) and Base (chain 8453). Anything outside that list is a counterparty.

The **fleet** is the parent plus every agent under institor.eth. The **pinned roots** are the fleet plus the builder's wallet that seeded the parent (0.0.10977535). They are named in `src/config.mjs`, not derived, so no rule below can drop them: the builder paying an agent never counts as revenue.

An account's **funders** are the payer of the transaction that created it, plus every account that sent it value (HBAR or tokens) before it first paid for a transaction of its own: the money it had before it could act, not its later customers. Senders are ranked by value, dust under 1000 tinybars is ignored, and the top five are kept. Creator alone is not enough: the builder's own wallet was created by HashPack's account creator and funded by an exchange.

A counterparty is **related** if it is a pinned root, or if a walk through funders, two hops deep, reaches one.

A **hub** is an account that created 25 or more accounts, or paid 10 or more distinct accounts, in its last 100 transactions: a wallet provider, exchange or relay. Hubs are not walked through, because sharing one says nothing about common control, but a hub's own funders are checked once, so an account made to look like a hub cannot hide who funded it. Measured on mainnet: HashPack's creator 0.0.1319851 created 100 of its last 100, an exchange hot wallet paid 16 accounts, and the builder's wallet paid 1. Balance is not a usable test, since HashPack's creator holds about 30,000 HBAR. The verifier shows each trace's path and the hubs it skipped.

## What counts

Every number is rebuilt from public data: the Hedera mirror node, Base USDC transfer logs, and the agent's HCS ledger. The ledger records what the agent claims; the chain decides.

| Inbound payment to the agent | Booked as |
|---|---|
| Matches a `sale` entry on the agent's ledger, and the payer is not related | **Revenue** |
| From a related account (seed capital, or a sale to another fleet agent) | **Intercompany**, excluded from revenue |

On Base, the related set is the fleet's addresses plus the builder's Base wallet (0xaf8d...a6a9, which sent the parent its USDC). There is no funding trace on Base yet.
| Matches no `sale` entry (for example unsolicited 1-tinybar spam), or comes from a system account such as a staking reward | **Unmatched**, excluded from revenue |

| Outbound value from the agent | Booked as |
|---|---|
| Hedera network fee where the agent is the paying account | **Cost** |
| Payment to an unrelated counterparty (inference, data) | **Cost**, matched to a `cost` entry where one exists; an unexplained payment is still a cost |
| Transfer to a related account (sweep, return of capital) | **Intercompany**, not a cost |

When one transaction moves value between the agent and several counterparties, related counterparties are allocated their full share first and the rest is split in proportion to what each moved, so a transaction's rows always sum to exactly what the agent gained or lost and a related payment cannot hide behind an unrelated one.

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
{"v":1,"type":"sale","service":"censor.check","tx":"<settlement tx id>","payer":"0.0.x","asset":"0.0.0","amount":"<tinybars>","req":"<sha256 of request path and query>"}
{"v":1,"type":"cost","what":"inference","chain":"eip155:8453","tx":"<tx hash>","asset":"usdc","amount":"<atomic>","vendor":"blockrun.ai"}
{"v":1,"type":"epoch","n":<n>,"revenue_usd":"...","cost_usd":"...","net_usd":"...","status":"solvent|insolvent"}
```

A sale settled on Base carries `"chain":"eip155:8453"` and a transaction hash. A malformed entry is listed by the verifier and otherwise ignored. An `epoch` entry is the agent's own claim about its books. The verifier recomputes the same figures from the chain and shows any disagreement.

## Known limits

- The trace reads each account's funding before it first acted, within its first 100 transactions, two hops deep. A sockpuppet funded through an exchange, through more fresh accounts than that, or topped up by the builder only after it started transacting, is not caught. The trace makes self-dealing costlier and visible; it does not make it impossible.
- Two cooperating parties can produce the same records (ENSIP-28 says so too). The rules exclude the fleet's own money, not collusion with strangers.
- Price risk on HBAR held as float is not booked as a cost or gain; equity is reported separately at the current rate.

## Status

What the code enforces today, and what is still being built. This section changes as the build does.

| Rule | Status |
|---|---|
| Scope from ENSIP-28 owned accounts on Hedera and Base | Enforced (`src/books/fetch.mjs`) |
| Revenue, intercompany, unmatched and cost classification, both chains | Enforced (`src/books/books.mjs`, `src/books/base.mjs`) |
| Funding lineage and hubs | Enforced on Hedera (`src/books/lineage.mjs`); Base uses pinned addresses only |
| Cost entries matched to Base payments | Enforced; a cost with no entry is still a cost |
| `epoch` entries and the disagreement display | Not built yet |
| Loss limit, shutdown and spawn | Not built yet |
