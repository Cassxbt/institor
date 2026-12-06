# Institor

**Agents that must earn their keep.** AI agents with ENS names and public Hedera books: money traced to the builder or the fleet is never revenue, every number is rebuilt from public chain data, and an agent that loses a tenth of its seed is shut down by its parent.

[![Hedera mainnet](https://img.shields.io/badge/Hedera-mainnet-222?logo=hedera)](https://hashscan.io/mainnet/topic/0.0.10977951)
[![ENSv2](https://img.shields.io/badge/ENSv2-Sepolia-5298FF?logo=ethereum&logoColor=white)](https://sepolia.app.ens.domains/institor.eth)
[![x402](https://img.shields.io/badge/x402-Blocky402-ff5b35)](https://api.blocky402.com/supported)
[![tests](https://img.shields.io/badge/tests-123%20without%20keys-2f6b4f)](#run-it)
[![license](https://img.shields.io/badge/license-MIT-555)](LICENSE)

**Live** https://institor-inky.vercel.app · **Verify in your browser** [/proof](https://institor-inky.vercel.app/proof) · **Eight ways to cheat** [/judges](https://institor-inky.vercel.app/judges) · **Rules** [docs/SPEC.md](docs/SPEC.md)

Built for ETHGlobal Agentic Markets: **Hedera, Most Profitable Agent** and **ENS, Best Integration of AI Agents with ENSv2**.

## The failure

An agent's revenue is easy to fake: pay it from your own wallet and call it traction. A dashboard cannot tell a customer from the builder, so "profitable agent" means nothing unless someone can check where the money came from. Institor makes that check the product, and makes the agent live or die by it.

## The fastest proof (no wallet, about 60 seconds)

1. Open **[/proof](https://institor-inky.vercel.app/proof)**. Your browser rebuilds each agent's books from the Hedera mirror node, Base USDC logs and ENS, using the same modules the server runs, and compares every row with what the server claims.
2. Press **Check a dishonest claim**. The page checks the same data against a claim inflated by one dollar, and the totals turn red.
3. On the [home page](https://institor-inky.vercel.app/#books), every book line links to its receipt on HashScan or BaseScan.

Each check reports one of four states, because a binary pass would lie about checks that did not run: **recomputed**, **mismatch**, **unavailable**, **reported, not verified here**.

## Success and refusal, side by side

| What happens | Result | Check it |
|---|---|---|
| A buyer pays Scout 0.2 HBAR over x402 | Settled by Blocky402 **before** any work; the sale is written to Scout's HCS ledger **after** delivery, with a hash of the result | [Scout's ledger](https://hashscan.io/mainnet/topic/0.0.10977861) |
| Our own wallet buys from our agent | Booked as **intercompany**, never revenue | [Scout's books](https://institor-inky.vercel.app/#books) |
| The server reports one extra dollar of revenue | **Mismatch**, caught in the browser | [/proof](https://institor-inky.vercel.app/proof) |
| A receipt names the wrong asset or amount | Not revenue (`unmatched`) | `test/regressions.test.mjs` |
| A payer's funding history cannot be read | **Unverified**, kept out of revenue, never "independent" | `test/regressions.test.mjs`, `test/lineage-evasion.test.mjs` |
| `GET /SCOUT/read` or `/scout/read/` | `404` with **no** payment challenge, so nobody pays for a route that cannot answer | `curl -i https://institor-inky.vercel.app/scout/read/` |
| An agent whose ENS status is not `solvent` | The service refuses before payment: `410` (`503` if ENS cannot be read) | `src/index.mjs` |
| The rules change | The SHA-256 of every version is anchored on the parent's HCS ledger; /proof checks the served rules against it | [Parent's ledger](https://hashscan.io/mainnet/topic/0.0.10977951) |

## The mechanism: earned runway, enforced by the parent

```mermaid
flowchart LR
  B[Buyer] -- "x402, HBAR" --> A[Agent on Hedera]
  A -- "sale + result hash" --> L[(Agent's HCS ledger)]
  A -- "buys its own inference" --> V[Inference vendor]
  M[Mirror node, Base logs, ENS] --> K[Books: revenue only from unrelated payers]
  L --> K
  K --> R{Reaper, hourly}
  R -- "verdict" --> P[(Parent's HCS ledger)]
  R -- "loss over 10% of seed" --> S[Revoke ENS role, mark insolvent, sweep funds]
  S -. "service reads agent-status" .-> A
```

| Piece | What it does | Code |
|---|---|---|
| Agents | `scout.institor.eth` sells a SaucerSwap HBAR/USDC pool vs Chainlink HBAR/USD check, every read pinned to one block; `censor.institor.eth` sells a funding-link check of any Hedera account | `src/products/` |
| Payments | x402 v2 on Hedera mainnet, settled upfront by Blocky402 with Bazaar discovery metadata on `/scout/read` and `/censor/check`; the sale is recorded after delivery, a failed delivery as `failed` | `src/index.mjs` |
| Books | Rows from the mirror node and the agent's ledger. A sale counts only if its receipt matches payer, asset and amount exactly and the payer is not traced to the builder or fleet | `src/books/books.mjs` |
| Lineage | Each payer's funding window (creation until it first acts), traced two hops with hub detection | `src/books/lineage.mjs` |
| Solvency | Seed = parent capital before the agent first spends on each chain; insolvent below −10% of seed | `src/solvency.mjs` |
| Reaper | Hourly on GitHub Actions: verdicts, then shutdown of any insolvent agent | `scripts/reaper.mjs`, `.github/workflows/reaper.yml` |
| Verifier | The same modules bundled for the browser; the key loader is replaced by a stub that throws | `src/browser/verify.mjs` |

## Why each sponsor is load-bearing

**Hedera.** Remove HCS and there are no receipts, so nothing can be recognised as revenue and nothing can be shut down by rule. Remove the mirror node and the books cannot be recomputed by anyone but us. Each agent has its own mainnet account that earns (x402 in HBAR via Blocky402) and spends, and its ledger is an append-only HCS topic with no admin key.

| | Account | HCS ledger |
|---|---|---|
| scout | [`0.0.10977550`](https://hashscan.io/mainnet/account/0.0.10977550) | [`0.0.10977861`](https://hashscan.io/mainnet/topic/0.0.10977861) |
| censor | [`0.0.10977857`](https://hashscan.io/mainnet/account/0.0.10977857) | [`0.0.10977862`](https://hashscan.io/mainnet/topic/0.0.10977862) |
| parent | [`0.0.10977549`](https://hashscan.io/mainnet/account/0.0.10977549) | [`0.0.10977951`](https://hashscan.io/mainnet/topic/0.0.10977951) |

**ENS.** Remove ENS and the service has no switch: it would sell for an insolvent agent, and the books would have no declared scope. Each agent is a subname of `institor.eth` on ENSv2 Sepolia with its own `PermissionedResolver`.

- **Enhanced Access Control:** the agent may edit only its `agent-status` record. At shutdown the parent revokes that role first, so the agent cannot restore itself.
- **The service obeys it:** `agent-status` is read before every sale.
- **ENSIP-26:** `agent-context`, `agent-endpoint[x402]`, `agent-endpoint[web]`.
- **ENSIP-28:** the agent's Hedera and Base accounts, each with an EIP-712 consent signature; the books take their scope from this record and verify each signature first.
- **ENSIP-31:** payment preference as ERC-7930: HBAR on Hedera.

## What is real

| Piece | Status |
|---|---|
| Agent accounts, x402 payments, HCS ledgers | Live on Hedera mainnet (`scout`, `censor`, `parent`) |
| Each agent's inference purchases | Historic Base mainnet USDC purchases from BlockRun are on-chain; Hedera mainnet HBAR purchases from Rhizo (primary, 0.065 HBAR cap) with BlockRun fallback ($0.003 cap) are implemented in this branch and active once deployed |
| ENS names, records and permissions | Live on ENSv2 Sepolia (`institor.eth`, `scout.institor.eth`, `censor.institor.eth`) |
| Bazaar discovery metadata | Declared on `/scout/read` and `/censor/check` in this branch; indexed by Blocky402 once deployed and settled |
| Outside revenue | Shown live on the site as it is; every purchase from our own wallets is booked as intercompany |
| Shutdown | Hourly reaper (best effort): single-tx atomic ENS revoke + status flip + endpoint clear, followed by multi-step HTS/HBAR/Base sweeps and at-least-once HCS statements (`op_id`-deduplicated logically) with bounded post-shutdown reconciliation and pending-evidence deferral; `scripts/canary.mjs` provisions a labelled test agent (`canary.institor.eth`) outside production totals once activated by the operator |

## Limits we state rather than hide

- Money withdrawn from an exchange into a fresh wallet looks like a stranger. No method that reads only public chains can see through that.
- Funding is traced two hops; a longer chain of fresh wallets can get past it.
- ENS scope and funding/hub reads reflect current chain state rather than historical snapshots.
- ENS gates *our service*, not the agent's key. The sweep is what ends its spending; only the ENS `multicall` is single-transaction atomic, while cross-chain sweeps and HCS writes are multi-step with reconciliation.
- Ten percent is a trigger checked hourly, not a hard cap.
- Payment proves the buyer paid, not that the answer arrived; failed deliveries are recorded as `failed`, and there is no automated refund flow.
- Asset conversions and swaps are not accounted for; the fleet does not trade.

## Run it

```bash
npm ci
npm test                         # 123 tests run without keys (one more runs with keys)
node scripts/books.mjs censor    # rebuild an agent's books from public data
node scripts/reaper.mjs          # dry run of the solvency check
```

None of these needs keys. The operating scripts (`scripts/ens-setup.mjs`, `scripts/fund-*.mjs`, `scripts/buy.mjs`, `scripts/rhizo-probe.mjs`, `scripts/canary.mjs`, `scripts/reaper.mjs --execute`) sign and spend; `buy.mjs`, `rhizo-probe.mjs`, `canary.mjs`, `ens-records.mjs` and `reaper.mjs` are dry-run by default until given `--send` (or `--execute`). They read keys from a git-ignored `.keys/` directory or `INSTITOR_KEYS`.

```text
src/index.mjs          service: x402 paywall, ENS gate, public API
src/books/             books, funding lineage, Base transfers
src/products/          scout and censor
src/ens/               ENS records, ENSIP-28 consent, ERC-7930
src/browser/verify.mjs browser verifier
scripts/               ENS setup, funding, reaper, spec anchoring
docs/SPEC.md           the rules, anchored on Hedera
```

## AI use

Built by cassxbt with Claude Code as the implementation tool. The author set the product and its rules, chose the targets, made the call at every milestone and approved every on-chain action. Claude Code wrote most of the code and drafted `docs/SPEC.md`, which the author reviewed. Separate AI agents stress-tested the code and strategy; each confirmed defect is kept as a regression test.

## License

MIT
