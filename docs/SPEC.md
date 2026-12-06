# Institor: books and solvency rules

First written on 2026-12-05 at 05:39 ET, before the first sale (05:44 ET, a purchase by the parent, which books as intercompany). The related-party rules were then revised four times that day: once after measuring real mainnet accounts showed the first hub test was wrong, then after each of three independent stress tests found a way around them. `git log docs/SPEC.md` shows every revision. From commit bb97837 on, the sha256 of each committed revision is posted to the parent's ledger (0.0.10977951), so its time is fixed by Hedera consensus rather than by commit timestamps. The first anchor (sequence 1) hashed bb97837 without its trailing newline and does not match it; later anchors hash the exact bytes, which `git show <commit>:docs/SPEC.md | shasum -a 256` reproduces.

## Fleet

| Role | ENS (Sepolia) | Hedera account | Ledger topic | Base wallet |
|---|---|---|---|---|
| parent | institor.eth | 0.0.10977549 | 0.0.10977951 | 0xBA9471Bd0eaD852Afd9C573F656645Df24c1F46a |
| scout | scout.institor.eth | 0.0.10977550 | 0.0.10977861 | 0xb4A6d6d913f7aED77B1810478F860adCDfEce3Be |
| censor | censor.institor.eth | 0.0.10977857 | 0.0.10977862 | 0x690932b5EC8c7A6078e3d106a1F90D3742B0B788 |

Each agent uses one secp256k1 key on Hedera (as its ECDSA alias account) and on Base. The addresses are pinned in `src/config.mjs`, so the verifier runs from a clone with no keys.

### Test agents

A labelled test agent (`canary.institor.eth`, declared under `fleet.test` in `src/config.mjs` with its public ids in `deployments/canary.json` once created) exists to exercise real on-chain insolvency and shutdown without touching production totals. Test agents follow the same ENS, ledger, books and reaper rules as production agents (and are part of the fleet, so transfers with them are intercompany), but are excluded from production fleet totals, solvent counts and outside revenue on the site and API.

## Scope of an agent's books

An agent's books cover exactly the accounts its ENS name lists as owned accounts (ENSIP-28) whose consent proofs verify, on Hedera (chain 295) and Base (chain 8453). Anything outside that list is a counterparty.

## Who is related

The **fleet** is the parent plus every agent under institor.eth. The **pinned roots** are the fleet plus the builder's wallets: 0.0.10977535, which seeded the parent on Hedera, and 0xaf8d…a6a9, which sent the parent its USDC on Base. They are named in `src/config.mjs`, not derived, so no rule below can drop them: the builder paying an agent never counts as revenue.

An account's **funding window** runs from its creation to the first transaction it pays for, or the first in which value leaves it, inclusive: the money it had before it could act, not its later customers. (An x402-only account may never pay a fee itself, because the facilitator submits its payments.) A contract never acts on its own and is judged by its creator and what it received. Its **funders** are its creator plus every account that sent it value in that window. Dust (under 1000 tinybars, or under $0.001 of a priced token) is ignored. Creator alone is not enough: the builder's own wallet was created by HashPack's account creator and funded by an exchange.

A Hedera counterparty is **related** if it is a pinned root, if any of its funders is one, or if any funder of its five largest funders is one (two hops). The window is read for up to five non-empty pages of history (the mirror steps through time in windows that can be empty; 48 fetches cover all of mainnet). If the window still has not ended, the counterparty is **unverifiable**.

A **hub** is an account that created 25 or more accounts, or paid 10 or more distinct accounts, in its last 100 transactions: a wallet provider, exchange or relay. Hubs are not walked through, because sharing one says nothing about common control, but a hub's own funders are checked once, so an account made to look like a hub cannot hide who funded it. Measured on mainnet: HashPack's creator 0.0.1319851 created 100 of its last 100, an exchange hot wallet paid 16 accounts, and the builder's wallet paid 1. Balance is not a usable test, since HashPack's creator holds about 30,000 HBAR.

On Base there is no funding trace: a counterparty is related only if it is a pinned root.

## What counts

Every number is rebuilt from public data: the Hedera mirror node, Base USDC transfer logs, and the agent's HCS ledger. The ledger records what the agent claims; the chain decides.

