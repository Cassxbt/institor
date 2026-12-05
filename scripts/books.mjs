import { booksOf } from '../src/books/fetch.mjs'

const label = process.argv[2] ?? 'censor'
const books = await booksOf(label)
for (const r of books.rows) console.log(r.kind.padEnd(12), r.counterparty.padEnd(14), String(r.amount).padStart(12), r.asset, `$${r.usd.toFixed(6)}`, r.tx)
console.log('ledger:', books.ledger.map(e => `${e.sequence}:${e.type}:${e.tx ?? ''}`).join(' '))
console.log('totals:', Object.fromEntries(Object.entries(books.totals).map(([k, v]) => [k, Number(v.toFixed(6))])))
