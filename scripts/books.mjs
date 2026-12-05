import { booksOf } from '../src/books/fetch.mjs'

const label = process.argv[2] ?? 'censor'
const books = await booksOf(label)
const usd = x => `$${x.toFixed(6)}`
console.log('scope:', JSON.stringify(books.scope))
for (const r of books.rows)
  console.log(r.chain.padEnd(15), r.kind.padEnd(12), r.counterparty.slice(0, 14).padEnd(14), String(r.amount).padStart(12), r.asset.padEnd(11), usd(r.usd).padStart(11), r.tx.slice(0, 40), r.note ?? '')
console.log('ledger:', books.ledger.map(e => `${e.sequence}:${e.type}`).join(' '), books.malformed.length ? `malformed: ${books.malformed.length}` : '')
console.log('totals:', Object.fromEntries(Object.entries(books.totals).map(([k, v]) => [k, Number(v.toFixed(6))])))
