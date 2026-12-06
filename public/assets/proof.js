import { verifyAgent, verifySpec } from './verify.js'
import { api, el, navShadow, reveal, splitWords } from './site.js'

splitWords()
navShadow()
reveal()

const cls = v => (v === 'reported, not verified here' ? 'reported' : v)

function renderer(list) {
  const items = new Map()
  return (id, { title, verdict, detail }) => {
    let item = items.get(id)
    if (!item) {
      item = el('li', { class: 'check' }, el('div', {}, el('h5', {}, title), el('p', {})), el('span', { class: 'verdict' }))
      items.set(id, item)
      list.append(item)
    }
    item.className = `check ${cls(verdict)}`
    item.querySelector('p').textContent = detail ?? ''
    const badge = item.querySelector('.verdict')
    badge.className = `verdict ${cls(verdict)}`
    badge.textContent = verdict === 'running' ? 'checking' : verdict
  }
}

const status = document.getElementById('status')
const pulse = document.getElementById('run-pulse')
const runButton = document.getElementById('run')
const lieButton = document.getElementById('lie')
let fleet

async function runAll() {
  runButton.disabled = true
  status.textContent = 'reading Hedera, Base and ENS'
  const started = performance.now()
  fleet ??= await api('/api/fleet')
  const container = document.getElementById('agents')
  container.replaceChildren()
  await Promise.all(
    fleet.agents.map(async a => {
      const list = el('ol', { class: 'checks' })
      container.append(el('div', { class: 'group' }, el('div', { class: 'group-head' }, el('h4', {}, a.ens.name), el('span', {}, `Hedera ${a.hedera}`)), list))
      const claim = await api(`/api/books/${a.label}`)
      await verifyAgent(a.label, claim, a.ledger, renderer(list))
    }),
  )
  const spec = document.getElementById('spec')
  spec.replaceChildren()
  await verifySpec(fleet.parent.ledger, renderer(spec))
  const all = [...document.querySelectorAll('#agents .check, #spec .check')]
  const bad = all.filter(c => c.classList.contains('mismatch')).length
  const ok = all.filter(c => c.classList.contains('recomputed')).length
  status.textContent = `${ok} of ${all.length} checks recomputed · ${bad} mismatched · ${((performance.now() - started) / 1000).toFixed(1)} s`
  pulse.className = `pulse ${bad ? 'down' : ''}`
  runButton.disabled = false
}

lieButton.addEventListener('click', async () => {
  lieButton.disabled = true
  const list = document.getElementById('lie-checks')
  list.replaceChildren()
  fleet ??= await api('/api/fleet')
  const agent = fleet.agents.find(a => a.label === 'censor')
  const claim = await api(`/api/books/${agent.label}`)
  const lie = { ...claim, totals: { ...claim.totals, revenueUsd: claim.totals.revenueUsd + 1, netUsd: claim.totals.netUsd + 1 } }
  await verifyAgent(agent.label, lie, agent.ledger, renderer(list))
  lieButton.disabled = false
})

runButton.addEventListener('click', runAll)
runAll()
