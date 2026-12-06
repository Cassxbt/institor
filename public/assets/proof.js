import { compareCached, dishonestClaim, verifyAgent, verifySpec } from './verify.js'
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
let running = null
const cachedRuns = new Map()

async function runAll() {
  runButton.disabled = true
  status.textContent = 'reading Hedera, Base and ENS'
  pulse.className = 'pulse'
  const started = performance.now()
  try {
    fleet ??= await api('/api/fleet')
    const container = document.getElementById('agents')
    container.replaceChildren()
    await Promise.all(
      fleet.agents.map(async a => {
        const list = el('ol', { class: 'checks' })
        container.append(el('div', { class: 'group' }, el('div', { class: 'group-head' }, el('h4', {}, a.ens.name), el('span', {}, `Hedera ${a.hedera}`)), list))
        const claim = await api(`/api/books/${a.label}`)
        const snapshot = await verifyAgent(a.label, claim, a.ledger, renderer(list))
        if (snapshot) cachedRuns.set(a.label, { claim, snapshot })
      }),
    )
    if (fleet.testAgents?.length) {
      await Promise.all(
        fleet.testAgents.map(async a => {
          const list = el('ol', { class: 'checks' })
          container.append(el('div', { class: 'group' }, el('div', { class: 'group-head' }, el('h4', {}, `${a.ens.name} · test agent`), el('span', {}, `Excluded from fleet totals · Hedera ${a.hedera}`)), list))
          const claim = await api(`/api/books/${a.label}`)
          await verifyAgent(a.label, claim, a.ledger, renderer(list))
        }),
      )
    }
    const spec = document.getElementById('spec')
    spec.replaceChildren()
    await verifySpec(fleet.parent.ledger, renderer(spec))
    const all = [...document.querySelectorAll('#agents .check, #spec .check')]
    const bad = all.filter(c => c.classList.contains('mismatch')).length
    const ok = all.filter(c => c.classList.contains('recomputed')).length
    status.textContent = `${ok} of ${all.length} checks recomputed · ${bad} mismatched · ${((performance.now() - started) / 1000).toFixed(1)} s`
    pulse.className = `pulse ${bad ? 'down' : ''}`
  } catch (e) {
    status.textContent = `could not finish checks: ${e.message}`
    pulse.className = 'pulse down'
  } finally {
    runButton.disabled = false
  }
}

lieButton.addEventListener('click', async () => {
  lieButton.disabled = true
  const list = document.getElementById('lie-checks')
  list.replaceChildren()
  try {
    if (running) await running
    let cached = cachedRuns.get('censor')
    if (!cached) {
      fleet ??= await api('/api/fleet')
      const agent = fleet.agents.find(a => a.label === 'censor')
      const claim = await api(`/api/books/${agent.label}`)
      const snapshot = await verifyAgent(agent.label, claim, agent.ledger, () => {})
      if (!snapshot) throw new Error('could not verify censor scope')
      cached = { claim, snapshot }
      cachedRuns.set('censor', cached)
    }
    const lie = dishonestClaim(cached.claim, cached.snapshot, 1)
    await compareCached('censor', lie, cached.snapshot, renderer(list))
  } catch (e) {
    renderer(list)('error', { title: 'Could not run dishonest claim check', verdict: 'unavailable', detail: e.message })
  } finally {
    lieButton.disabled = false
  }
})

const start = () => (running = runAll().finally(() => (running = null)))
runButton.addEventListener('click', start)
start()