| Inbound payment to the agent | Booked as |
|---|---|
| Matches a `sale` entry on the agent's ledger, and the payer is not related | **Revenue** |
| From a related account (seed capital, or a sale to another fleet agent) | **Intercompany**, excluded from revenue |
| Matches a `sale` entry, but the payer's funding is unverifiable | **Unverified**, excluded from revenue |
| Matches no `sale` entry (for example unsolicited 1-tinybar spam), or comes from a system account such as a staking reward | **Unmatched**, excluded from revenue |

| Outbound value from the agent | Booked as |
|---|---|
| Hedera network fee where the agent is the paying account | **Cost** |
| Payment to an unrelated counterparty (inference, data) | **Cost**. Matched to the ledger's `cost` entry where one exists (on Hedera or Base); an unexplained payment is still a cost |
| Transfer to a related account (sweep, return of capital) | **Intercompany**, not a cost |

When one transaction brings the agent value from several counterparties, related counterparties are allocated their full share first and the rest is split in proportion to what each moved, so a related payment cannot hide behind an unrelated one. Outbound value is split in proportion. Either way, a transaction's rows sum to exactly what the agent gained or lost.

HBAR amounts convert to USD at the Hedera network exchange rate in force at each transaction's consensus time (mirror node `/network/exchangerate?timestamp=`). USDC counts at $1.

**Net income** is revenue minus costs since the agent's genesis.

## Solvency rule

- **Seed capital** is, on each chain, every transfer from the parent that arrived before the agent first spent anything on that chain, each valued when it arrived. Both agents were seeded with 15 HBAR on Hedera (scout in two parts: 0.1 HBAR at creation, then 14.9) and 0.9 USDC on Base, about $1.58 each.
- **Loss limit: 10% of seed capital.** An agent whose net income falls below minus the loss limit is insolvent. An agent whose net income exceeds plus 10% of its seed capital may seed a new agent from its own retained earnings, never from a top-up by the parent.
- **The reaper** (`scripts/reaper.mjs`) recomputes every production and active test agent's books from public data. Run with `--execute` (or `--send`), it posts a `verdict` to the parent's ledger for each agent not already shut down (a failing `verdict` append never delays revoking an insolvent agent's ENS permission). For an insolvent agent it then: sends one atomic `multicall` on the agent's ENSv2 `PermissionedResolver` that revokes the agent's `agent-status` role, sets `agent-status` to `insolvent`, and clears any non-empty endpoints; sweeps its HTS tokens and HBAR on Hedera and any Base USDC (when the agent has a Base scope) to the parent; and posts a `shutdown` statement carrying a deterministic `op_id`. Revocation happens in the same transaction before the status flip, so the agent cannot restore itself. Only the ENS `multicall` is single-transaction atomic; cross-chain sweeps and the HCS statement are multi-step. A failed HTS transfer keeps shutdown incomplete (reserving retry gas and recording `failed_tokens`) unless permanently untransferable tokens are explicitly acknowledged with `--allow-restricted` (recorded as `restricted_tokens`). If any sweep or final HCS write fails partway through, completed receipts are saved as partial `sweep` checkpoints and reconciled on retry from paginated Sepolia `TextChanged` logs (back to the deployment floor) and public book rows strictly at or after the verified insolvency / ENS shutdown boundary; if required ENS or unindexed sweep evidence is missing while the books still show sweepable balance above the effective fee reserve, finalization is deferred rather than cementing empty receipts (accounts legitimately at or below the reserve finalize with `null`). Payloads that would exceed the 1,000-byte HCS limit split overflow receipts into preceding `sweep` entries. Across stateless runners, HCS publication is at-least-once with deterministic `op_id`s; consumers deduplicate logically (`logicalParentLedger`) so the earliest consensus `shutdown` per agent and earliest completed `sweep` per `op_id`/transfer set win. Anything that reaches a shut-down agent later is swept and recorded (or reconciled from bounded post-shutdown books after an HCS outage) as a `sweep`.
- **The service obeys ENS.** Before taking a payment, the seller reads the agent's `agent-status` (cached for a minute on unpaid discovery probes for production routes, and read fresh from ENS on every request carrying a payment signature as well as on test-agent routes). Anything but `solvent` refuses the sale; if ENS cannot be read, it refuses too.

## Ledger entries

One JSON object per HCS message. An agent's ledger is written only by the agent's key; the parent's only by the parent's.

```
agent  {"v":1,"type":"sale","service":"censor.check","tx":"<settlement tx id>","payer":"0.0.x","asset":"0.0.0","amount":"<tinybars>","req":"<sha256 of request path and query>","result":"<sha256 of response body>"}
agent  {"v":1,"type":"failed","service":"censor.check","tx":"<settlement tx id>","payer":"0.0.x","asset":"0.0.0","amount":"<tinybars>","req":"<sha256 of request path and query>","reason":"<error message>"}
agent  {"v":1,"type":"cost","what":"inference","chain":"hedera:mainnet","tx":"<settlement tx id>","asset":"0.0.0","amount":"<tinybars>","vendor":"rhizo"}
agent  {"v":1,"type":"cost","what":"inference","chain":"eip155:8453","tx":"<tx hash>","asset":"usdc","amount":"<atomic>","vendor":"blockrun.ai"}
parent {"v":1,"type":"spec","file":"docs/SPEC.md","sha256":"...","commit":"..."}
parent {"v":1,"type":"verdict","agent":"censor.institor.eth","status":"solvent","net_usd":"...","loss_limit_usd":"...","headroom_usd":"..."}
parent {"v":1,"type":"shutdown","op_id":"shutdown:<hash>","agent":"...","net_usd":"...","loss_limit_usd":"...","ens":["<tx>"],"hedera_sweep":"<tx id>","base_sweep":"<tx hash>"}
```

Payments settle before the service runs (x402 `upfront`), so an agent never spends on a request whose payment does not settle. Payment does not prove delivery: the `sale` entry is written and awaited (bounded) only after the service delivers a response, carrying `result` (the SHA-256 of the response body). If the service throws after settlement, a `failed` entry (same `tx`, `payer`, `amount` and `reason`) is written so the books record money owed back, and the endpoint returns HTTP 502 with the settlement transaction id. A sale settled on Base carries `"chain":"eip155:8453"` and a transaction hash. Duplicate or incomplete sale entries, and any malformed entry, are listed by the verifier and otherwise ignored.

## Known limits

- The trace reads each account's funding window, two hops deep. A sockpuppet funded through an exchange, through a chain of fresh accounts longer than that, or topped up by the builder only after it started transacting, is not caught. The trace makes self-dealing costlier and visible; it does not make it impossible.
- Two cooperating parties can produce the same records (ENSIP-28 says so too). The rules exclude the fleet's own money, not collusion with strangers.
- Price risk on HBAR held as float is not booked as a cost or gain.
- **Not supported:** asset conversions and swaps are not accounted for; the fleet does not trade.

## Status

What the code enforces today, and what is still being built. This section changes as the build does.

| Rule | Status |
|---|---|
| Scope from ENSIP-28 owned accounts on Hedera and Base | Enforced (`src/books/fetch.mjs`) |
| Revenue, intercompany, unverified, unmatched and cost classification, both chains | Enforced (`src/books/books.mjs`, `src/books/base.mjs`) |
| Funding lineage and hubs | Enforced on Hedera (`src/books/lineage.mjs`); Base uses pinned roots only |
| Cost entries matched to Hedera and Base payments | Enforced (`src/books/books.mjs`, `src/books/base.mjs`) |
| Loss limit, verdicts and shutdown | Built (`scripts/reaper.mjs`): single-tx ENS multicall + multi-step HTS/HBAR/Base sweeps, bounded post-shutdown reconciliation, pending-evidence deferral, and at-least-once HCS publication with deterministic `op_id` deduplication; `scripts/canary.mjs` creates a labelled test agent (`canary.institor.eth`) outside production totals |
| Service refuses an agent ENS marks insolvent | Enforced (`src/index.mjs`), with fresh ENS check on requests carrying a payment signature and on test-agent routes |
| Scheduled reaper runs | Built (hourly GitHub Actions, best effort) |
| Spawn from retained earnings | Not built yet |
